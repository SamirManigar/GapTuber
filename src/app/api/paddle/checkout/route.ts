import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import { withPaymentRateLimit } from "@/lib/security";
import { getPaddleConfig, isPlanKey, missingPaddleEnvNames } from "@/lib/payments/plans";
import { buildCheckoutPayload } from "@/lib/payments/paddle";
import { drizzlePaymentStore, getUserBilling } from "@/lib/payments/store";

// Returns the server-authoritative Paddle.js checkout payload.
// Client sends a plan key only; price ID and custom data are server-set.
// No entitlement is granted here — the webhook is the source of truth.
export async function POST(req: NextRequest) {
    try {
        const session = await auth();
        if (!session?.user?.id || !session?.user?.email) {
            return new NextResponse("Unauthorized", { status: 401 });
        }
        if (!(await withPaymentRateLimit(session.user.id))) {
            return new NextResponse("Too many requests. Please wait before trying again.", { status: 429 });
        }
        const body = await req.json().catch(() => null);
        if (!isPlanKey(body?.plan)) {
            return new NextResponse("Invalid plan selected", { status: 400 });
        }
        const config = getPaddleConfig(process.env, { requireWebhook: true });
        if (!config) {
            console.error("[PADDLE_CHECKOUT] Paddle not configured; missing/invalid:",
                missingPaddleEnvNames().join(", ") || "prefix/environment mismatch");
            return new NextResponse("Payment gateway not configured", { status: 500 });
        }
        const billing = await getUserBilling(session.user.id);
        const payload = await buildCheckoutPayload(
            { store: drizzlePaymentStore, config }, {
            id: session.user.id,
            email: session.user.email,
                paddleCustomerId: billing?.paddleCustomerId ?? null,
            }, body.plan);
        if (!payload) return new NextResponse("Invalid plan selected", { status: 400 });
        return NextResponse.json(payload);
    } catch (err) {
        console.error("[PADDLE_CHECKOUT_ERROR]", err);
        return new NextResponse("Internal Server Error", { status: 500 });
    }
}
