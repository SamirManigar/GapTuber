import { NextRequest, NextResponse } from "next/server";
import { getLemonSqueezyConfig } from "@/lib/payments/plans";
import { handleLemonSqueezyWebhook } from "@/lib/payments/lemonsqueezy";
import { drizzleEntitlementStore } from "@/lib/payments/store";

export async function POST(req: NextRequest) {
    const rawBody = await req.text();
    const config = getLemonSqueezyConfig(process.env, { requireWebhook: true });
    if (!config) {
        // Fail closed: missing webhook secret/config is a server error,
        // never a success acknowledgement.
        console.error("[LS_WEBHOOK] Lemon Squeezy webhook not configured");
        return NextResponse.json({ error: "webhook not configured" }, { status: 500 });
    }
    const result = await handleLemonSqueezyWebhook(
        { store: drizzleEntitlementStore, config },
        { rawBody, signature: req.headers.get("x-signature") },
    );
    return NextResponse.json(result.body, { status: result.status });
}
