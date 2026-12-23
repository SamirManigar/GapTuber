// Server-authoritative plan definitions. Prices, credits and tiers are
// defined here ONLY — never trust plan/amount/credits from a client.

export type PlanKey = "lite" | "pro" | "lifetime";
export type Tier = "free" | PlanKey;

export interface PlanDefinition {
    key: PlanKey;
    label: string;
    credits: number;
    tier: PlanKey;
    /** Razorpay amount in paise (INR). */
    amountPaise: number;
    currencyInr: "INR";
    /** Lemon Squeezy amount in cents (USD). */
    amountCents: number;
    currencyUsd: "USD";
    lsVariantEnv: string;
}

export const PLANS: Record<PlanKey, PlanDefinition> = {
    lite: {
        key: "lite", label: "Creator Lite", credits: 100, tier: "lite",
        amountPaise: 299 * 100, currencyInr: "INR",
        amountCents: 5 * 100, currencyUsd: "USD",
        lsVariantEnv: "LEMONSQUEEZY_LITE_VARIANT_ID",
    },
    pro: {
        key: "pro", label: "Creator Pro", credits: 500, tier: "pro",
        amountPaise: 799 * 100, currencyInr: "INR",
        amountCents: 15 * 100, currencyUsd: "USD",
        lsVariantEnv: "LEMONSQUEEZY_PRO_VARIANT_ID",
    },
    lifetime: {
        key: "lifetime", label: "Pro Credit Pack", credits: 5000, tier: "lifetime",
        amountPaise: 4999 * 100, currencyInr: "INR",
        amountCents: 99 * 100, currencyUsd: "USD",
        lsVariantEnv: "LEMONSQUEEZY_LIFETIME_VARIANT_ID",
    },
};

export function isPlanKey(v: unknown): v is PlanKey {
    return v === "lite" || v === "pro" || v === "lifetime";
}

export function planFromLsVariant(
    variantId: string | undefined | null,
    env: Record<string, string | undefined> = process.env,
): PlanDefinition | null {
    if (!variantId) return null;
    for (const plan of Object.values(PLANS)) {
        const configured = env[plan.lsVariantEnv]?.trim();
        if (configured && configured === String(variantId).trim()) return plan;
    }
    return null;
}

/** Razorpay mode is determined solely by the key-id prefix. */
export function razorpayKeyMode(keyId: string | undefined | null): "test" | "live" | null {
    if (!keyId) return null;
    if (keyId.startsWith("rzp_test_")) return "test";
    if (keyId.startsWith("rzp_live_")) return "live";
    return null;
}

export interface RazorpayConfig {
    keyId: string;
    keySecret: string;
    webhookSecret: string;
    testMode: boolean;
}

/** Returns null when any required Razorpay credential is missing/invalid. */
export function getRazorpayConfig(
    env: Record<string, string | undefined> = process.env,
    opts: { requireWebhook?: boolean } = {},
): RazorpayConfig | null {
    const keyId = env.NEXT_PUBLIC_RAZORPAY_KEY_ID?.trim();
    const keySecret = env.RAZORPAY_KEY_SECRET?.trim();
    const webhookSecret = env.RAZORPAY_WEBHOOK_SECRET?.trim() ?? "";
    const mode = razorpayKeyMode(keyId);
    if (!keyId || !keySecret || !mode) return null;
    if (opts.requireWebhook && !webhookSecret) return null;
    return { keyId, keySecret, webhookSecret, testMode: mode === "test" };
}

export interface LemonSqueezyConfig {
    apiKey: string;
    storeId: string;
    webhookSecret: string;
    testMode: boolean;
    /** True when LEMONSQUEEZY_TEST_MODE was explicitly set. */
    testModeExplicit: boolean;
    variantIds: Record<PlanKey, string>;
}

export function parseTestModeFlag(v: string | undefined): boolean | null {
    if (v === undefined || v.trim() === "") return null;
    const s = v.trim().toLowerCase();
    if (["true", "1", "yes"].includes(s)) return true;
    if (["false", "0", "no"].includes(s)) return false;
    return null;
}

/** Returns null when any required Lemon Squeezy credential is missing. */
export function getLemonSqueezyConfig(
    env: Record<string, string | undefined> = process.env,
    opts: { requireWebhook?: boolean } = {},
): LemonSqueezyConfig | null {
    const apiKey = env.LEMONSQUEEZY_API_KEY?.trim();
    const storeId = env.LEMONSQUEEZY_STORE_ID?.trim();
    const webhookSecret = env.LEMONSQUEEZY_WEBHOOK_SECRET?.trim() ?? "";
    const variantIds = {
        lite: env.LEMONSQUEEZY_LITE_VARIANT_ID?.trim() ?? "",
        pro: env.LEMONSQUEEZY_PRO_VARIANT_ID?.trim() ?? "",
        lifetime: env.LEMONSQUEEZY_LIFETIME_VARIANT_ID?.trim() ?? "",
    };
    if (!apiKey || !storeId) return null;
    if (opts.requireWebhook && !webhookSecret) return null;
    const flag = parseTestModeFlag(env.LEMONSQUEEZY_TEST_MODE);
    return {
        apiKey, storeId, webhookSecret,
        testMode: flag ?? false,
        testModeExplicit: flag !== null,
        variantIds,
    };
}

export function missingLsEnvNames(
    env: Record<string, string | undefined> = process.env,
): string[] {
    return [
        "LEMONSQUEEZY_API_KEY", "LEMONSQUEEZY_STORE_ID", "LEMONSQUEEZY_WEBHOOK_SECRET",
        "LEMONSQUEEZY_LITE_VARIANT_ID", "LEMONSQUEEZY_PRO_VARIANT_ID",
        "LEMONSQUEEZY_LIFETIME_VARIANT_ID",
    ].filter((n) => !env[n]?.trim());
}
