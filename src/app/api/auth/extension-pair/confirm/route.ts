import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import { rateLimit, RATE_LIMITS } from "@/lib/rate-limit";
import { getCorsHeaders } from "@/lib/cors";
import {
    hashPairingCode,
    consumePairingCode,
    generateExtensionCredentialToken,
    storeExtensionCredential,
    EXTENSION_CREDENTIAL_TTL_MS,
} from "@/lib/extension-auth";
import { z } from "zod";

export const runtime = "nodejs";

const ConfirmSchema = z.object({
    pairingCode: z.string().min(1).max(32),
});

export async function OPTIONS(req: NextRequest) {
    return new NextResponse(null, { status: 204, headers: getCorsHeaders(req) });
}

export async function POST(req: NextRequest) {
    const cors = getCorsHeaders(req);

    // Rate limit pairing confirmation per user + IP
    const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown";
    const rl = await rateLimit(`extension-pair:confirm:${ip}`, RATE_LIMITS.aurabot.max, RATE_LIMITS.aurabot.windowMs);
    if (!rl.allowed) {
        return NextResponse.json(
            { error: "Rate limit exceeded", message: "Too many pairing requests. Try again later." },
            { status: 429, headers: { ...cors, "Retry-After": String(Math.ceil(rl.resetMs / 1000)) } },
        );
    }

    const session = await auth();
    if (!session?.user?.id) {
        return NextResponse.json({ error: "Unauthorized", message: "Sign in to GapTuber first." }, { status: 401, headers: cors });
    }

    let body: unknown;
    try {
        body = await req.json();
    } catch {
        return NextResponse.json({ error: "Invalid JSON" }, { status: 400, headers: cors });
    }

    const parseResult = ConfirmSchema.safeParse(body);
    if (!parseResult.success) {
        return NextResponse.json({ error: "Invalid request", details: parseResult.error.flatten() }, { status: 400, headers: cors });
    }

    const { pairingCode } = parseResult.data;
    const codeHash = hashPairingCode(pairingCode);

    const consumed = await consumePairingCode(codeHash, session.user.id);
    if (!consumed) {
        return NextResponse.json(
            { error: "Invalid or expired pairing code", message: "The pairing code is incorrect, already used, or has expired." },
            { status: 401, headers: cors },
        );
    }

    const credentialId = generateExtensionCredentialToken();
    const expiresAt = new Date(Date.now() + EXTENSION_CREDENTIAL_TTL_MS);

    try {
        await storeExtensionCredential(session.user.id, credentialId, expiresAt);
    } catch (err) {
        console.error("[Extension Pair Confirm] DB error:", err);
        return NextResponse.json({ error: "Internal error", message: "Could not issue extension credential." }, { status: 500, headers: cors });
    }

    // Opaque credential returned to the extension; stored server-side for validation/revocation
    return NextResponse.json(
        {
            credential: credentialId,
            expiresAt: expiresAt.toISOString(),
            ttlSeconds: Math.round(EXTENSION_CREDENTIAL_TTL_MS / 1000),
            audience: "gap-tuber-extension",
            scopes: "read:analysis write:scan",
        },
        { headers: cors },
    );
}
