import { inngest } from "./client";
import { createResearchEnqueue } from "@/lib/research/enqueue";
import {
    RESEARCH_RETENTION_CRON, RESEARCH_STEP_EVENT, RESEARCH_STEP_RETRIES,
    createResearchRetentionHandler, createResearchStepHandler,
    markResearchRunDeadLetter, type ResearchStepEventData,
} from "@/lib/research/jobs";
import { createResearchService } from "@/lib/research/service";
import { createDrizzleResearchStore } from "@/lib/research/store-drizzle";

// Research background jobs, registered in src/app/api/inngest/route.ts
// alongside trackBreakoutCandidate. Requires INNGEST_EVENT_KEY (sending,
// from research_start/research_resume) and INNGEST_SIGNING_KEY (delivery
// verification) in production; without the event key the enqueue hook
// records a visible ENQUEUE_FAILED blocker on the run instead of
// silently dropping the wake (see src/lib/research/enqueue.ts).
//
// Store/service are built lazily per invocation: the drizzle store
// resolves its DB handle on first use, and per-invocation construction
// keeps module import side-effect free for tests/tooling.
function researchDeps() {
    const store = createDrizzleResearchStore();
    const enqueue = createResearchEnqueue({
        store,
        send: (event) => inngest.send(event),
    });
    const service = createResearchService(store, { enqueueStep: enqueue });
    return { store, enqueue, service };
}

/**
 * One research step per delivery; the handler enqueues the next step
 * until the run blocks on user evidence, pauses/cancels, or completes
 * the report stage. Per-run concurrency serializes duplicate deliveries;
 * step.run is keyed by the logical step key so a retried delivery never
 * re-executes a completed step. After retries are exhausted onFailure
 * marks the run dead-letter (visible blocker; research_resume retries).
 */
export const researchRunStep = inngest.createFunction(
    {
        id: "research-run-step",
        retries: RESEARCH_STEP_RETRIES,
        concurrency: { key: "event.data.runId", limit: 1 },
        triggers: [{ event: RESEARCH_STEP_EVENT }],
        onFailure: async ({ event, error }) => {
            const data = event.data.event.data as ResearchStepEventData;
            if (data?.userId && data?.runId) {
                const { store } = researchDeps();
                await markResearchRunDeadLetter(
                    store, data.userId, data.runId, error,
                );
            }
        },
    },
    async ({ event, step, attempt }) => {
        const data = event.data as ResearchStepEventData;
        const { store, enqueue, service } = researchDeps();
        const handler = createResearchStepHandler({
            service, store, enqueueNext: enqueue,
        });
        return step.run(
            `process-${data.stepKey ?? `${data.runId}:${event.id}`}`,
            () => handler({ data, attempt }),
        );
    },
);

/**
 * Daily retention sweep (cascade-safe deletion of expired evidence +
 * derived data, report-regeneration flags) followed by stale-run
 * re-enqueue for restart recovery. See jobs.ts.
 */
export const researchRetentionSweep = inngest.createFunction(
    {
        id: "research-retention-sweep",
        retries: RESEARCH_STEP_RETRIES,
        triggers: [{ cron: RESEARCH_RETENTION_CRON }],
    },
    async ({ step }) => {
        const { store, enqueue } = researchDeps();
        const handler = createResearchRetentionHandler({ store, enqueue });
        return step.run("retention-sweep", () => handler());
    },
);
