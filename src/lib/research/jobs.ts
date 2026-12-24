// Async job runner + background-job handlers for research runs.
//
// The persisted run row (phase/status/progress/blockers/retry_count) IS the
// job state: a worker restart recovers by re-reading the run and calling
// processNextStep again. Each step is idempotent — advancing a phase that
// is already reached is a no-op, and workflow methods recompute from
// recorded evidence rather than accumulating side effects.
//
// Wiring (src/inngest/research-functions.ts, registered in
// src/app/api/inngest/route.ts alongside trackBreakoutCandidate):
//   - `research-run-step`  — event RESEARCH_STEP_EVENT, retries 3,
//     per-run concurrency 1 (serializes duplicate deliveries), onFailure
//     marks the run dead-letter. research_start / research_resume enqueue
//     it via src/lib/research/enqueue.ts; the handler enqueues the next
//     step until the run blocks on user evidence, pauses/cancels, or
//     reaches the report stage.
//   - `research-retention-sweep` — daily cron; cascade-safe retention
//     deletion + stale-run re-enqueue (restart recovery).
//
// MCP calls start/check/pause/resume/cancel runs and enqueue this event
// rather than running a 100-video analysis inside one HTTP request.

import type { ResearchRunRecord, ResearchStore } from "./types";
import type { ResearchService } from "./service";

export const RESEARCH_STEP_EVENT = "research/run.step" as const;
/** Daily retention + stale-recovery cron (03:00 UTC). */
export const RESEARCH_RETENTION_CRON = "0 3 * * *" as const;
/** Inngest retries for the step function (attempts = retries + 1). */
export const RESEARCH_STEP_RETRIES = 3;
export const RESEARCH_STEP_MAX_ATTEMPTS = RESEARCH_STEP_RETRIES + 1;
/** Active runs untouched this long are considered stranded by a restart. */
export const RESEARCH_STALE_AFTER_MS = 15 * 60_000;

/** Blocker prefixes owned by the job layer; cleared on success/wake. */
export const ENQUEUE_FAILED_BLOCKER_PREFIX = "ENQUEUE_FAILED:";
export const STEP_FAILED_BLOCKER_PREFIX = "STEP_FAILED:";
export const DEAD_LETTER_BLOCKER_PREFIX = "DEAD_LETTER:";
export const JOB_FAILURE_BLOCKER_PREFIXES = [
    ENQUEUE_FAILED_BLOCKER_PREFIX,
    STEP_FAILED_BLOCKER_PREFIX,
    DEAD_LETTER_BLOCKER_PREFIX,
] as const;

export function isJobFailureBlocker(blocker: string): boolean {
    return JOB_FAILURE_BLOCKER_PREFIXES.some((p) => blocker.startsWith(p));
}

export function withoutJobFailureBlockers(blockers: string[]): string[] {
    return blockers.filter((b) => !isJobFailureBlocker(b));
}

export type ResearchEnqueueReason =
    | "start" | "resume" | "next_step" | "stale_recovery";

export interface ResearchStepEventData {
    userId: string;
    runId: string;
    reason?: ResearchEnqueueReason;
    /** Idempotency key for the logical step; see enqueue.ts. */
    stepKey?: string;
}

export interface ResearchEnqueueResult {
    enqueued: boolean;
    /** Present when enqueued=false; also recorded on the run's blockers. */
    error?: string;
    stepKey?: string;
}

/** Enqueue one research step event. Implemented in enqueue.ts. */
export type ResearchEnqueueFn = (data: {
    userId: string;
    runId: string;
    reason: ResearchEnqueueReason;
}) => Promise<ResearchEnqueueResult>;

export interface RetentionSweepResult {
    evidenceDeleted: number;
    /** Dependent samples whose evidence-derived fields were scrubbed. */
    samplesScrubbed: number;
    competitorsScrubbed: number;
    nicheCandidatesScrubbed: number;
    /** Derived analysis/plan rows deleted for affected runs. */
    analysesDeleted: number;
    plansDeleted: number;
    /** Runs flagged REPORT_REGENERATION_REQUIRED (reportVersion bumped). */
    runsFlaggedForReportRegeneration: string[];
}

/**
 * Store surface the background jobs need beyond ResearchStore. Both real
 * stores implement it (store-drizzle.ts, store-memory.ts); it lives here
 * rather than in types.ts so the service contract stays untouched.
 */
export interface ResearchJobsStore extends ResearchStore {
    /**
     * Cascade-safe retention deletion: delete evidence past expiresAt,
     * scrub dependent samples/competitors/niche candidates that derived
     * fields from it, delete derived analysis/plan rows for affected
     * runs, and flag those runs for report regeneration. Expired API
     * data must not survive in reports or cached analysis.
     */
    deleteExpiredEvidenceCascade(
        nowIso: string,
    ): Promise<RetentionSweepResult>;
    /** Active runs not updated since beforeIso, oldest first. */
    listActiveRunsUpdatedBefore(
        beforeIso: string, limit: number,
    ): Promise<ResearchRunRecord[]>;
}

