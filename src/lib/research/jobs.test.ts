// Background jobs: enqueue wiring, worker chaining, pause/cancel,
// idempotent retries + dead-letter, stale-run recovery, retention cron,
// and production rate-limit fail-closed. Inngest sending is mocked; the
// worker/cron handlers are invoked directly with event payloads.
import { describe, it, expect, vi } from "vitest";
import { createMemoryResearchStore } from "./store-memory";
import { createResearchService } from "./service";
import { createResearchEnqueue, type ResearchEventSender } from "./enqueue";
import {
    RESEARCH_STEP_EVENT, createResearchRetentionHandler,
    createResearchStepHandler, markResearchRunDeadLetter,
    reenqueueStaleResearchRuns, runResearchRetentionSweep,
    type ResearchStepEventData,
} from "./jobs";
import { createResearchMcpHandler } from "./mcp";
import {
    createMemoryRateLimiter, createResearchMcpRateLimiter,
    researchRateLimitPosture,
} from "./rate-limit";
import type { VideoSampleRecord } from "./types";

const ctx = { userId: "user-a", scopes: ["research:write"] };
const startInput = {
    goal: "faceless history explainers", language: "en", regions: ["US"],
    audience: "history fans", format: "long-form",
};

type SentEvent = Parameters<ResearchEventSender>[0];

function harness(opts: {
    env?: Record<string, string | undefined>;
    sendImpl?: ResearchEventSender;
} = {}) {
    const store = createMemoryResearchStore();
    const sent: SentEvent[] = [];
    const send: ResearchEventSender = opts.sendImpl
        ?? (async (event) => { sent.push(event); });
    const enqueue = createResearchEnqueue({
        send, store, env: opts.env ?? { NODE_ENV: "test" },
    });
    const service = createResearchService(store, { enqueueStep: enqueue });
    const handler = createResearchStepHandler({
        service, store, enqueueNext: enqueue,
    });
    return { store, sent, enqueue, service, handler };
}

