// PostgreSQL rate limiter (staging-only opt-in) + posture gates.
// The bucket store is faked with the same fixed-window semantics; its
// increment body is synchronous, mirroring the atomicity the single
// upsert statement provides in Postgres.
import { describe, expect, it, vi } from "vitest";
import {
    createMemoryRateLimiter, createResearchMcpRateLimiter,
    researchRateLimitPosture,
} from "./rate-limit";
import {
    cleanupExpiredRateLimitBuckets, createPostgresRateLimiter,
    type RateLimitBucketStore,
} from "./rate-limit-postgres";

function fakeBucketStore(clock: { nowMs: number }) {
    const buckets = new Map<string, { count: number; expiresAt: number }>();
    const store: RateLimitBucketStore = {
        async increment(bucketKey, windowMs) {
            const windowStart = Math.floor(clock.nowMs / windowMs) * windowMs;
            const key = `${bucketKey}@${windowStart}`;
            const existing = buckets.get(key);
            const count = (existing?.count ?? 0) + 1;
            buckets.set(key, { count, expiresAt: windowStart + windowMs });
            return count;
        },
        async cleanupExpired(before) {
            let deleted = 0;
            for (const [key, bucket] of buckets) {
                if (bucket.expiresAt < before.getTime()) {
                    buckets.delete(key);
                    deleted++;
                }
            }
            return deleted;
        },
    };
    return { store, buckets };
}

const STAGING_ENV = {
    NODE_ENV: "production",
    RESEARCH_ENV: "staging",
    RESEARCH_RATE_LIMITER: "postgres",
    DATABASE_URL: "postgres://staging-only",
};

describe("postgres rate limiter", () => {
    it("enforces the limit per user within a window", async () => {
        const clock = { nowMs: 1_700_000_000_000 };
        const { store } = fakeBucketStore(clock);
        const limiter = createPostgresRateLimiter({
            max: 3, windowMs: 60_000, store,
        });
        expect(await limiter("user-a")).toBe(true);
        expect(await limiter("user-a")).toBe(true);
        expect(await limiter("user-a")).toBe(true);
        expect(await limiter("user-a")).toBe(false);
        expect(await limiter("user-a")).toBe(false);
        // Separate bucket per user.
        expect(await limiter("user-b")).toBe(true);
    });

    it("resets when the fixed window rolls", async () => {
        const clock = { nowMs: 1_700_000_040_000 };
        const { store } = fakeBucketStore(clock);
        const limiter = createPostgresRateLimiter({
            max: 2, windowMs: 60_000, store,
        });
        expect(await limiter("u")).toBe(true);
        expect(await limiter("u")).toBe(true);
        expect(await limiter("u")).toBe(false);
        clock.nowMs += 60_000;
        expect(await limiter("u")).toBe(true);
        expect(await limiter("u")).toBe(true);
        expect(await limiter("u")).toBe(false);
    });

    it("concurrent increments are atomic: exactly max allowed", async () => {
        const clock = { nowMs: 1_700_000_000_000 };
        const { store } = fakeBucketStore(clock);
        const limiter = createPostgresRateLimiter({
            max: 10, windowMs: 60_000, store,
        });
        const results = await Promise.all(
            Array.from({ length: 50 }, () => limiter("burst-user")),
        );
        expect(results.filter((r) => r === true)).toHaveLength(10);
        expect(results.filter((r) => r === false)).toHaveLength(40);
    });

    it("fails closed (unavailable) on DB error, never allows", async () => {
        const limiter = createPostgresRateLimiter({
            max: 10, windowMs: 60_000,
            store: {
                increment: async () => { throw new Error("db down"); },
                cleanupExpired: async () => 0,
            },
        });
        expect(await limiter("u")).toBe("unavailable");
    });

    it("cleanup deletes only long-expired buckets", async () => {
        const clock = { nowMs: 1_700_000_000_000 };
        const { store, buckets } = fakeBucketStore(clock);
        const limiter = createPostgresRateLimiter({
            max: 5, windowMs: 60_000, store,
        });
        await limiter("old-user");
        clock.nowMs += 2 * 60 * 60_000; // +2h
        await limiter("fresh-user");
        const deleted = await cleanupExpiredRateLimitBuckets(
            store, new Date(clock.nowMs),
        );
        expect(deleted).toBe(1);
        expect(buckets.size).toBe(1);
    });
});

