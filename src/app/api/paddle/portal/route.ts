import { NextResponse } from "next/server";
import { auth } from "@/auth";
import { getPaddleConfig, missingPaddleEnvNames } from "@/lib/payments/plans";
import { createPortalSession } from "@/lib/payments/paddle";
import { getUserBilling } from "@/lib/payments/store";

// Mints a fresh Paddle customer portal session for the signed-in user.
// Customer/subscription IDs are resolved server-side, never from input.
export async function POST() {
    try {
        const session = await auth();
        if (!session?.user?.id) {
            return new NextResponse("Unauthorized", { status: 401 });
        }
        const config = getPaddleConfig(process.env, { requireApiKey: true });
        if (!config) {
            console.error("[PADDLE_PORTAL] Paddle not configured; missing/invalid:",
                missingPaddleEnvNames().join(", ") || "prefix/environment mismatch");
            return new NextResponse("Payment gateway not configured", { status: 500 });
        }
        const billing = await getUserBilling(session.user.id);
        if (!billing?.paddleCustomerId) {
            return new NextResponse("No billing account yet", { status: 404 });
        }
        const url = await createPortalSession(
            config, billing.paddleCustomerId,
            billing.paddleSubscriptionId ? [billing.paddleSubscriptionId] : [],
        );
        if (!url) return new NextResponse("Could not open billing portal", { status: 502 });
        return NextResponse.json({ url });
    } catch (err) {
        console.error("[PADDLE_PORTAL_ERROR]", err);
        return new NextResponse("Internal Server Error", { status: 500 });
    }
}