describe("start/resume enqueue -> worker -> progress", () => {
    it("research_start enqueues research/run.step; worker chains until blocked", async () => {
        const { store, sent, service, handler } = harness();
        const started = await service.start(ctx, startInput);
        expect(started.enqueue.enqueued).toBe(true);
        expect(sent).toHaveLength(1);
        expect(sent[0].name).toBe(RESEARCH_STEP_EVENT);
        expect(sent[0].data).toMatchObject({
            userId: "user-a", runId: started.runId, reason: "start",
        });
        expect(sent[0].data.stepKey).toContain(`${started.runId}:intake:`);

        // Worker delivery 1: intake -> niche, enqueues next step.
        const first = await handler({ data: sent[0].data });
        expect(first.action).toBe("niche_tree");
        expect(first.enqueuedNext).toBe(true);
        expect(sent).toHaveLength(2);
        expect(sent[1].data.reason).toBe("next_step");

        // Worker delivery 2: niche -> sample_plan, blocked on evidence,
        // chain stops (no further enqueue).
        const second = await handler({ data: sent[1].data });
        expect(second.action).toBe("blocked");
        expect(second.enqueuedNext).toBe(false);
        expect(sent).toHaveLength(2);
        const status = await service.getStatus(ctx, { runId: started.runId });
        expect(status.phase).toBe("sample_plan");
        expect(status.blockers.length).toBeGreaterThan(0);
        expect(await store.listNicheCandidates("user-a", started.runId))
            .not.toHaveLength(0);
    });

    it("full chain after evidence: resume wakes, analysis -> plan -> report stop", async () => {
        const { store, sent, service, handler } = harness();
        const { runId } = await service.start(ctx, startInput);
        await handler({ data: sent[0].data });
        await handler({ data: sent[1].data }); // blocked on evidence
        await service.addVideoEvidence(ctx, {
            runId, reference: "https://example.com/video",
            notes: "Strong hook in first 5 seconds.",
        });

        const resumed = await service.resume(ctx, { runId });
        expect(resumed.enqueue.enqueued).toBe(true);
        const wake = sent[sent.length - 1];
        expect(wake.data.reason).toBe("resume");

        const analysis = await handler({ data: wake.data });
        expect(analysis.action).toBe("analysis");
        expect(analysis.enqueuedNext).toBe(true);
        const plan = await handler({ data: sent[sent.length - 1].data });
        expect(plan.action).toBe("plan");
        expect(plan.enqueuedNext).toBe(true);
        const report = await handler({ data: sent[sent.length - 1].data });
        expect(report.action).toBe("report");
        expect(report.enqueuedNext).toBe(false);
        expect((await store.latestAnalysis("user-a", runId))?.version).toBe(1);
        expect((await store.latestVideoPlan("user-a", runId))?.version).toBe(1);
    });

    it("resume enqueues a wake for paused and already-active runs", async () => {
        const { sent, service } = harness();
        const { runId } = await service.start(ctx, startInput);
        await service.pause(ctx, { runId });
        const resumed = await service.resume(ctx, { runId });
        expect(resumed.status).toBe("active");
        expect(resumed.enqueue.enqueued).toBe(true);
        expect(sent[sent.length - 1].data.reason).toBe("resume");
        // Active resume is the manual wake/retry path.
        const again = await service.resume(ctx, { runId });
        expect(again.enqueue.enqueued).toBe(true);
        expect(sent.filter((e) => e.data.reason === "resume")).toHaveLength(2);
    });

    it("pause/cancel stop the worker: no progress, no next enqueue", async () => {
        const { sent, service, handler } = harness();
        const { runId } = await service.start(ctx, startInput);
        await service.pause(ctx, { runId });
        const paused = await handler({ data: sent[0].data });
        expect(paused.action).toBe("paused");
        expect(paused.enqueuedNext).toBe(false);
        expect((await service.getStatus(ctx, { runId })).phase).toBe("intake");

        await service.resume(ctx, { runId });
        await service.cancel(ctx, { runId });
        const cancelled = await handler({
            data: { userId: "user-a", runId, reason: "resume" },
        });
        expect(cancelled.action).toBe("cancelled");
        expect(cancelled.enqueuedNext).toBe(false);
        expect((await service.getStatus(ctx, { runId })).phase).toBe("intake");
    });

    it("duplicate deliveries are idempotent (no duplicate artifact versions)", async () => {
        const { store, sent, service, handler } = harness();
        const { runId } = await service.start(ctx, startInput);
        await handler({ data: sent[0].data });
        await handler({ data: sent[0].data }); // duplicate of step 1
        await service.addVideoEvidence(ctx, {
            runId, reference: "https://example.com/v", notes: "notes",
        });
        const wake: ResearchStepEventData = {
            userId: "user-a", runId, reason: "resume",
        };
        await handler({ data: wake });
        await handler({ data: wake }); // duplicate: advances, no dupes
        await handler({ data: wake });
        expect((await store.latestAnalysis("user-a", runId))?.version).toBe(1);
        expect((await store.latestVideoPlan("user-a", runId))?.version).toBe(1);
    });
});

describe("enqueue failure is visible on run state", () => {
    it("sender throw records ENQUEUE_FAILED blocker and returns failure", async () => {
        const { service } = harness({
            sendImpl: async () => { throw new Error("inngest down"); },
        });
        const started = await service.start(ctx, startInput);
        expect(started.enqueue.enqueued).toBe(false);
        expect(started.enqueue.error).toContain("inngest down");
        const status = await service.getStatus(ctx, { runId: started.runId });
        expect(status.blockers.join(" ")).toContain("ENQUEUE_FAILED:");
        expect(status.blockers.join(" ")).toContain("inngest down");
    });

    it("production without INNGEST_EVENT_KEY fails visibly, never sends", async () => {
        const send = vi.fn(async () => undefined);
        const { service } = harness({
            env: { NODE_ENV: "production" }, sendImpl: send,
        });
        const started = await service.start(ctx, startInput);
        expect(send).not.toHaveBeenCalled();
        expect(started.enqueue.enqueued).toBe(false);
        expect(started.enqueue.error).toContain("INNGEST_EVENT_KEY");
        const status = await service.getStatus(ctx, { runId: started.runId });
        expect(status.blockers.join(" ")).toContain("ENQUEUE_FAILED:");
    });

    it("successful wake clears stale ENQUEUE_FAILED blocker", async () => {
        let fail = true;
        const { service } = harness({
            sendImpl: async () => {
                if (fail) throw new Error("down");
            },
        });
        const { runId } = await service.start(ctx, startInput);
        fail = false;
        const resumed = await service.resume(ctx, { runId });
        expect(resumed.enqueue.enqueued).toBe(true);
        const status = await service.getStatus(ctx, { runId });
        expect(status.blockers.join(" ")).not.toContain("ENQUEUE_FAILED:");
    });
});

