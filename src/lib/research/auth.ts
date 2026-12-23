// GapTuber Research MCP — scoped service-token auth.
//
// Tokens are opaque bearer credentials for agents (Muse etc.) calling
// POST /api/mcp/research. Only the SHA-256 hash is stored (research_tokens
// table); the raw token is returned exactly once at mint time and never
// logged. Scopes are research:read / research:write. The store is
// dependency-injected (drizzle in production, memory in tests), mirroring
// the research service layer. Session auth (NextAuth auth() from "@/auth")
// is wired in the route files as the internal-use fallback — it is not
// imported here so this module stays testable without env/DB.

import crypto from "crypto";
import { and, desc, eq, isNull } from "drizzle-orm";
import { researchTokens } from "../../db/schema";
import type { DB } from "../../db";
import { RESEARCH_SCOPES, ResearchError } from "./types";

export const RESEARCH_TOKEN_PREFIX = "gtr_";
export const RESEARCH_TOKEN_DEFAULT_TTL_DAYS = 90;
export const RESEARCH_TOKEN_MAX_TTL_DAYS = 365;

const VALID_SCOPES: readonly string[] = [
    RESEARCH_SCOPES.read, RESEARCH_SCOPES.write,
];

export interface ResearchTokenRecord {
    id: string;
    userId: string;
    /** Label (research_tokens.name). */
    name: string | null;
    tokenHash: string;
    scopes: string[];
    expiresAt: string | null;
    revokedAt: string | null;
    lastUsedAt: string | null;
    createdAt: string;
}

/** Metadata safe to list — never includes the hash or raw token. */
export type ResearchTokenMetadata = Omit<ResearchTokenRecord, "tokenHash">;

export interface ResearchTokenStore {
    insert(row: ResearchTokenRecord): Promise<ResearchTokenRecord>;
    findByHash(tokenHash: string): Promise<ResearchTokenRecord | null>;
    listByUser(userId: string): Promise<ResearchTokenRecord[]>;
    /** Tenant-scoped revoke; false when unknown/other-tenant/already revoked. */
    revoke(userId: string, tokenId: string, revokedAtIso: string): Promise<boolean>;
    touchLastUsed(tokenId: string, usedAtIso: string): Promise<void>;
}

export interface VerifiedResearchToken {
    userId: string;
    scopes: string[];
    tokenId: string;
}

export function hashResearchToken(rawToken: string): string {
    return crypto.createHash("sha256").update(rawToken, "utf8").digest("hex");
}

export function generateResearchToken(): string {
    return RESEARCH_TOKEN_PREFIX
        + crypto.randomBytes(32).toString("base64url");
}

/** Extract a bearer token from an Authorization header value, if present. */
export function parseBearerToken(header: string | null | undefined): string | null {
    if (!header) return null;
    const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
    return match ? match[1] : null;
}

function normalizeScopes(scopes: string[] | undefined): string[] {
    if (!scopes || scopes.length === 0) return [RESEARCH_SCOPES.read];
    const unique = [...new Set(scopes)];
    for (const scope of unique) {
        if (!VALID_SCOPES.includes(scope)) {
            throw new ResearchError(
                "invalid_input",
                `Unknown scope "${scope}". Valid scopes: ${VALID_SCOPES.join(", ")}.`,
            );
        }
    }
    // Write implies read at enforcement time; store both for clarity.
    if (unique.includes(RESEARCH_SCOPES.write)
        && !unique.includes(RESEARCH_SCOPES.read)) {
        unique.unshift(RESEARCH_SCOPES.read);
    }
    return unique;
}

export interface ResearchTokenAuthOptions {
    now?: () => Date;
    newId?: () => string;
    generateToken?: () => string;
}

