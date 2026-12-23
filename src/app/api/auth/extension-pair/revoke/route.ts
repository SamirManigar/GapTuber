import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import { getCorsHeaders } from "@/lib/cors";
import { revokeExtensionCredentials } from "@/lib/extension-auth";

export const runtime = "nodejs";

export async function OPTIONS(req: NextRequest) {
    return new NextResponse(null, { status: 204, headers: getCorsHeaders(req) });
}

/**
 * POST /api/auth/extension-pair/revoke
 *
 * Revokes only the authenticated user's extension credentials. Does NOT touch
 * YouTube OAuth tokens or the Google grant. Google account disconnection is a
 * separate, explicitly confirmed account-level action.
 */
export async function POST(req: NextRequest) {
    const cors = getCorsHeaders(req);

    const session = await auth();
    if (!session?.user?.id) {
        return NextResponse.json({ error: "Unauthorized", message: "Sign in to GapTuber first." }, { status: 401, headers: cors });
    }

    try {
        await revokeExtensionCredentials(session.user.id);
    } catch (err) {
        console.error("[Extension Pair Revoke] DB error:", err);
        return NextResponse.json({ error: "Internal error", message: "Could not revoke extension credentials." }, { status: 500, headers: cors });
    }

    return NextResponse.json({ success: true, message: "Extension credentials revoked." }, { headers: cors });
}
