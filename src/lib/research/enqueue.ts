// Enqueue hook for research background steps (Inngest `research/run.step`).
//
// research_start / research_resume (service.ts) call this hook through
// ResearchServiceOptions.enqueueStep; the MCP route wires it to the real
// Inngest client, tests wire a mocked sender. The worker
// (src/inngest/research-functions.ts) reuses it to enqueue the next step.
//
// Failure posture — never silent: if the event cannot be sent (sender
// throws, or production is missing INNGEST_EVENT_KEY) the failure is
// recorded on the run itself as an `ENQUEUE_FAILED: …` blocker, visible
// via research_get_status, and returned to the caller as
// `{ enqueued: false, error }`. The run row still exists; a later
// research_resume (wake) or the stale-run recovery sweep retries the
// enqueue, and a successful enqueue clears the stale failure blockers.
//
// Production requires INNGEST_EVENT_KEY (sending) and INNGEST_SIGNING_KEY
// (the /api/inngest endpoint verifies deliveries with it). Without the
// event key the SDK would fail obscurely at send time, so we fail visibly
// on the run instead and do not attempt the send. In dev/test the Inngest
// dev server needs no key, so sends are attempted as-is.

import {
    ENQUEUE_FAILED_BLOCKER_PREFIX, RESEARCH_STEP_EVENT,
    isJobFailureBlocker, withoutJobFailureBlockers,
    type ResearchEnqueueFn, type ResearchEnqueueReason,
    type ResearchEnqueueResult,
} from "./jobs";

export {
    ENQUEUE_FAILED_BLOCKER_PREFIX, STEP_FAILED_BLOCKER_PREFIX,
    DEAD_LETTER_BLOCKER_PREFIX, JOB_FAILURE_BLOCKER_PREFIXES,
    isJobFailureBlocker, withoutJobFailureBlockers,
} from "./jobs";
import type { ResearchRunRecord, ResearchStore } from "./types";

/** Minimal sender shape — satisfied by the Inngest client's `send`. */
export type ResearchEventSender = (event: {
    name: typeof RESEARCH_STEP_EVENT;
    data: {
        userId: string;
        runId: string;
        reason: ResearchEnqueueReason;
        stepKey: string;
    };
}) => Promise<unknown>;

export interface ResearchEnqueueDeps {
    send: ResearchEventSender;
    /**
     * Store used to read the run (for the step key) and to record/clear
     * failure blockers. Optional only for fire-and-forget callers; the
     * production wiring always passes it so failures land on run state.
     */
    store?: ResearchStore;
    /** Injectable for tests; defaults to process.env. */
    env?: Record<string, string | undefined>;
    now?: () => Date;
}

/**
 * Deterministic key for one logical step of a run: same run + phase +
 * last-update instant = same step. Duplicate enqueues without an
 * intervening state change share a key (the Inngest function uses it as
 * its step.run id, so retries of one delivery never re-execute a
 * completed step); any state change (evidence import, resume, phase
 * advance) mints a fresh key, so a wake after a blocker is never
 * suppressed. The key is deliberately NOT used as the Inngest event id:
 * event-id deduplication would drop legitimate re-wakes.
 */
export function researchStepKey(
    run: Pick<ResearchRunRecord, "id" | "phase" | "updatedAt">,
): string {
    return `${run.id}:${run.phase}:${run.updatedAt}`;
}

async function recordEnqueueFailure(
    deps: ResearchEnqueueDeps, run: ResearchRunRecord | null,
    userId: string, runId: string, message: string,
): Promise<void> {
    if (!deps.store) return;
    const current = run ?? await deps.store.getRun(userId, runId);
    if (!current) return;
    const blockers = [
        ...withoutJobFailureBlockers(current.blockers),
        `${ENQUEUE_FAILED_BLOCKER_PREFIX} background worker was not woken (${message}). ` +
        "Call research_resume to retry once Inngest is configured.",
    ];
    await deps.store.updateRun(userId, runId, {
        blockers, updatedAt: (deps.now?.() ?? new Date()).toISOString(),
    }).catch(() => undefined); // best-effort; result still reports failure
}

export function createResearchEnqueue(
    deps: ResearchEnqueueDeps,
): ResearchEnqueueFn {
    const env = deps.env ?? process.env;
    return async ({ userId, runId, reason }): Promise<ResearchEnqueueResult> => {
        const run = deps.store
            ? await deps.store.getRun(userId, runId).catch(() => null)
            : null;
        const stepKey = run
            ? researchStepKey(run)
            : `${runId}:unknown:${(deps.now?.() ?? new Date()).toISOString()}`;

        if (env.NODE_ENV === "production" && !env.INNGEST_EVENT_KEY) {
            const error =
                "INNGEST_EVENT_KEY is not configured in production; " +
                "research background steps cannot be enqueued.";
            await recordEnqueueFailure(deps, run, userId, runId, error);
            return { enqueued: false, error, stepKey };
        }

        try {
            await deps.send({
                name: RESEARCH_STEP_EVENT,
                data: { userId, runId, reason, stepKey },
            });
        } catch (err) {
            const error = err instanceof Error ? err.message : String(err);
            await recordEnqueueFailure(deps, run, userId, runId, error);
            return { enqueued: false, error, stepKey };
        }

        // Successful wake: clear stale job-failure blockers so status no
        // longer reports a failure that has been retried.
        if (deps.store && run && run.blockers.some(isJobFailureBlocker)) {
            await deps.store.updateRun(userId, runId, {
                blockers: withoutJobFailureBlockers(run.blockers),
                updatedAt: (deps.now?.() ?? new Date()).toISOString(),
            }).catch(() => undefined);
        }
        return { enqueued: true, stepKey };
    };
}
