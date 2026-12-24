/**
 * POST /api/research/uploads — authenticated screenshot evidence upload.
 * Multipart form: runId + file (PNG/JPEG/WebP, ≤5 MiB).
 * Auth: session, or research bearer token with research:write.
 * Returns 201 { fileRef, contentType, bytes }; attach fileRef via
 * research_import_vidiq_evidence (kind=screenshot). No public URL is
 * minted. Storage defaults to local disk (RESEARCH_UPLOAD_DIR); inject
 * object storage before relying on persistence in production.
 * See docs/RESEARCH_MCP.md (capability matrix) and src/lib/research/uploads.ts.
 */
import { auth } from "@/auth";
import {
    createDrizzleTokenStore, createResearchTokenAuth,
} from "@/lib/research/auth";
import { createDrizzleResearchStore } from "@/lib/research/store-drizzle";
import {
    createLocalDiskUploadStorage, createResearchUploadHandler,
} from "@/lib/research/uploads";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

let handler: ReturnType<typeof createResearchUploadHandler> | null = null;

function getHandler() {
    if (!handler) {
        const store = createDrizzleResearchStore();
        handler = createResearchUploadHandler({
            storage: createLocalDiskUploadStorage(),
            runBelongsToUser: async (userId, runId) =>
                (await store.getRun(userId, runId)) !== null,
            tokenAuth: createResearchTokenAuth(createDrizzleTokenStore()),
            getSessionUser: async () => {
                const session = await auth();
                return session?.user?.id ?? null;
            },
        });
    }
    return handler;
}

export async function POST(req: Request): Promise<Response> {
    return getHandler().POST(req);
}