export function createResearchTokenAuth(
    store: ResearchTokenStore, opts: ResearchTokenAuthOptions = {},
) {
    const now = opts.now ?? (() => new Date());
    const newId = opts.newId ?? (() => crypto.randomUUID());
    const generate = opts.generateToken ?? generateResearchToken;

    return {
        /**
         * Mint a token for a user. The raw token is returned ONCE here;
         * only its hash is persisted. Default scope is read-only and the
         * default TTL is 90 days (max 365) — request write explicitly.
         */
        async mint(userId: string, input: {
            label?: string;
            scopes?: string[];
            expiresInDays?: number;
        } = {}): Promise<{ token: string; metadata: ResearchTokenMetadata }> {
            if (!userId) {
                throw new ResearchError("forbidden", "Missing userId.");
            }
            const ttlDays = input.expiresInDays
                ?? RESEARCH_TOKEN_DEFAULT_TTL_DAYS;
            if (!Number.isFinite(ttlDays) || ttlDays <= 0
                || ttlDays > RESEARCH_TOKEN_MAX_TTL_DAYS) {
                throw new ResearchError(
                    "invalid_input",
                    `expiresInDays must be 1–${RESEARCH_TOKEN_MAX_TTL_DAYS}.`,
                );
            }
            const raw = generate();
            const created = now();
            const row: ResearchTokenRecord = {
                id: newId(),
                userId,
                name: input.label?.trim().slice(0, 120) || null,
                tokenHash: hashResearchToken(raw),
                scopes: normalizeScopes(input.scopes),
                expiresAt: new Date(
                    created.getTime() + ttlDays * 24 * 60 * 60 * 1000,
                ).toISOString(),
                revokedAt: null,
                lastUsedAt: null,
                createdAt: created.toISOString(),
            };
            const saved = await store.insert(row);
            const { tokenHash: _omittedHash, ...metadata } = saved;
            void _omittedHash;
            return { token: raw, metadata };
        },

        /**
         * Verify a raw bearer token: hash lookup, revocation and expiry
         * checks, then last_used update. Returns null for every failure
         * mode (unknown / revoked / expired) so callers cannot probe which.
         */
        async verify(rawToken: string | null | undefined): Promise<VerifiedResearchToken | null> {
            if (!rawToken || !rawToken.startsWith(RESEARCH_TOKEN_PREFIX)) {
                return null;
            }
            const row = await store.findByHash(hashResearchToken(rawToken));
            if (!row || row.revokedAt) return null;
            if (row.expiresAt
                && new Date(row.expiresAt).getTime() <= now().getTime()) {
                return null;
            }
            // Best-effort bookkeeping; never fail auth on it.
            try {
                await store.touchLastUsed(row.id, now().toISOString());
            } catch {
                /* ignore */
            }
            return { userId: row.userId, scopes: row.scopes, tokenId: row.id };
        },

        async list(userId: string): Promise<ResearchTokenMetadata[]> {
            const rows = await store.listByUser(userId);
            return rows.map(({ tokenHash: _omittedHash, ...metadata }) => {
                void _omittedHash;
                return metadata;
            });
        },

        /** Revoke one of the user's own tokens. False if not found. */
        async revoke(userId: string, tokenId: string): Promise<boolean> {
            return store.revoke(userId, tokenId, now().toISOString());
        },
    };
}

export type ResearchTokenAuth = ReturnType<typeof createResearchTokenAuth>;

// ─── In-memory store (tests / local agents) ──────────────────────────────────

export function createMemoryTokenStore(): ResearchTokenStore & {
    rows: ResearchTokenRecord[];
} {
    const rows: ResearchTokenRecord[] = [];
    return {
        rows,
        async insert(row) {
            rows.push({ ...row });
            return { ...row };
        },
        async findByHash(tokenHash) {
            const row = rows.find((r) => r.tokenHash === tokenHash);
            return row ? { ...row } : null;
        },
        async listByUser(userId) {
            return rows
                .filter((r) => r.userId === userId)
                .map((r) => ({ ...r }));
        },
        async revoke(userId, tokenId, revokedAtIso) {
            const row = rows.find(
                (r) => r.id === tokenId && r.userId === userId && !r.revokedAt,
            );
            if (!row) return false;
            row.revokedAt = revokedAtIso;
            return true;
        },
        async touchLastUsed(tokenId, usedAtIso) {
            const row = rows.find((r) => r.id === tokenId);
            if (row) row.lastUsedAt = usedAtIso;
        },
    };
}

// ─── Drizzle store (production) ──────────────────────────────────────────────
// DB handle resolved lazily (same pattern as store-drizzle.ts) so importing
// this module in tests does not require DATABASE_URL.

type TokenRow = typeof researchTokens.$inferSelect;
const toRecord = (r: TokenRow): ResearchTokenRecord => ({
    id: r.id,
    userId: r.userId,
    name: r.name,
    tokenHash: r.tokenHash,
    scopes: r.scopes ?? [],
    expiresAt: r.expiresAt ? r.expiresAt.toISOString() : null,
    revokedAt: r.revokedAt ? r.revokedAt.toISOString() : null,
    lastUsedAt: r.lastUsedAt ? r.lastUsedAt.toISOString() : null,
    createdAt: r.createdAt.toISOString(),
});

