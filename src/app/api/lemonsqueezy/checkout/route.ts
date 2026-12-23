import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import { lemonSqueezySetup, createCheckout } from "@lemonsqueezy/lemonsqueezy.js";
import { withPaymentRateLimit } from "@/lib/security";
import { isPlanKey, getLemonSqueezyConfig, missingLsEnvNames } from "@/lib/payments/plans";

export async function POST(req: NextRequest) {
    try {
        const session = await auth();
        if (!session?.user?.id || !session?.user?.email) {
            return new NextResponse("Unauthorized", { status: 401 });
        }
        const userId = session.user.id;
        if (!(await withPaymentRateLimit(userId))) {
            return new NextResponse("Too many requests. Please wait before trying again.", { status: 429 });
        }
        const body = await req.json().catch(() => null);
        const planKey = body?.plan;
        if (!isPlanKey(planKey)) return new NextResponse("Invalid plan selected", { status: 400 });

        const config = getLemonSqueezyConfig(process.env, { requireWebhook: true });
        const variantId = config?.variantIds[planKey];
        if (!config || !variantId) {
            console.error("[LS_CHECKOUT] Lemon Squeezy not configured; missing:",
                missingLsEnvNames().join(", ") || "variant");
            return new NextResponse("Payment gateway not configured", { status: 500 });
        }
        lemonSqueezySetup({ apiKey: config.apiKey });
        const returnUrl = `${process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000"}/dashboard`;
        const { data, error } = await createCheckout(config.storeId, variantId, {
            checkoutOptions: { embed: false, media: true, logo: true },
            checkoutData: {
                email: session.user.email,
                custom: { user_id: userId, plan: planKey },
            },
            productOptions: {
                enabledVariants: [parseInt(variantId)],
                redirectUrl: `${returnUrl}?success=true`,
                receiptButtonText: "Go to Dashboard",
                receiptThankYouNote: "Thank you for upgrading! Your credits have been added.",
            },
            // Explicit mode: test checkouts only when operator opted in.
            testMode: config.testMode,
            expiresAt: null,
        });
        if (error || !data?.data?.attributes?.url) {
            console.error("[LS_CHECKOUT_ERROR]", error);
            return new NextResponse("Failed to create checkout session", { status: 500 });
        }
        return NextResponse.json({ url: data.data.attributes.url });
    } catch (err) {
        console.error("[LS_CHECKOUT_ERROR]", err);
        return new NextResponse("Internal Server Error", { status: 500 });
    }
}