export const REPORT_REGENERATION_BLOCKER =
    "REPORT_REGENERATION_REQUIRED: expired evidence was deleted by the " +
    "retention sweep; derived analysis/plan were removed and the report " +
    "must be regenerated from remaining evidence.";

/** Replacement fields for rows scrubbed by the retention sweep. */
export function retentionScrubbedFields(
    nowIso: string,
): Record<string, unknown> {
    return { retentionScrubbed: true, scrubbedAt: nowIso };
}

export interface ResearchRunner {
    /**
     * Advance a run by one deterministic step based on persisted state.
     * Returns what happened; safe to call repeatedly and after restarts.
     * Steps that need user-supplied evidence report "blocked" with the
     * missing-evidence list instead of fabricating progress.
     */
    processNextStep(
        ctx: { userId: string; scopes: string[] }, runId: string,
    ): Promise<{
        runId: string;
        action: "niche_tree" | "sample_plan" | "analysis" | "plan"
            | "report" | "blocked" | "paused" | "cancelled" | "completed";
        phase: string;
        status: string;
        blockers: string[];
    }>;
}

export function createResearchRunner(
    service: ResearchService,
): ResearchRunner {
    return {
        async processNextStep(ctx, runId) {
            const status = await service.getStatus(ctx, { runId });
            const base = {
                runId, phase: status.phase, status: status.status,
                blockers: status.blockers,
            };
            if (status.status === "paused") return { ...base, action: "paused" };
            if (status.status === "cancelled") return { ...base, action: "cancelled" };
            if (status.status === "completed") return { ...base, action: "completed" };

            switch (status.phase) {
                case "intake": {
                    await service.nicheTree(ctx, { runId });
                    const s = await service.getStatus(ctx, { runId });
                    return { runId, action: "niche_tree", phase: s.phase, status: s.status, blockers: s.blockers };
                }
                case "niche": {
                    const { samplePlan } = await service.samplePlan(ctx, { runId });
                    const s = await service.getStatus(ctx, { runId });
                    return {
                        runId,
                        action: samplePlan.missingEvidence.length
                            ? "blocked" : "sample_plan",
                        phase: s.phase, status: s.status,
                        blockers: samplePlan.missingEvidence,
                    };
                }
                case "sample_plan":
                case "evidence": {
                    if (status.counts.samples === 0) {
                        return {
                            ...base, action: "blocked",
                            blockers: status.nextRequiredEvidence.length
                                ? status.nextRequiredEvidence
                                : ["Import competitor/video evidence to continue."],
                        };
                    }
                    await service.analyzeSample(ctx, { runId });
                    const s = await service.getStatus(ctx, { runId });
                    return { runId, action: "analysis", phase: s.phase, status: s.status, blockers: s.blockers };
                }
                case "analysis": {
                    await service.build10VideoPlan(ctx, { runId });
                    const s = await service.getStatus(ctx, { runId });
                    return { runId, action: "plan", phase: s.phase, status: s.status, blockers: s.blockers };
                }
                case "plan":
                case "report": {
                    // Report assembly is a pure read over persisted state;
                    // production needs a user-chosen style, so stop here.
                    await service.getReport(ctx, { runId });
                    return {
                        ...base, action: "report",
                        blockers: ["Choose a production style to prepare the production proposal."],
                    };
                }
                default:
                    return { ...base, action: "completed" };
            }
        },
    };
}

// ─── Step handler (one Inngest delivery) ────────────────────────────────────

const CONTINUING_ACTIONS = new Set([
    "niche_tree", "sample_plan", "analysis", "plan",
]);

export interface ResearchStepHandlerDeps {
    service: ResearchService;
    store: ResearchStore;
    enqueueNext: ResearchEnqueueFn;
    maxAttempts?: number;
    now?: () => Date;
}

export interface ResearchStepOutcome {
    runId: string;
    action: string;
    phase: string;
    status: string;
    blockers: string[];
    /** True when the next step event was enqueued. */
    enqueuedNext: boolean;
    stepKey?: string;
}

function errorMessage(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}

/**
 * Mark a run dead-letter after retries are exhausted. Idempotent: safe
 * from both the handler's final attempt and Inngest's onFailure. The run
 * stays `active` (no schema status change) with a visible DEAD_LETTER
 * blocker; research_resume is the manual retry path, and the stale-run
 * sweep deliberately skips dead-letter runs so a permanently failing run
 * is not re-enqueued forever.
 */
