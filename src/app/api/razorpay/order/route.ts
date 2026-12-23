import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import Razorpay from "razorpay";
import { withPaymentRateLimit, getCachedOrder, cacheOrder } from "@/lib/security";
import { PLANS, isPlanKey, getRazorpayConfig } from "@/lib/payments/plans";

export async function POST(req: NextRequest) {
    try {
        const config = getRazorpayConfig();
        if (!config) {
            console.error("[RAZORPAY_ORDER] Razorpay not configured (missing/invalid key id or secret)");
            return new NextResponse("Payment gateway not configured", { status: 500 });
        }
        const session = await auth();
        if (!session?.user?.id) return new NextResponse("Unauthorized", { status: 401 });
        const userId = session.user.id;

        if (!(await withPaymentRateLimit(userId))) {
            return new NextResponse("Too many requests. Please wait before trying again.", { status: 429 });
        }
        const body = await req.json().catch(() => null);
        const planKey = body?.plan;
        if (!isPlanKey(planKey)) return new NextResponse("Invalid plan selected", { status: 400 });
        const plan = PLANS[planKey];

        const cached = await getCachedOrder(userId, planKey);
        if (cached) {
            return NextResponse.json({ id: cached, currency: plan.currencyInr, amount: plan.amountPaise });
        }
        const razorpay = new Razorpay({ key_id: config.keyId, key_secret: config.keySecret });
        const order = await razorpay.orders.create({
            amount: plan.amountPaise,
            currency: plan.currencyInr,
            receipt: `rcpt_${userId.slice(0, 8)}_${Date.now()}`,
            // Notes are the server-authoritative owner/plan record that
            // verify-payment and the webhook validate against.
            notes: { userId, plan: planKey },
        });
        await cacheOrder(userId, planKey, order.id as string);
        return NextResponse.json({ id: order.id, currency: order.currency, amount: order.amount });
    } catch (err) {
        console.error("[RAZORPAY_ORDER_ERROR]", err);
        return new NextResponse("Internal Server Error", { status: 500 });
    }
}
