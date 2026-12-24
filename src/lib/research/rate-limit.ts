// Production rate-limit posture for the Research MCP route.
//
// The MCP endpoint is multi-instance/serverless in production, where a
// per-process in-memory limiter is not a real per-user limit (each
// instance counts separately and resets on cold start). Posture:
//   - production + Upstash configured  -> shared Upstash limiter;
//   - production + Upstash missing     -> FAIL CLOSED: the route returns
//     503 (see mcp.ts) instead of silently using the in-memory fallback;
//   - dev/test (NODE_ENV != production) -> in-memory fallback is allowed
//     and documented as local-only; it must never be relied on deployed.
//
// The same fail-closed rule applies when Upstash is configured but
// unreachable: src/lib/rate-limit reports `unavailable` for the MCP
// limiter (opt-in failClosed) and the route answers 503, not fail-open.
//
// PostgreSQL limiter (staging-only opt-in, never a silent fallback):
//   RESEARCH_RATE_LIMITER=postgres selects the fixed-window bucket
//   limiter in rate-limit-postgres.ts against the app's own database
//   (the isolated Neon staging DB). It is honoured ONLY outside
//   production, or when RESEARCH_ENV=staging explicitly marks a staging
//   deployment (which runs NODE_ENV=production). In real production
//   (NODE_ENV=production, RESEARCH_ENV unset/other) the flag is REFUSED
//   and the route fails closed 503: production still requires Upstash.
//   An unrecognised RESEARCH_RATE_LIMITER value also fails closed
//   everywhere, so a typo can never degrade limiting silently.

export type ResearchRateLimitPosture =
    | { mode: "upstash" }
    | { mode: "postgres" }
    | { mode: "memory-dev" }
    | { mode: "unavailable-prod"; reason: string };

export function researchRateLimitPosture(
    env: Record<string, string | undefined> = process.env,
): ResearchRateLimitPosture {
    const selector = env.RESEARCH_RATE_LIMITER?.trim().toLowerCase();
    const isProduction = env.NODE_ENV === "production";
    const isStaging = env.RESEARCH_ENV?.trim().toLowerCase() === "staging";

    if (selector === "postgres") {
        if (isProduction && !isStaging) {
            return {
                mode: "unavailable-prod",
                reason:
                    "RESEARCH_RATE_LIMITER=postgres is staging-only and is " +
                    "refused in production; production Research MCP rate " +
                    "limiting requires Upstash (UPSTASH_REDIS_REST_URL / " +
                    "UPSTASH_REDIS_REST_TOKEN). Set RESEARCH_ENV=staging " +
                    "only on a genuine staging deployment.",
            };
        }
        if (!env.DATABASE_URL) {
            return {
                mode: "unavailable-prod",
                reason:
                    "RESEARCH_RATE_LIMITER=postgres requires DATABASE_URL " +
                    "(the isolated staging database); refusing to fall " +
                    "back to another limiter.",
            };
        }
        return { mode: "postgres" };
    }
    if (selector && selector !== "upstash") {
        return {
            mode: "unavailable-prod",
            reason:
                `Unrecognised RESEARCH_RATE_LIMITER="${selector}"; ` +
                "expected \"upstash\" (default) or \"postgres\" " +
                "(staging only). Failing closed.",
        };
    }

    const upstashConfigured = Boolean(
        env.UPSTASH_REDIS_REST_URL && env.UPSTASH_REDIS_REST_TOKEN,
    );
    if (upstashConfigured) return { mode: "upstash" };
    if (isProduction) {
        return {
            mode: "unavailable-prod",
            reason:
                "UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN are " +
                "required in production for Research MCP rate limiting; " +
                "refusing to fall back to a per-instance in-memory limiter.",
        };
    }
    return { mode: "memory-dev" };
}

/** Limiter result consumed by createResearchMcpHandler. */
export type ResearchMcpRateLimitResult = boolean | "unavailable";

export interface ResearchMcpLimiterDeps {
    env?: Record<string, string | undefined>;
    /**
     * Shared limiter (route wires src/lib/rate-limit with failClosed).
     * Return "unavailable" when the backing store cannot be reached.
     */
    sharedLimiter: (
        userId: string,
    ) => Promise<ResearchMcpRateLimitResult>;
    /**
     * PostgreSQL bucket limiter (rate-limit-postgres.ts). Consulted
     * only in postgres posture (explicit staging opt-in); if the
     * posture selects it but no limiter is wired, fail closed.
     */
    postgresLimiter?: (
        userId: string,
    ) => Promise<ResearchMcpRateLimitResult>;
    /** Dev/test-only in-memory limiter. */
    memoryLimiter: (userId: string) => Promise<boolean>;
}

/**
 * Build the route's rateLimit dep. In production without Upstash this
 * always returns "unavailable" (handler -> 503); the memory limiter is
 * only ever consulted outside production, and the Postgres limiter
 * only under its explicit staging opt-in.
 */
export function createResearchMcpRateLimiter(
    deps: ResearchMcpLimiterDeps,
): (userId: string) => Promise<ResearchMcpRateLimitResult> {
    const posture = researchRateLimitPosture(deps.env ?? process.env);
    return async (userId: string) => {
        switch (posture.mode) {
            case "unavailable-prod":
                return "unavailable";
            case "upstash":
                return deps.sharedLimiter(userId);
            case "postgres":
                return deps.postgresLimiter
                    ? deps.postgresLimiter(userId)
                    : "unavailable";
            case "memory-dev":
                return deps.memoryLimiter(userId);
        }
    };
}

/** Simple sliding-window limiter for dev/test only (per-process). */
export function createMemoryRateLimiter(
    max: number, windowMs: number,
): (userId: string) => Promise<boolean> {
    const hits = new Map<string, number[]>();
    return async (userId: string) => {
        const nowMs = Date.now();
        const recent = (hits.get(userId) ?? [])
            .filter((t) => nowMs - t < windowMs);
        if (recent.length >= max) {
            hits.set(userId, recent);
            return false;
        }
        recent.push(nowMs);
        hits.set(userId, recent);
        return true;
    };
}
