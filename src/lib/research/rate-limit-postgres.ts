// PostgreSQL-backed distributed rate limiter (staging-only opt-in).
//
// Alternative to Upstash for the isolated staging deployment, where the
// app already has a dedicated Neon database and a second free Upstash
// database may not exist. Selected ONLY by RESEARCH_RATE_LIMITER=postgres
// under the posture rules in rate-limit.ts — production refuses it and
// still requires Upstash; it is never a silent fallback.
//
// Design: fixed window, one row per (bucket_key, window_start) in
// rate_limit_buckets (migration 0009). Each check is a SINGLE atomic
// upsert:
//   INSERT ... ON CONFLICT (bucket_key, window_start)
//   DO UPDATE SET count = count + 1 RETURNING count
// Postgres serialises concurrent upserts on the conflicting row, so
// increments cannot be lost or double-counted across instances — the
// returned count is the authoritative position in the window, and the
// request is allowed iff count <= max. Rejected requests also
// increment (standard fixed-window behaviour; the count simply stays
// above max until the window rolls).
//
// Window start is computed in SQL from now(), so all instances share
// the database clock — no per-instance clock skew splitting buckets.
//
// Fixed vs sliding: unlike the Upstash sliding window, a fixed window
// permits a boundary burst of up to 2x max across a window edge
// (120 at 11:59:59 + 120 at 12:00:00). Acceptable for staging abuse
// protection; one more reason production keeps Upstash.
//
// Failure mode: FAIL CLOSED. Any DB error returns "unavailable"
// (route -> 503), never allowed. This costs nothing in practice: if
// the staging DB is unreachable the MCP service itself cannot serve
// research data either.
//
// Cost/latency: one extra indexed upsert round trip per MCP request
// on the existing pooled connection (same Neon region, ~ms). Neon
// scale-to-zero: the first request after idle pays the compute wake,
// but that wake is already incurred by the MCP request's own DB work,
// so the limiter adds no extra wake. Row contention is per-user and
// trivial at 120/min. Cleanup: expired buckets are deleted by
// cleanupExpiredRateLimitBuckets(), intended to piggyback the daily
// retention sweep; the expires_at index keeps it cheap, and stale
// rows are harmless if cleanup lags (they are never read again).

import { sql } from "drizzle-orm";
import type { DB } from "../../db";
import type { ResearchMcpRateLimitResult } from "./rate-limit";

/** Storage seam so the limiter logic is testable without a database. */
export interface RateLimitBucketStore {
    /**
     * Atomically increment the bucket for the current fixed window and
     * return the new count. Implementations must be atomic under
     * concurrency (single-statement upsert in Postgres).
     */
    increment(bucketKey: string, windowMs: number): Promise<number>;
    /** Delete buckets expired before `before`; returns rows deleted. */
    cleanupExpired(before: Date): Promise<number>;
}

/** Drizzle/Neon implementation; DB handle resolved lazily like the
 *  research store so importing this module needs no DATABASE_URL. */
export function createDrizzleRateLimitBucketStore(
    injectedDb?: DB,
): RateLimitBucketStore {
    let cached: DB | null = injectedDb ?? null;
    const getDb = async (): Promise<DB> => {
        if (!cached) cached = (await import("../../db")).db;
        return cached;
    };
    return {
        async increment(bucketKey, windowMs) {
            const db = await getDb();
            const windowSeconds = windowMs / 1000;
            const result = await db.execute(sql`
                INSERT INTO rate_limit_buckets
                    (bucket_key, window_start, count, expires_at)
                SELECT ${bucketKey},
                       to_timestamp(floor(extract(epoch FROM now())
                           / ${windowSeconds}) * ${windowSeconds}),
                       1,
                       to_timestamp(floor(extract(epoch FROM now())
                           / ${windowSeconds}) * ${windowSeconds})
                           + make_interval(secs => ${windowSeconds})
                ON CONFLICT (bucket_key, window_start)
                DO UPDATE SET count = rate_limit_buckets.count + 1
                RETURNING count
            `);
            const rows = (result as unknown as {
                rows?: Array<{ count: number | string }>;
            }).rows;
            const count = Number(rows?.[0]?.count);
            if (!Number.isFinite(count)) {
                throw new Error("rate-limit upsert returned no count");
            }
            return count;
        },
        async cleanupExpired(before) {
            const db = await getDb();
            const result = await db.execute(sql`
                DELETE FROM rate_limit_buckets
                WHERE expires_at < ${before.toISOString()}
                RETURNING bucket_key
            `);
            return (result as unknown as { rows?: unknown[] })
                .rows?.length ?? 0;
        },
    };
}

export interface PostgresRateLimiterDeps {
    max: number;
    windowMs: number;
    store?: RateLimitBucketStore;
    /** Bucket namespace; defaults to the MCP route's Upstash prefix. */
    keyPrefix?: string;
}

/**
 * Build the (userId) => allowed | "unavailable" limiter consumed by
 * createResearchMcpRateLimiter's postgresLimiter dep.
 */
export function createPostgresRateLimiter(
    deps: PostgresRateLimiterDeps,
): (userId: string) => Promise<ResearchMcpRateLimitResult> {
    const store = deps.store ?? createDrizzleRateLimitBucketStore();
    const prefix = deps.keyPrefix ?? "research-mcp";
    return async (userId: string) => {
        try {
            const count = await store.increment(
                `${prefix}:${userId}`, deps.windowMs,
            );
            return count <= deps.max;
        } catch (err) {
            // Fail closed: a limiter that cannot count must not allow.
            console.error(
                "[ResearchRateLimit] Postgres limiter error — " +
                "failing closed:", err,
            );
            return "unavailable";
        }
    };
}

/** Delete long-expired buckets; call from the retention sweep/cron. */
export async function cleanupExpiredRateLimitBuckets(
    store: RateLimitBucketStore = createDrizzleRateLimitBucketStore(),
    now: Date = new Date(),
): Promise<number> {
    // Keep one hour of slack so a bucket is never deleted while a
    // slow instance might still be counting into it.
    return store.cleanupExpired(new Date(now.getTime() - 60 * 60_000));
}