describe("retries and dead-letter", () => {
    it("failed attempts record retryCount/STEP_FAILED; final attempt dead-letters", async () => {
        const { store, enqueue, service } = harness();
        const { runId } = await service.start(ctx, startInput);
        const failing = {
            ...service,
            getStatus: async () => { throw new Error("db exploded"); },
        };
        const handler = createResearchStepHandler({
            service: failing as typeof service, store, enqueueNext: enqueue,
        });
        const data = { userId: "user-a", runId, reason: "start" as const };
        await expect(handler({ data, attempt: 0 })).rejects.toThrow("db exploded");
        let run = await store.getRun("user-a", runId);
        expect(run?.retryCount).toBe(1);
        expect(run?.blockers.join(" ")).toContain("STEP_FAILED:");

        await expect(handler({ data, attempt: 3 })).rejects.toThrow("db exploded");
        run = await store.getRun("user-a", runId);
        expect(run?.blockers.join(" ")).toContain("DEAD_LETTER:");
        expect(run?.blockers.join(" ")).not.toContain("STEP_FAILED:");

        // onFailure marking is idempotent (single dead-letter blocker).
        await markResearchRunDeadLetter(store, "user-a", runId, new Error("x"));
        run = await store.getRun("user-a", runId);
        expect(run?.blockers.filter((b) => b.startsWith("DEAD_LETTER:")))
            .toHaveLength(1);
    });
});

describe("stale-run recovery", () => {
    it("re-enqueues stranded active runs; skips fresh, blocked, dead-letter", async () => {
        const { store, sent, enqueue, service } = harness();
        const stale = await service.start(ctx, startInput);
        const fresh = await service.start(ctx, startInput);
        const dead = await service.start(ctx, startInput);
        const old = new Date(Date.now() - 60 * 60_000).toISOString();
        await store.updateRun("user-a", stale.runId, { updatedAt: old });
        await store.updateRun("user-a", dead.runId, {
            updatedAt: old,
            blockers: ["DEAD_LETTER: failed; resume to retry."],
        });
        sent.length = 0;

        const result = await reenqueueStaleResearchRuns({ store, enqueue });
        expect(result.reenqueued).toEqual([stale.runId]);
        expect(result.skippedDeadLetter).toEqual([dead.runId]);
        expect(result.examined).toBe(2); // fresh run not examined
        expect(sent).toHaveLength(1);
        expect(sent[0].data).toMatchObject({
            runId: stale.runId, reason: "stale_recovery",
        });
        expect(fresh.runId).not.toBe(stale.runId);
    });
});

