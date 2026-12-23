// Server-authoritative plan definitions (Paddle is the only provider).
// Price IDs come from env and are the authoritative price references;
// credits/tiers are defined here ONLY — never trust client-supplied
// amount, price, credits or tier.

export type PlanKey = "lite" | "pro" | "lifetime";
export type Tier = "free" | PlanKey;

export interface PlanDefinition {
    key: PlanKey;
    label: string;
    credits: number;
    tier: PlanKey;
    cadence: "monthly" | "one_time";
    /** Base USD price in cents (catalog proposal; Paddle Price ID is authoritative). */
    amountCentsUsd: number;
    /** Env var holding the Paddle Price ID (pri_...) for this plan. */
    priceIdEnv: string;
}

export const PLANS: Record<PlanKey, PlanDefinition> = {
    lite: {
        key: "lite", label: "Creator Lite", credits: 100, tier: "lite",
        cadence: "monthly", amountCentsUsd: 500, priceIdEnv: "PADDLE_PRICE_LITE",
    },
    pro: {
        key: "pro", label: "Creator Pro", credits: 500, tier: "pro",
        cadence: "monthly", amountCentsUsd: 1500, priceIdEnv: "PADDLE_PRICE_PRO",
    },
    lifetime: {
        key: "lifetime", label: "Pro Credit Pack", credits: 5000, tier: "lifetime",
        cadence: "one_time", amountCentsUsd: 9900, priceIdEnv: "PADDLE_PRICE_LIFETIME",
    },
};

export function isPlanKey(v: unknown): v is PlanKey {
    return v === "lite" || v === "pro" || v === "lifetime";
}

export type PaddleEnvironment = "sandbox" | "live";

export interface PaddleConfig {
    environment: PaddleEnvironment;
    /** Client-side token for Paddle.js (test_... sandbox, live_... live). */
    clientToken: string;
    /** Server API key (pdl_sdbx_... sandbox, pdl_live_... live). */
    apiKey: string;
    webhookSecret: string;
    priceIds: Record<PlanKey, string>;
    testMode: boolean;
}

export const PADDLE_ENV_VARS = [
    "PADDLE_ENV",
    "NEXT_PUBLIC_PADDLE_CLIENT_TOKEN",
    "PADDLE_API_KEY",
    "PADDLE_WEBHOOK_SECRET",
    "PADDLE_PRICE_LITE",
    "PADDLE_PRICE_PRO",
    "PADDLE_PRICE_LIFETIME",
] as const;

export function missingPaddleEnvNames(
    env: Record<string, string | undefined> = process.env,
): string[] {
    return PADDLE_ENV_VARS.filter((n) => n !== "PADDLE_ENV" && !env[n]?.trim());
}

/**
 * Fail-closed Paddle config. PADDLE_ENV defaults to sandbox; live must be
 * explicit. Token/key prefixes must match the environment, price IDs must
 * look like Paddle price IDs. Returns null on any missing/invalid value.
 */
export function getPaddleConfig(
    env: Record<string, string | undefined> = process.env,
    opts: { requireWebhook?: boolean; requireApiKey?: boolean } = {},
): PaddleConfig | null {
    const rawEnv = env.PADDLE_ENV?.trim().toLowerCase() || "sandbox";
    if (rawEnv !== "sandbox" && rawEnv !== "live") return null;
    const environment = rawEnv as PaddleEnvironment;
    const sandbox = environment === "sandbox";

    const clientToken = env.NEXT_PUBLIC_PADDLE_CLIENT_TOKEN?.trim() ?? "";
    const apiKey = env.PADDLE_API_KEY?.trim() ?? "";
    const webhookSecret = env.PADDLE_WEBHOOK_SECRET?.trim() ?? "";
    const priceIds: Record<PlanKey, string> = {
        lite: env.PADDLE_PRICE_LITE?.trim() ?? "",
        pro: env.PADDLE_PRICE_PRO?.trim() ?? "",
        lifetime: env.PADDLE_PRICE_LIFETIME?.trim() ?? "",
    };

    if (!clientToken.startsWith(sandbox ? "test_" : "live_")) return null;
    if (Object.values(priceIds).some((id) => !id.startsWith("pri_"))) return null;
    if (opts.requireWebhook && !webhookSecret) return null;
    if (apiKey && !apiKey.startsWith(sandbox ? "pdl_sdbx_" : "pdl_live_")) return null;
    if (opts.requireApiKey && !apiKey) return null;

    return {
        environment, clientToken, apiKey, webhookSecret, priceIds,
        testMode: sandbox,
    };
}

export function planFromPriceId(
    priceId: string | undefined | null,
    config: Pick<PaddleConfig, "priceIds">,
): PlanDefinition | null {
    if (!priceId) return null;
    for (const plan of Object.values(PLANS)) {
        if (config.priceIds[plan.key] === priceId) return plan;
    }
    return null;
}

/** Paddle API base URL for the environment. */
export function paddleApiBase(environment: PaddleEnvironment): string {
    return environment === "sandbox"
        ? "https://sandbox-api.paddle.com"
        : "https://api.paddle.com";
}
