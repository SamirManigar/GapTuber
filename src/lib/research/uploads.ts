// Screenshot evidence uploads: authenticated endpoint + storage abstraction.
//
// Before this, vidIQ screenshot import accepted a bare fileRef string with
// no upload path and no ownership validation. Now:
//   POST /api/research/uploads (multipart: runId, file)
//     -> 201 { fileRef, contentType, bytes }
// Auth: signed-in session OR research bearer token with research:write
// (same credential rules as the MCP endpoint; an invalid bearer token does
// not fall through to the session). The run must belong to the caller
// (other-tenant and missing runs both 404). fileRef embeds userId+runId:
//   research-upload://<userId>/<runId>/<uuid>.<ext>
// and validateUploadFileRef() lets the service re-check ownership when a
// fileRef is later attached via research_import_vidiq_evidence:
// service.importVidiqEvidence calls it for fileRefs with this scheme and
// rejects other-user/other-run mismatches; legacy bare refs stay as-is.
//
// Storage: local-disk default under RESEARCH_UPLOAD_DIR or
// <cwd>/.data/research-uploads (gitignored via .data/ entry the owner
// should confirm; serverless filesystems are ephemeral, so production
// should inject an object-storage implementation of ResearchUploadStorage
// before relying on persistence). No public URL is ever minted: files are
// referenced only by fileRef inside tenant-scoped evidence rows.

import crypto from "crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseBearerToken, type ResearchTokenAuth } from "./auth";
import { RESEARCH_SCOPES, ResearchError } from "./types";

export const RESEARCH_UPLOAD_MAX_BYTES = 5 * 1024 * 1024; // 5 MiB
export const RESEARCH_UPLOAD_SCHEME = "research-upload://";

const IMAGE_TYPES: Record<string, { ext: string; sniff: (b: Uint8Array) => boolean }> = {
    "image/png": {
        ext: "png",
        sniff: (b) => b.length >= 8
            && [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
                .every((v, i) => b[i] === v),
    },
    "image/jpeg": {
        ext: "jpg",
        sniff: (b) => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8
            && b[2] === 0xff,
    },
    "image/webp": {
        ext: "webp",
        sniff: (b) => b.length >= 12
            && String.fromCharCode(...b.slice(0, 4)) === "RIFF"
            && String.fromCharCode(...b.slice(8, 12)) === "WEBP",
    },
};

export interface ResearchUploadStorage {
    put(args: {
        userId: string;
        runId: string;
        bytes: Uint8Array;
        contentType: string;
    }): Promise<{ fileRef: string }>;
}

function safeSegment(value: string): string {
    // userId/runId come from auth/DB, but never trust them as path parts.
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(value)) {
        throw new ResearchError("invalid_input", "Invalid id segment.");
    }
    return value;
}

export function buildUploadFileRef(
    userId: string, runId: string, fileId: string, ext: string,
): string {
    return `${RESEARCH_UPLOAD_SCHEME}${safeSegment(userId)}/`
        + `${safeSegment(runId)}/${safeSegment(fileId)}.${ext}`;
}

/**
 * Ownership validation for a stored fileRef. Returns true only when the
 * ref was minted for exactly this user+run. Non-upload-scheme refs return
 * false (they are legacy/manual references, not verified uploads).
 */
export function validateUploadFileRef(
    fileRef: string, userId: string, runId: string,
): boolean {
    if (!fileRef.startsWith(RESEARCH_UPLOAD_SCHEME)) return false;
    const parts = fileRef.slice(RESEARCH_UPLOAD_SCHEME.length).split("/");
    if (parts.length !== 3) return false;
    const [refUser, refRun, file] = parts;
    return refUser === userId && refRun === runId
        && /^[A-Za-z0-9_-]+\.(png|jpg|webp)$/.test(file);
}

/** Local-disk storage (default). Swap for object storage in production. */
export function createLocalDiskUploadStorage(
    baseDir: string = process.env.RESEARCH_UPLOAD_DIR
        ?? join(process.cwd(), ".data", "research-uploads"),
): ResearchUploadStorage {
    return {
        async put({ userId, runId, bytes, contentType }) {
            const ext = IMAGE_TYPES[contentType]?.ext;
            if (!ext) {
                throw new ResearchError(
                    "invalid_input", `Unsupported content type ${contentType}.`,
                );
            }
            const fileId = crypto.randomUUID();
            const dir = join(baseDir, safeSegment(userId), safeSegment(runId));
            await mkdir(dir, { recursive: true, mode: 0o700 });
            await writeFile(join(dir, `${fileId}.${ext}`), bytes, {
                mode: 0o600,
            });
            return { fileRef: buildUploadFileRef(userId, runId, fileId, ext) };
        },
    };
}