describe("retention cron handler (cascade-safe)", () => {
    it("scrubs dependents, deletes derived analysis/plan, flags regeneration", async () => {
        const { store, enqueue, service } = harness();
        const { runId } = await service.start(ctx, startInput);
        const base = {
            runId, userId: "user-a", pageType: "channel" as const,
            reference: null, provenance: {}, observedAt: null,
            confidence: "high" as const, isPrivate: true, rawRef: null,
            sanitizedFields: { views: 123 }, createdAt: "2026-11-01T00:00:00.000Z",
        };
        await store.insertEvidence({
            ...base, id: "ev-expired", sourceType: "youtube_owner",
            fetchedAt: "2026-11-01T00:00:00.000Z",
            expiresAt: "2026-12-01T00:00:00.000Z",
        });
        await store.insertEvidence({
            ...base, id: "ev-fresh", sourceType: "youtube_owner",
            fetchedAt: "2026-12-20T00:00:00.000Z",
            expiresAt: "2027-01-19T00:00:00.000Z",
        });
        await store.insertEvidence({
            ...base, id: "ev-import", sourceType: "vidiq_manual_import",
            fetchedAt: "2026-11-01T00:00:00.000Z", expiresAt: null,
        });
        await store.insertVideoSample({
            id: "sample-1", runId, userId: "user-a", competitorId: null,
            evidenceId: "ev-expired", reference: "https://example.com/v",
            title: "t", format: "long_form", reviewLevel: "metadata_only",
            fields: { views: 999 }, notes: "api-derived", thumbnailRef: "x",
            createdAt: base.createdAt,
        } as unknown as VideoSampleRecord);
        await store.insertCompetitor({
            id: "comp-1", runId, userId: "user-a", reference: "@rival",
            sourceType: "youtube_owner", notes: null,
            evidenceId: "ev-expired", fields: { subs: 42 },
            createdAt: base.createdAt,
        });
        await store.replaceNicheCandidates("user-a", runId, [{
            id: "niche-1", runId, userId: "user-a", parentId: null,
            level: "broad", title: "History", rationale: "r",
            label: "observation", evidenceIds: ["ev-expired", "ev-fresh"],
            score: null, createdAt: base.createdAt,
        }]);
        await store.insertAnalysis({
            id: "analysis-1", runId, userId: "user-a", version: 1,
            evidenceStrength: "low", result: { views: 999 },
            createdAt: base.createdAt,
        });
        await store.insertVideoPlan({
            id: "plan-1", runId, userId: "user-a", version: 1,
            plan: { concepts: ["derived"] }, createdAt: base.createdAt,
        });
        const before = await store.getRun("user-a", runId);

        const handler = createResearchRetentionHandler({
            store, enqueue,
            now: () => new Date("2026-12-23T03:00:00.000Z"),
        });
        const { retention } = await handler();
        expect(retention).toMatchObject({
            evidenceDeleted: 1, samplesScrubbed: 1, competitorsScrubbed: 1,
            nicheCandidatesScrubbed: 1, analysesDeleted: 1, plansDeleted: 1,
            runsFlaggedForReportRegeneration: [runId],
        });

        const evidence = await store.listEvidence("user-a", runId);
        expect(evidence.map((e) => e.id).sort()).toEqual(["ev-fresh", "ev-import"]);
        const [sample] = await store.listVideoSamples("user-a", runId);
        expect(sample.evidenceId).toBeNull();
        expect(sample.fields).toMatchObject({ retentionScrubbed: true });
        expect(sample.fields).not.toHaveProperty("views");
        expect(sample.notes).toBeNull();
        const [competitor] = await store.listCompetitors("user-a", runId);
        expect(competitor.fields).toMatchObject({ retentionScrubbed: true });
        const [niche] = await store.listNicheCandidates("user-a", runId);
        expect(niche.evidenceIds).toEqual(["ev-fresh"]);
        expect(await store.latestAnalysis("user-a", runId)).toBeNull();
        expect(await store.latestVideoPlan("user-a", runId)).toBeNull();
        const run = await store.getRun("user-a", runId);
        expect(run?.blockers.join(" ")).toContain("REPORT_REGENERATION_REQUIRED:");
        expect(run?.reportVersion).toBe((before?.reportVersion ?? 0) + 1);

        // Second sweep is a no-op.
        const again = await runResearchRetentionSweep(
            store, new Date("2026-12-24T03:00:00.000Z"),
        );
        expect(again.evidenceDeleted).toBe(0);
    });

    it("refuses non-cascade stores instead of unsafe deletion", async () => {
        await expect(runResearchRetentionSweep(
            {} as never, new Date(),
        )).rejects.toThrow(/deleteExpiredEvidenceCascade/);
    });
});

