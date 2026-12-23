import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import Razorpay from "razorpay";
import { getRazorpayConfig } from "@/lib/payments/plans";
import { verifyRazorpayPayment } from "@/lib/payments/razorpay";
import { drizzleEntitlementStore } from "@/lib/payments/store";

export async function POST(req: NextRequest) {
    const session = await auth();
    if (!session?.user?.id) return new NextResponse("Unauthorized", { status: 401 });

    const config = getRazorpayConfig();
    if (!config) {
        console.error("[RAZORPAY_VERIFY] Razorpay not configured");
        return new NextResponse("Payment gateway not configured", { status: 500 });
    }
    const body = await req.json().catch(() => null);
    if (!body) return new NextResponse("Invalid request body", { status: 400 });

    const razorpay = new Razorpay({ key_id: config.keyId, key_secret: config.keySecret });
    const result = await verifyRazorpayPayment(
        {
            store: drizzleEntitlementStore,
            keySecret: config.keySecret,
            webhookSecret: config.webhookSecret,
            testMode: config.testMode,
            fetchOrder: async (id) => razorpay.orders.fetch(id) as never,
            fetchPayment: async (id) => razorpay.payments.fetch(id) as never,
        },
        {
            sessionUserId: session.user.id,
            orderId: body.razorpay_order_id,
            paymentId: body.razorpay_payment_id,
            signature: body.razorpay_signature,
            clientPlan: body.plan, // ignored by core; plan comes from order notes
        },
    );
    return NextResponse.json(result.body, { status: result.status });
}
