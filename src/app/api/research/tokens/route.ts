/**
 * /api/research/tokens — research service-token management (session only).
 *
 * POST   {label?, scopes?, expiresInDays?} → 201 {token (shown once), metadata}
 * GET    → {tokens: metadata[]} (never hashes/raw tokens)
 * DELETE ?id=<tokenId> → {revoked: true} | 404
 *
 * Bearer service tokens cannot manage tokens; only a signed-in session can.
 * See docs/RESEARCH_MCP.md.
 */
import { auth } from "@/auth";
import {
    createDrizzleTokenStore, createResearchTokenAuth,
    createResearchTokensHandler,
} from "@/lib/research/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

let handlers: ReturnType<typeof createResearchTokensHandler> | null = null;

function getHandlers() {
    if (!handlers) {
        handlers = createResearchTokensHandler({
            tokenAuth: createResearchTokenAuth(createDrizzleTokenStore()),
            getSessionUser: async () => {
                const session = await auth();
                return session?.user?.id ?? null;
            },
        });
    }
    return handlers;
}

export async function POST(req: Request): Promise<Response> {
    return getHandlers().POST(req);
}

export async function GET(req: Request): Promise<Response> {
    return getHandlers().GET(req);
}

export async function DELETE(req: Request): Promise<Response> {
    return getHandlers().DELETE(req);
}
