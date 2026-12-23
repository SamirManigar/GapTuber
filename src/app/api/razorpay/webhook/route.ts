import { NextRequest, NextResponse } from "next/server";
import Razorpay from "razorpay";
import { getRazorpayConfig } from "@/lib/payments/plans";
import { handleRazorpayWebhook } from "@/lib/payments/razorpay";
import { drizzleEntitlementStore } from "@/lib/payments/store";

export async function POST(req: NextRequest) {
    const rawBody = await req.text();
    const config = getRazorpayConfig(process.env, { requireWebhook: true });
    if (!config) {
        // Fail closed: never acknowledge webhooks we cannot verify.
        console.error("[RAZORPAY_WEBHOOK] Razorpay webhook not configured");
        return NextResponse.json({ error: "webhook not configured" }, { status: 500 });
    }
    const razorpay = new Razorpay({ key_id: config.keyId, key_secret: config.keySecret });
    const result = await handleRazorpayWebhook(
        {
            store: drizzleEntitlementStore,
            keySecret: config.keySecret,
            webhookSecret: config.webhookSecret,
            testMode: config.testMode,
            fetchOrder: async (id) => razorpay.orders.fetch(id) as never,
            fetchPayment: async (id) => razorpay.payments.fetch(id) as never,
        },
        { rawBody, signature: req.headers.get("x-razorpay-signature") },
    );
    return NextResponse.json(result.body, { status: result.status });
}
