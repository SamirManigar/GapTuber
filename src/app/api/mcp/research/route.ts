/**
 * POST /api/mcp/research — GapTuber Research MCP (Streamable HTTP, stateless).
 *
 * Auth on every request: Bearer research service token (scoped, see
 * /api/research/tokens) or a signed-in NextAuth session (internal use).
 * GET/DELETE return 405 — no SSE stream, no session to terminate.
 * See docs/RESEARCH_MCP.md.
 *
 * Background execution: research_start / research_resume enqueue
 * `research/run.step` via Inngest (src/lib/research/enqueue.ts); enqueue
 * failure is recorded on the run, never silent. Rate limiting fails
 * closed (503) in production without Upstash — no in-memory fallback
 * deployed (src/lib/research/rate-limit.ts).
 */
import { auth } from "@/auth";
import { inngest } from "@/inngest/client";
import { rateLimit } from "@/lib/rate-limit";
import {
    createDrizzleResearchStore, createResearchService,
} from "@/lib/research";
import {
    createDrizzleTokenStore, createResearchTokenAuth,
} from "@/lib/research/auth";
import { createResearchEnqueue } from "@/lib/research/enqueue";
import {
    createResearchMcpHandler, RESEARCH_MCP_RATE_LIMIT,
} from "@/lib/research/mcp";
import {
    createMemoryRateLimiter, createResearchMcpRateLimiter,
} from "@/lib/research/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Lazily built once per server instance; DB handles resolve on first use.
let handler: ReturnType<typeof createResearchMcpHandler> | null = null;

function getHandler() {
    if (!handler) {
        const store = createDrizzleResearchStore();
        const enqueueStep = createResearchEnqueue({
            store,
            send: (event) => inngest.send(event),
        });
        const service = createResearchService(store, { enqueueStep });
        const tokenAuth = createResearchTokenAuth(createDrizzleTokenStore());
        handler = createResearchMcpHandler({
            service,
            verifyToken: (raw) => tokenAuth.verify(raw),
            getSessionUser: async () => {
                const session = await auth();
                return session?.user?.id ?? null;
            },
            // Production: shared Upstash limiter or 503 fail-closed.
            // Dev/test only: per-process in-memory fallback.
            rateLimit: createResearchMcpRateLimiter({
                sharedLimiter: async (userId) => {
                    const result = await rateLimit(
                        `research-mcp:${userId}`,
                        RESEARCH_MCP_RATE_LIMIT.max,
                        RESEARCH_MCP_RATE_LIMIT.windowMs,
                        { failClosed: true },
                    );
                    return result.unavailable
                        ? "unavailable" as const
                        : result.allowed;
                },
                memoryLimiter: createMemoryRateLimiter(
                    RESEARCH_MCP_RATE_LIMIT.max,
                    RESEARCH_MCP_RATE_LIMIT.windowMs,
                ),
            }),
        });
    }
    return handler;
}

export async function POST(req: Request): Promise<Response> {
    return getHandler()(req);
}

export async function GET(req: Request): Promise<Response> {
    return getHandler()(req);
}

export async function DELETE(req: Request): Promise<Response> {
    return getHandler()(req);
}