export function createDrizzleTokenStore(injectedDb?: DB): ResearchTokenStore {
    let cached: DB | null = injectedDb ?? null;
    const getDb = async (): Promise<DB> => {
        if (!cached) cached = (await import("../../db")).db;
        return cached;
    };
    return {
        async insert(row) {
            const db = await getDb();
            const [saved] = await db.insert(researchTokens).values({
                id: row.id,
                userId: row.userId,
                name: row.name,
                tokenHash: row.tokenHash,
                scopes: row.scopes,
                expiresAt: row.expiresAt ? new Date(row.expiresAt) : null,
                createdAt: new Date(row.createdAt),
            }).returning();
            return toRecord(saved);
        },
        async findByHash(tokenHash) {
            const db = await getDb();
            const [row] = await db.select().from(researchTokens)
                .where(eq(researchTokens.tokenHash, tokenHash))
                .limit(1);
            return row ? toRecord(row) : null;
        },
        async listByUser(userId) {
            const db = await getDb();
            const rows = await db.select().from(researchTokens)
                .where(eq(researchTokens.userId, userId))
                .orderBy(desc(researchTokens.createdAt));
            return rows.map(toRecord);
        },
        async revoke(userId, tokenId, revokedAtIso) {
            const db = await getDb();
            const updated = await db.update(researchTokens)
                .set({ revokedAt: new Date(revokedAtIso) })
                .where(and(
                    eq(researchTokens.id, tokenId),
                    eq(researchTokens.userId, userId),
                    isNull(researchTokens.revokedAt),
                ))
                .returning({ id: researchTokens.id });
            return updated.length > 0;
        },
        async touchLastUsed(tokenId, usedAtIso) {
            const db = await getDb();
            await db.update(researchTokens)
                .set({ lastUsedAt: new Date(usedAtIso) })
                .where(eq(researchTokens.id, tokenId));
        },
    };
}

// ─── Token-management HTTP handlers (session auth only) ──────────────────────
// Factory kept here so route.ts stays a thin wiring file and the handlers
// are unit-testable. Bearer service tokens can NEVER mint/list/revoke
// tokens — only an interactive session can.

export interface ResearchTokensHandlerDeps {
    tokenAuth: ResearchTokenAuth;
    /** Resolve the session user id, or null when unauthenticated. */
    getSessionUser: (req: Request) => Promise<string | null>;
}

export function createResearchTokensHandler(deps: ResearchTokensHandlerDeps) {
    const unauthorized = () => Response.json(
        { error: "Unauthorized. Sign in to manage research tokens." },
        { status: 401 },
    );

    return {
        /** POST {label?, scopes?, expiresInDays?} → 201 {token, metadata}. Raw token shown once. */
        async POST(req: Request): Promise<Response> {
            const userId = await deps.getSessionUser(req);
            if (!userId) return unauthorized();
            let body: Record<string, unknown> = {};
            try {
                body = (await req.json()) as Record<string, unknown>;
            } catch {
                body = {};
            }
            try {
                const { token, metadata } = await deps.tokenAuth.mint(userId, {
                    label: typeof body.label === "string" ? body.label : undefined,
                    scopes: Array.isArray(body.scopes)
                        ? body.scopes.filter(
                            (s): s is string => typeof s === "string",
                        )
                        : undefined,
                    expiresInDays: typeof body.expiresInDays === "number"
                        ? body.expiresInDays
                        : undefined,
                });
                return Response.json(
                    {
                        token,
                        metadata,
                        warning: "Store this token now — it is shown only once and cannot be recovered.",
                    },
                    { status: 201 },
                );
            } catch (err) {
                if (err instanceof ResearchError) {
                    return Response.json(
                        { error: err.message, code: err.code },
                        { status: 400 },
                    );
                }
                throw err;
            }
        },

        /** GET → {tokens: metadata[]} (no hashes, no raw tokens). */
        async GET(req: Request): Promise<Response> {
            const userId = await deps.getSessionUser(req);
            if (!userId) return unauthorized();
            return Response.json({ tokens: await deps.tokenAuth.list(userId) });
        },

        /** DELETE ?id=<tokenId> (or JSON body {id}) → {revoked: true} | 404. */
        async DELETE(req: Request): Promise<Response> {
            const userId = await deps.getSessionUser(req);
            if (!userId) return unauthorized();
            let tokenId = new URL(req.url).searchParams.get("id");
            if (!tokenId) {
                try {
                    const body = (await req.json()) as { id?: unknown };
                    if (typeof body.id === "string") tokenId = body.id;
                } catch {
                    /* no body */
                }
            }
            if (!tokenId) {
                return Response.json(
                    { error: "Token id is required (?id= or {id})." },
                    { status: 400 },
                );
            }
            const revoked = await deps.tokenAuth.revoke(userId, tokenId);
            if (!revoked) {
                // Same response for unknown and other-tenant ids.
                return Response.json(
                    { error: "Token not found." }, { status: 404 },
                );
            }
            return Response.json({ revoked: true });
        },
    };
}