export async function markResearchRunDeadLetter(
    store: ResearchStore, userId: string, runId: string, error: unknown,
    now: () => Date = () => new Date(),
): Promise<void> {
    const run = await store.getRun(userId, runId).catch(() => null);
    if (!run || run.status === "cancelled" || run.status === "completed") {
        return;
    }
    await store.updateRun(userId, runId, {
        blockers: [
            ...withoutJobFailureBlockers(run.blockers),
            `${DEAD_LETTER_BLOCKER_PREFIX} background step failed after ` +
            `${RESEARCH_STEP_MAX_ATTEMPTS} attempts (${errorMessage(error)}). ` +
            "Call research_resume to retry.",
        ],
        retryCount: Math.max(run.retryCount, RESEARCH_STEP_MAX_ATTEMPTS),
        updatedAt: now().toISOString(),
    }).catch(() => undefined);
}

/**
 * One worker delivery. Pause/cancel are checked before processing (here
 * and in the runner) and again before enqueueing the next step, so a
 * pause landing mid-step stops the chain. Duplicate deliveries are
 * harmless: per-run Inngest concurrency serializes them, and each
 * processNextStep either advances the phase (next duplicate then works
 * on the following step or blocks) or reports blocked/paused — it never
 * re-creates the same artifact version.
 *
 * On failure the attempt is recorded on the run (retryCount + STEP_FAILED
 * blocker, DEAD_LETTER on the final attempt) and the error is rethrown
 * so Inngest retries with backoff; onFailure re-marks dead-letter
 * idempotently.
 */
export function createResearchStepHandler(deps: ResearchStepHandlerDeps) {
    const maxAttempts = deps.maxAttempts ?? RESEARCH_STEP_MAX_ATTEMPTS;
    const now = deps.now ?? (() => new Date());
    const runner = createResearchRunner(deps.service);

    return async function handleResearchStep(input: {
        data: ResearchStepEventData;
        /** Zero-indexed Inngest attempt; defaults to first attempt. */
        attempt?: number;
    }): Promise<ResearchStepOutcome> {
        const { userId, runId, stepKey } = input.data;
        const attempt = input.attempt ?? 0;
        const run = await deps.store.getRun(userId, runId);
        if (!run) {
            // Deleted/other-tenant run: nothing to retry or dead-letter.
            return {
                runId, action: "not_found", phase: "intake",
                status: "cancelled", blockers: [], enqueuedNext: false,
                stepKey,
            };
        }
        if (run.status !== "active") {
            return {
                runId, action: run.status, phase: run.phase,
                status: run.status, blockers: run.blockers,
                enqueuedNext: false, stepKey,
            };
        }
        if (run.clarificationNeeded) {
            // Waiting on the user's content-format answer: blocked, not
            // a failure — do not burn retries or dead-letter the run.
            // research_set_content_mode / research_resume wakes it.
            return {
                runId, action: "blocked", phase: run.phase,
                status: run.status, blockers: run.blockers,
                enqueuedNext: false, stepKey,
            };
        }

        const ctx = { userId, scopes: ["research:write"] };
        let result: Awaited<ReturnType<ResearchRunner["processNextStep"]>>;
        try {
            result = await runner.processNextStep(ctx, runId);
        } catch (err) {
            const fresh = await deps.store.getRun(userId, runId)
                .catch(() => null);
            if (fresh && fresh.status === "active") {
                if (attempt + 1 >= maxAttempts) {
                    await markResearchRunDeadLetter(
                        deps.store, userId, runId, err, now,
                    );
                } else {
                    await deps.store.updateRun(userId, runId, {
                        retryCount: attempt + 1,
                        blockers: [
                            ...withoutJobFailureBlockers(fresh.blockers),
                            `${STEP_FAILED_BLOCKER_PREFIX} attempt ` +
                            `${attempt + 1}/${maxAttempts} failed ` +
                            `(${errorMessage(err)}); retrying.`,
                        ],
                        updatedAt: now().toISOString(),
                    }).catch(() => undefined);
                }
            }
            throw err;
        }

        // Success: clear job-failure state (missing-evidence blockers set
        // by the workflow are preserved).
        const fresh = await deps.store.getRun(userId, runId)
            .catch(() => null);
        if (fresh && (fresh.retryCount !== 0
            || fresh.blockers.some(isJobFailureBlocker))) {
            await deps.store.updateRun(userId, runId, {
                retryCount: 0,
                blockers: withoutJobFailureBlockers(fresh.blockers),
                updatedAt: now().toISOString(),
            }).catch(() => undefined);
        }

        // Pause/cancel may have landed while the step ran — re-check the
        // persisted status before chaining the next step.
        const current = await deps.store.getRun(userId, runId)
            .catch(() => null);
        const shouldContinue = CONTINUING_ACTIONS.has(result.action)
            && result.status === "active"
            && current?.status === "active";
        if (!shouldContinue) {
            return { ...result, enqueuedNext: false, stepKey };
        }
        const enqueued = await deps.enqueueNext({
            userId, runId, reason: "next_step",
        });
        if (!enqueued.enqueued) {
            // Failure is already recorded on the run by the enqueue hook;
            // throw so Inngest retries this delivery (reprocessing is
            // idempotent) instead of silently stalling the chain.
            throw new Error(
                `Failed to enqueue next research step: ${enqueued.error}`,
            );
        }
        return { ...result, enqueuedNext: true, stepKey };
    };
}