describe("postgres posture gates (production fail-closed preserved)", () => {
    it("staging opt-in selects postgres", () => {
        expect(researchRateLimitPosture(STAGING_ENV).mode).toBe("postgres");
        expect(researchRateLimitPosture({
            NODE_ENV: "development",
            RESEARCH_RATE_LIMITER: "postgres",
            DATABASE_URL: "postgres://local",
        }).mode).toBe("postgres");
    });

    it("production without RESEARCH_ENV=staging refuses postgres flag", async () => {
        const env = { ...STAGING_ENV, RESEARCH_ENV: undefined };
        expect(researchRateLimitPosture(env).mode).toBe("unavailable-prod");
        const postgres = vi.fn(async () => true as const);
        const memory = vi.fn(async () => true);
        const shared = vi.fn(async () => true as const);
        const limiter = createResearchMcpRateLimiter({
            env, sharedLimiter: shared,
            postgresLimiter: postgres, memoryLimiter: memory,
        });
        expect(await limiter("u")).toBe("unavailable");
        expect(postgres).not.toHaveBeenCalled();
        expect(memory).not.toHaveBeenCalled();
        expect(shared).not.toHaveBeenCalled();
    });

    it("RESEARCH_ENV=production also refuses the postgres flag", () => {
        expect(researchRateLimitPosture({
            ...STAGING_ENV, RESEARCH_ENV: "production",
        }).mode).toBe("unavailable-prod");
    });

    it("postgres flag without DATABASE_URL fails closed", () => {
        expect(researchRateLimitPosture({
            ...STAGING_ENV, DATABASE_URL: undefined,
        }).mode).toBe("unavailable-prod");
    });

    it("unrecognised selector fails closed everywhere (no silent fallback)", () => {
        expect(researchRateLimitPosture({
            NODE_ENV: "development", RESEARCH_RATE_LIMITER: "postgress",
        }).mode).toBe("unavailable-prod");
        expect(researchRateLimitPosture({
            NODE_ENV: "production", RESEARCH_RATE_LIMITER: "memory",
            UPSTASH_REDIS_REST_URL: "https://example.upstash.io",
            UPSTASH_REDIS_REST_TOKEN: "token",
        }).mode).toBe("unavailable-prod");
    });

    it("default posture unchanged: prod requires Upstash, dev memory", () => {
        expect(researchRateLimitPosture({ NODE_ENV: "production" }).mode)
            .toBe("unavailable-prod");
        expect(researchRateLimitPosture({
            NODE_ENV: "production", RESEARCH_RATE_LIMITER: "upstash",
            UPSTASH_REDIS_REST_URL: "https://example.upstash.io",
            UPSTASH_REDIS_REST_TOKEN: "token",
        }).mode).toBe("upstash");
        expect(researchRateLimitPosture({ NODE_ENV: "development" }).mode)
            .toBe("memory-dev");
    });

    it("staging postgres limiter wired through; DB error -> unavailable", async () => {
        const clock = { nowMs: 1_700_000_000_000 };
        const { store } = fakeBucketStore(clock);
        const limiter = createResearchMcpRateLimiter({
            env: STAGING_ENV,
            sharedLimiter: async () => true,
            postgresLimiter: createPostgresRateLimiter({
                max: 2, windowMs: 60_000, store,
            }),
            memoryLimiter: createMemoryRateLimiter(100, 60_000),
        });
        expect(await limiter("u")).toBe(true);
        expect(await limiter("u")).toBe(true);
        expect(await limiter("u")).toBe(false);

        const broken = createResearchMcpRateLimiter({
            env: STAGING_ENV,
            sharedLimiter: async () => true,
            postgresLimiter: createPostgresRateLimiter({
                max: 2, windowMs: 60_000,
                store: {
                    increment: async () => { throw new Error("db down"); },
                    cleanupExpired: async () => 0,
                },
            }),
            memoryLimiter: async () => true,
        });
        expect(await broken("u")).toBe("unavailable");
    });

    it("postgres posture without wired limiter fails closed", async () => {
        const limiter = createResearchMcpRateLimiter({
            env: STAGING_ENV,
            sharedLimiter: async () => true,
            memoryLimiter: async () => true,
        });
        expect(await limiter("u")).toBe("unavailable");
    });
});
