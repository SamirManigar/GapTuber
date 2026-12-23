import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import { rateLimit, RATE_LIMITS } from "@/lib/rate-limit";
import { getCorsHeaders } from "@/lib/cors";
import { generatePairingCode, hashPairingCode, storePairingCode, PAIRING_CODE_TTL_MS } from "@/lib/extension-auth";
import { z } from "zod";

export const runtime = "nodejs";

export async function OPTIONS(req: NextRequest) {
    return new NextResponse(null, { status: 204, headers: getCorsHeaders(req) });
}

export async function POST(req: NextRequest) {
    const cors = getCorsHeaders(req);

    // Rate limit pairing initiation per user + IP
    const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown";
    const rl = await rateLimit(`extension-pair:init:${ip}`, RATE_LIMITS.aurabot.max, RATE_LIMITS.aurabot.windowMs);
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

    const code = generatePairingCode();
    const codeHash = hashPairingCode(code);
    const expiresAt = new Date(Date.now() + PAIRING_CODE_TTL_MS);

    try {
        await storePairingCode(session.user.id, codeHash, expiresAt);
    } catch (err) {
        console.error("[Extension Pair Init] DB error:", err);
        return NextResponse.json({ error: "Internal error", message: "Could not create pairing code." }, { status: 500, headers: cors });
    }

    // Plaintext code is returned ONCE; the hash is what is stored server-side
    return NextResponse.json(
        {
            code,
            expiresAt: expiresAt.toISOString(),
            ttlSeconds: Math.round(PAIRING_CODE_TTL_MS / 1000),
        },
        { headers: cors },
    );
}