// ─── Retention sweep + stale-run recovery (daily cron) ─────────────────────

/**
 * Cascade-safe retention sweep. Requires the jobs store surface; a plain
 * ResearchStore fails loudly here rather than falling back to the
 * non-cascade deleteExpiredEvidence helper, which would leave expired
 * API data behind in dependent samples/analysis/reports.
 */
export async function runResearchRetentionSweep(
    store: ResearchJobsStore, now: Date = new Date(),
): Promise<RetentionSweepResult> {
    if (typeof store.deleteExpiredEvidenceCascade !== "function") {
        throw new Error(
            "Retention sweep requires deleteExpiredEvidenceCascade; " +
            "refusing non-cascade deletion of expired evidence.",
        );
    }
    return store.deleteExpiredEvidenceCascade(now.toISOString());
}

export interface StaleRecoveryResult {
    examined: number;
    reenqueued: string[];
    /** Dead-letter runs need a manual research_resume, not auto-retry. */
    skippedDeadLetter: string[];
    /** Runs blocked on user evidence; waking them would just re-block. */
    skippedBlocked: string[];
    enqueueFailures: { runId: string; error: string }[];
}

/**
 * Restart recovery: re-enqueue active runs that have not been touched
 * for `staleAfterMs` and are not waiting on the user (clarification,
 * missing evidence, or production-style choice). Covers worker
 * deploys/restarts and lost events; dead-letter runs are skipped for
 * manual resume so a permanently failing run is not looped forever.
 */
export async function reenqueueStaleResearchRuns(deps: {
    store: ResearchJobsStore;
    enqueue: ResearchEnqueueFn;
    staleAfterMs?: number;
    limit?: number;
    now?: () => Date;
}): Promise<StaleRecoveryResult> {
    const now = deps.now?.() ?? new Date();
    const before = new Date(
        now.getTime() - (deps.staleAfterMs ?? RESEARCH_STALE_AFTER_MS),
    ).toISOString();
    const runs = await deps.store.listActiveRunsUpdatedBefore(
        before, deps.limit ?? 100,
    );
    const result: StaleRecoveryResult = {
        examined: runs.length, reenqueued: [], skippedDeadLetter: [],
        skippedBlocked: [], enqueueFailures: [],
    };
    for (const run of runs) {
        if (run.blockers.some(
            (b) => b.startsWith(DEAD_LETTER_BLOCKER_PREFIX),
        )) {
            result.skippedDeadLetter.push(run.id);
            continue;
        }
        // Waiting on the user, not stranded: content-format
        // clarification, report stage (production style choice), or
        // evidence stage with no samples yet. Informational blockers
        // (e.g. "no connected channel") do not strand a run.
        if (run.clarificationNeeded
            || run.phase === "plan" || run.phase === "report"
            || run.phase === "production") {
            result.skippedBlocked.push(run.id);
            continue;
        }
        if (run.phase === "sample_plan" || run.phase === "evidence") {
            const samples = await deps.store
                .listVideoSamples(run.userId, run.id).catch(() => []);
            if (samples.length === 0) {
                result.skippedBlocked.push(run.id);
                continue;
            }
        }
        const enqueued = await deps.enqueue({
            userId: run.userId, runId: run.id, reason: "stale_recovery",
        });
        if (enqueued.enqueued) result.reenqueued.push(run.id);
        else {
            result.enqueueFailures.push({
                runId: run.id, error: enqueued.error ?? "unknown",
            });
        }
    }
    return result;
}

/**
 * Daily cron handler: retention sweep first (expired data out), then
 * stale-run recovery. Directly invocable in tests; the Inngest function
 * wraps it in step.run.
 */
export function createResearchRetentionHandler(deps: {
    store: ResearchJobsStore;
    enqueue: ResearchEnqueueFn;
    now?: () => Date;
}) {
    return async function handleResearchRetentionCron(): Promise<{
        retention: RetentionSweepResult;
        staleRecovery: StaleRecoveryResult;
    }> {
        const retention = await runResearchRetentionSweep(
            deps.store, deps.now?.() ?? new Date(),
        );
        const staleRecovery = await reenqueueStaleResearchRuns({
            store: deps.store, enqueue: deps.enqueue, now: deps.now,
        });
        return { retention, staleRecovery };
    };
}
