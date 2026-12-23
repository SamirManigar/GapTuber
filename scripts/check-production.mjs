import dotenv from "dotenv";
import { neon } from "@neondatabase/serverless";

dotenv.config({ path: process.env.ENV_FILE || ".env.local", quiet: true });

const errors = [];
const warnings = [];
const required = [
    "DATABASE_URL",
    "AUTH_SECRET",
    "AUTH_GOOGLE_ID",
    "AUTH_GOOGLE_SECRET",
    "GROQ_API_KEY",
    "YOUTUBE_API_KEY",
    "TOKEN_ENCRYPTION_KEY",
    "UPSTASH_REDIS_REST_URL",
    "UPSTASH_REDIS_REST_TOKEN",
    "CRON_SECRET",
    "NEXT_PUBLIC_APP_URL",
];

for (const name of required) {
    if (!process.env[name]?.trim()) errors.push(`${name} is missing`);
}

if (process.env.AUTH_SECRET && process.env.AUTH_SECRET.length < 32) {
    errors.push("AUTH_SECRET must contain at least 32 characters");
}
if (process.env.CRON_SECRET && process.env.CRON_SECRET.length < 32) {
    errors.push("CRON_SECRET must contain at least 32 characters");
}
if (process.env.TOKEN_ENCRYPTION_KEY && !/^[a-f\d]{64}$/i.test(process.env.TOKEN_ENCRYPTION_KEY)) {
    errors.push("TOKEN_ENCRYPTION_KEY must be exactly 64 hexadecimal characters");
}

try {
    const appUrl = new URL(process.env.NEXT_PUBLIC_APP_URL || "http://invalid.local");
    if (appUrl.protocol !== "https:") errors.push("NEXT_PUBLIC_APP_URL must use HTTPS in production");
    if (["localhost", "127.0.0.1"].includes(appUrl.hostname)) errors.push("NEXT_PUBLIC_APP_URL still points to a local host");
    if (appUrl.hostname === "gaptuber.app") {
        errors.push("NEXT_PUBLIC_APP_URL must use the canonical https://www.gaptuber.app origin");
    }
} catch {
    errors.push("NEXT_PUBLIC_APP_URL is not a valid URL");
}

// Paddle is the sole payment provider. Partial configuration is an error:
// checkout/webhooks fail closed, so half-configured means broken fulfilment.
const paddleVars = [
    "NEXT_PUBLIC_PADDLE_CLIENT_TOKEN",
    "PADDLE_API_KEY",
    "PADDLE_WEBHOOK_SECRET",
    "PADDLE_PRICE_LITE",
    "PADDLE_PRICE_PRO",
    "PADDLE_PRICE_LIFETIME",
];
const paddleMissing = paddleVars.filter((n) => !process.env[n]?.trim());
if (paddleMissing.length) {
    errors.push(`Paddle not fully configured; missing: ${paddleMissing.join(", ")}`);
}
const paddleEnv = (process.env.PADDLE_ENV?.trim() || "sandbox").toLowerCase();
if (paddleEnv !== "sandbox" && paddleEnv !== "live") {
    errors.push("PADDLE_ENV must be sandbox or live");
} else {
    const sandbox = paddleEnv === "sandbox";
    const token = process.env.NEXT_PUBLIC_PADDLE_CLIENT_TOKEN?.trim() ?? "";
    const apiKey = process.env.PADDLE_API_KEY?.trim() ?? "";
    if (token && !token.startsWith(sandbox ? "test_" : "live_")) {
        errors.push(`NEXT_PUBLIC_PADDLE_CLIENT_TOKEN prefix does not match PADDLE_ENV=${paddleEnv}`);
    }
    if (apiKey && !apiKey.startsWith(sandbox ? "pdl_sdbx_" : "pdl_live_")) {
        errors.push(`PADDLE_API_KEY prefix does not match PADDLE_ENV=${paddleEnv}`);
    }
    for (const name of ["PADDLE_PRICE_LITE", "PADDLE_PRICE_PRO", "PADDLE_PRICE_LIFETIME"]) {
        const v = process.env[name]?.trim() ?? "";
        if (v && !v.startsWith("pri_")) errors.push(`${name} must be a Paddle price ID (pri_...)`);
    }
    if (sandbox) {
        warnings.push("Paddle is in SANDBOX mode (PADDLE_ENV=sandbox): real payments will not be accepted");
    } else {
        console.log("Paddle mode: live (explicit PADDLE_ENV=live)");
    }
}
if (!process.env.NEXT_PUBLIC_SENTRY_DSN) {
    warnings.push("NEXT_PUBLIC_SENTRY_DSN is missing; production errors will have limited visibility");
}

if (!errors.length) {
    try {
        const sql = neon(process.env.DATABASE_URL);
        const schemaCheck = await sql.query(`
            SELECT
                to_regclass('public.baseline_performance') IS NOT NULL AS has_baselines,
                to_regclass('public.video_performance_snapshots') IS NOT NULL AS has_snapshots,
                to_regclass('public.payment_events') IS NOT NULL AS has_payment_events,
                EXISTS (
                    SELECT 1 FROM information_schema.columns
                    WHERE table_schema = 'public'
                      AND table_name = 'users'
                      AND column_name = 'paddle_customer_id'
                ) AS has_paddle_columns,
                EXISTS (
                    SELECT 1 FROM information_schema.columns
                    WHERE table_schema = 'public'
                      AND table_name = 'idea_vault'
                      AND column_name = 'outcome_multipliers'
                ) AS has_outcomes
        `);
        const state = schemaCheck[0];
        if (!state?.has_baselines || !state?.has_snapshots || !state?.has_outcomes || !state?.has_payment_events || !state?.has_paddle_columns) {
            errors.push("Database migrations have not been fully applied (outcome-learning and/or payment_events/Paddle columns missing)");
        }
    } catch (error) {
        errors.push(`Database readiness check failed: ${error instanceof Error ? error.message : "unknown error"}`);
    }
}

if (warnings.length) {
    console.warn("Production readiness warnings:");
    for (const warning of warnings) console.warn(`- ${warning}`);
}
if (errors.length) {
    console.error("Production readiness failed:");
    for (const error of errors) console.error(`- ${error}`);
    process.exitCode = 1;
} else {
    console.log("Production environment and database checks passed.");
}
