import { NextRequest, NextResponse } from "next/server";
import { getPaddleConfig, missingPaddleEnvNames } from "@/lib/payments/plans";
import { processPaddleWebhook } from "@/lib/payments/paddle";
import {
    drizzleEntitlementStore, getUserBilling, findUserByPaddleIds, findGrantByTransaction,
} from "@/lib/payments/store";

// Paddle webhook: exact raw body + Paddle-Signature verification,
// event_id idempotency, occurred_at ordering. Non-2xx = Paddle retries.
export async function POST(req: NextRequest) {
    const config = getPaddleConfig(process.env, { requireWebhook: true });
    if (!config) {
        console.error("[PADDLE_WEBHOOK] Paddle not configured; missing/invalid:",
            missingPaddleEnvNames().join(", ") || "prefix/environment mismatch");
        return new NextResponse("Webhook not configured", { status: 500 });
    }
    const rawBody = await req.text();
    const signature = req.headers.get("paddle-signature");
    try {
        const result = await processPaddleWebhook(
            {
                store: drizzleEntitlementStore, config,
                getUserBilling, findUserByPaddleIds, findGrantByTransaction,
            },
            rawBody, signature,
        );
        return NextResponse.json(result.body, { status: result.status });
    } catch (err) {
        console.error("[PADDLE_WEBHOOK_ERROR]", err);
        return new NextResponse("Internal Server Error", { status: 500 });
    }
}