/** In-memory storage for tests. */
export function createMemoryUploadStorage(): ResearchUploadStorage & {
    files: Map<string, Uint8Array>;
} {
    const files = new Map<string, Uint8Array>();
    return {
        files,
        async put({ userId, runId, bytes, contentType }) {
            const ext = IMAGE_TYPES[contentType]?.ext ?? "bin";
            const fileRef = buildUploadFileRef(
                userId, runId, crypto.randomUUID(), ext,
            );
            files.set(fileRef, bytes);
            return { fileRef };
        },
    };
}

export interface ResearchUploadHandlerDeps {
    storage: ResearchUploadStorage;
    /** Run ownership check: true only if runId belongs to userId. */
    runBelongsToUser: (userId: string, runId: string) => Promise<boolean>;
    getSessionUser: (req: Request) => Promise<string | null>;
    tokenAuth?: Pick<ResearchTokenAuth, "verify">;
    maxBytes?: number;
}

export function createResearchUploadHandler(deps: ResearchUploadHandlerDeps) {
    const maxBytes = deps.maxBytes ?? RESEARCH_UPLOAD_MAX_BYTES;
    const json = (body: unknown, status: number) =>
        Response.json(body, { status });

    return {
        async POST(req: Request): Promise<Response> {
            // Auth: bearer token is authoritative when present.
            let userId: string | null = null;
            const bearer = parseBearerToken(req.headers.get("authorization"));
            if (bearer) {
                const verified = deps.tokenAuth
                    ? await deps.tokenAuth.verify(bearer) : null;
                if (!verified) {
                    return json({ error: "Unauthorized." }, 401);
                }
                const scopes = verified.scopes ?? [];
                if (!scopes.includes(RESEARCH_SCOPES.write)
                    && !scopes.includes("research")
                    && !scopes.includes("*")) {
                    return json(
                        { error: "Missing research:write scope." }, 403,
                    );
                }
                userId = verified.userId;
            } else {
                userId = await deps.getSessionUser(req);
                if (!userId) return json({ error: "Unauthorized." }, 401);
            }

            let form: FormData;
            try {
                form = await req.formData();
            } catch {
                return json(
                    { error: "Expected multipart form data." }, 400,
                );
            }
            const runId = form.get("runId");
            const file = form.get("file");
            if (typeof runId !== "string" || !runId) {
                return json({ error: "runId is required." }, 400);
            }
            if (!(file instanceof File)) {
                return json({ error: "file is required." }, 400);
            }
            // Ownership: missing and other-tenant runs are identical.
            if (!(await deps.runBelongsToUser(userId, runId))) {
                return json({ error: "Research run not found." }, 404);
            }
            if (file.size === 0) {
                return json({ error: "file is empty." }, 400);
            }
            if (file.size > maxBytes) {
                return json(
                    { error: `file exceeds ${maxBytes} byte cap.` }, 413,
                );
            }
            const declared = (file.type || "").toLowerCase();
            const spec = IMAGE_TYPES[declared];
            if (!spec) {
                return json(
                    {
                        error: "Only PNG, JPEG or WebP screenshots "
                            + "are accepted.",
                    },
                    415,
                );
            }
            const bytes = new Uint8Array(await file.arrayBuffer());
            if (!spec.sniff(bytes)) {
                return json(
                    {
                        error: "File contents do not match declared "
                            + `type ${declared}.`,
                    },
                    415,
                );
            }
            try {
                const { fileRef } = await deps.storage.put({
                    userId, runId, bytes, contentType: declared,
                });
                return json(
                    { fileRef, contentType: declared, bytes: bytes.length },
                    201,
                );
            } catch (err) {
                if (err instanceof ResearchError) {
                    return json(
                        { error: err.message, code: err.code }, 400,
                    );
                }
                throw err;
            }
        },
    };
}
