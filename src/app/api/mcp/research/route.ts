/**
 * POST /api/mcp/research — GapTuber Research MCP (Streamable HTTP, stateless).
 *
 * Auth on every request: Bearer research service token (scoped, see
 * /api/research/tokens) or a signed-in NextAuth session (internal use).
 * GET/DELETE return 405 — no SSE stream, no session to terminate.
 * See docs/RESEARCH_MCP.md.
 */
import { auth } from "@/auth";
import { rateLimit } from "@/lib/rate-limit";
import {
    createDrizzleResearchStore, createResearchService,
} from "@/lib/research";
import {
    createDrizzleTokenStore, createResearchTokenAuth,
} from "@/lib/research/auth";
import {
    createResearchMcpHandler, RESEARCH_MCP_RATE_LIMIT,
} from "@/lib/research/mcp";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Lazily built once per server instance; DB handles resolve on first use.
let handler: ReturnType<typeof createResearchMcpHandler> | null = null;

function getHandler() {
    if (!handler) {
        const service = createResearchService(createDrizzleResearchStore());
        const tokenAuth = createResearchTokenAuth(createDrizzleTokenStore());
        handler = createResearchMcpHandler({
            service,
            verifyToken: (raw) => tokenAuth.verify(raw),
            getSessionUser: async () => {
                const session = await auth();
                return session?.user?.id ?? null;
            },
            // Upstash-backed when configured (src/lib/rate-limit falls
            // back to in-memory); 120 req/min per user.
            rateLimit: async (userId) => {
                const result = await rateLimit(
                    `research-mcp:${userId}`,
                    RESEARCH_MCP_RATE_LIMIT.max,
                    RESEARCH_MCP_RATE_LIMIT.windowMs,
                );
                return result.allowed;
            },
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