describe("production rate-limit fail-closed", () => {
    it("posture matrix: prod requires Upstash, dev may use memory", () => {
        expect(researchRateLimitPosture({ NODE_ENV: "production" }).mode)
            .toBe("unavailable-prod");
        expect(researchRateLimitPosture({
            NODE_ENV: "production",
            UPSTASH_REDIS_REST_URL: "https://example.upstash.io",
            UPSTASH_REDIS_REST_TOKEN: "token",
        }).mode).toBe("upstash");
        expect(researchRateLimitPosture({ NODE_ENV: "development" }).mode)
            .toBe("memory-dev");
        expect(researchRateLimitPosture({ NODE_ENV: "test" }).mode)
            .toBe("memory-dev");
    });

    it("prod without Upstash: limiter unavailable, memory never consulted", async () => {
        const memory = vi.fn(async () => true);
        const limiter = createResearchMcpRateLimiter({
            env: { NODE_ENV: "production" },
            sharedLimiter: async () => true,
            memoryLimiter: memory,
        });
        expect(await limiter("user-a")).toBe("unavailable");
        expect(memory).not.toHaveBeenCalled();
    });

    it("dev fallback uses memory limiter; prod+Upstash uses shared", async () => {
        const dev = createResearchMcpRateLimiter({
            env: { NODE_ENV: "development" },
            sharedLimiter: async () => false,
            memoryLimiter: createMemoryRateLimiter(2, 60_000),
        });
        expect(await dev("u")).toBe(true);
        expect(await dev("u")).toBe(true);
        expect(await dev("u")).toBe(false);

        const prod = createResearchMcpRateLimiter({
            env: {
                NODE_ENV: "production",
                UPSTASH_REDIS_REST_URL: "https://example.upstash.io",
                UPSTASH_REDIS_REST_TOKEN: "token",
            },
            sharedLimiter: async () => "unavailable" as const,
            memoryLimiter: async () => true,
        });
        expect(await prod("u")).toBe("unavailable");
    });

    it("MCP route handler returns 503 fail-closed when limiter unavailable", async () => {
        const { service } = harness();
        const handler = createResearchMcpHandler({
            service,
            verifyToken: async () => ({
                userId: "user-a", scopes: ["research:read"], tokenId: "t1",
            }),
            getSessionUser: async () => null,
            rateLimit: createResearchMcpRateLimiter({
                env: { NODE_ENV: "production" },
                sharedLimiter: async () => true,
                memoryLimiter: async () => true,
            }),
        });
        const res = await handler(new Request("http://localhost/api/mcp/research", {
            method: "POST",
            headers: {
                "content-type": "application/json",
                accept: "application/json, text/event-stream",
                authorization: "Bearer gtr_test",
            },
            body: JSON.stringify({
                jsonrpc: "2.0", id: 1, method: "tools/list", params: {},
            }),
        }));
        expect(res.status).toBe(503);
        const body = await res.json() as { error: { message: string } };
        expect(body.error.message).toContain("fail-closed");
    });

    it("MCP handler default limiter fails closed in production, works in test", async () => {
        const { service } = harness();
        const make = () => createResearchMcpHandler({
            service,
            verifyToken: async () => ({
                userId: "user-a", scopes: ["research:read"], tokenId: "t1",
            }),
            getSessionUser: async () => null,
        });
        const req = () => new Request("http://localhost/api/mcp/research", {
            method: "POST",
            headers: {
                "content-type": "application/json",
                accept: "application/json, text/event-stream",
                authorization: "Bearer gtr_test",
            },
            body: JSON.stringify({
                jsonrpc: "2.0", id: 1, method: "ping", params: {},
            }),
        });
        vi.stubEnv("NODE_ENV", "production");
        try {
            expect((await make()(req())).status).toBe(503);
        } finally {
            vi.unstubAllEnvs();
        }
        expect((await make()(req())).status).not.toBe(503);
    });
});
