// Async job runner for research runs.
//
// The persisted run row (phase/status/progress/blockers/retry_count) IS the
// job state: a worker restart recovers by re-reading the run and calling
// processNextStep again. Each step is idempotent — advancing a phase that
// is already reached is a no-op, and workflow methods recompute from
// recorded evidence rather than accumulating side effects.
//
// Inngest wiring: existing infra (src/inngest/client.ts, one function in
// src/inngest/functions.ts) does not trivially fit without touching files
// owned by other specialists, so this module exposes the runner interface
// plus the event name/payload contract. Wiring is then a thin function:
//
//   inngest.createFunction(
//     { id: "research-run-step", triggers: [{ event: RESEARCH_STEP_EVENT }] },
//     async ({ event, step }) => step.run("process", () =>
//       createResearchRunner(service).processNextStep(
//         { userId: event.data.userId, scopes: ["research:write"] },
//         event.data.runId,
//       )),
//   );
//
// MCP calls should start/check/pause/cancel runs and enqueue this event
// rather than running a 100-video analysis inside one HTTP request.

import type { ResearchContext } from "./types";
import type { ResearchService } from "./service";

export const RESEARCH_STEP_EVENT = "research/run.step" as const;

export interface ResearchStepEventData {
    userId: string;
    runId: string;
}

export interface ResearchRunner {
    /**
     * Advance a run by one deterministic step based on persisted state.
     * Returns what happened; safe to call repeatedly and after restarts.
     * Steps that need user-supplied evidence report "blocked" with the
     * missing-evidence list instead of fabricating progress.
     */
    processNextStep(
        ctx: ResearchContext, runId: string,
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
