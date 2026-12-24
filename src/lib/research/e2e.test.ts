// End-to-end research workflow test (in-memory store, no network/DB):
// start -> format clarification -> niche tree -> vidIQ CSV imports
// (channel + per-channel 10 latest rows) -> classify/sample -> analyze ->
// 10-video plan -> production proposal, plus pause/resume/cancel and
// worker-restart recovery via a fresh service+runner over the same store.
// A both-mode variant verifies separate Shorts/long-form cohorts.
// contentMode API: Specialist A's intake (start.contentMode/intake,
// setContentMode, clarification state) as landed on this branch.
import { describe, it, expect, beforeEach } from "vitest";
import { createResearchService, type ResearchService } from "./service";
import {
    createMemoryResearchStore, type MemoryResearchStore,
} from "./store-memory";
import { createResearchRunner } from "./jobs";
import {
    createMemoryUploadStorage, createResearchUploadHandler,
    validateUploadFileRef,
} from "./uploads";
import type { ResearchContext } from "./types";

const alice: ResearchContext = {
    userId: "user-a", scopes: ["research:read", "research:write"],
};

let store: MemoryResearchStore;
let service: ResearchService;

beforeEach(() => {
    store = createMemoryResearchStore();
    service = createResearchService(store);
});

const CHANNELS = [
    { name: "History Bites", handle: "@historybites", subs: 450_000 },
    { name: "Past in 60", handle: "@pastin60", subs: 82_000 },
    { name: "Empire Files", handle: "@empirefiles", subs: 1_900_000 },
];

function channelCsv(): string {
    const rows = CHANNELS.map((c) =>
        `${c.name},${c.handle},${c.subs},${c.subs * 2},${c.subs * 9}`);
    return "Channel Name,Handle,Subscribers,Views Last 30 Days,Views\n"
        + rows.join("\n");
}

/** One free-plan export: 10 latest rows for one channel (5 Shorts, 5 long). */
function videoCsv(channel: typeof CHANNELS[number]): string {
    const rows: string[] = [];
    for (let i = 1; i <= 10; i++) {
        const isShort = i <= 5;
        rows.push([
            `${channel.name} ${isShort ? "Short" : "Documentary"} ${i}`,
            channel.name, channel.handle,
            isShort ? 50_000 * i : 20_000 * i,
            (2 + i / 10).toFixed(1), // outlier
            isShort ? 900 * i : 300 * i, // vph
            isShort ? 45 : 600, // duration seconds -> format classification
            `https://example.invalid/${channel.handle.slice(1)}/${i}`,
        ].join(","));
    }
    return "Title,Channel Name,Handle,Views,Outlier Score,VPH,Duration,URL\n"
        + rows.join("\n");
}

async function importAllEvidence(runId: string) {
    const ch = await service.importVidiqEvidence(alice, {
        runId, kind: "csv", pageType: "channel", csvText: channelCsv(),
    });
    expect(ch.createdCompetitors).toBe(3);
    for (const channel of CHANNELS) {
        const res = await service.importVidiqEvidence(alice, {
            runId, kind: "csv", pageType: "video",
            csvText: videoCsv(channel),
        });
        expect(res.rowsImported).toBe(10);
        expect(res.createdSamples).toBe(10);
    }
}

describe("research E2E (both mode)", () => {
    it("clarify -> niche -> import -> classify/sample -> analyze -> 10 ideas -> production", async () => {
        // Start without a format: must ask, never silently default.
        const started = await service.start(alice, {
            goal: "history channel for curious beginners",
            language: "en", regions: ["IN", "US"],
            audience: "curious beginners",
        });
        expect(started.needsClarification).toBe(true);
        expect(started.clarificationQuestion).toBe(
            "Should this research focus on Shorts, long-form videos, or both?",
        );
        const runId = started.runId;

        // Mutations are blocked while clarification is pending.
        await expect(service.nicheTree(alice, { runId }))
            .rejects.toMatchObject({ code: "invalid_state" });

        const answered = await service.setContentMode(alice, {
            runId, contentMode: "both",
        });
        expect(answered.contentMode).toBe("both");
        expect(answered.needsClarification).toBe(false);

        const niche = await service.nicheTree(alice, { runId });
        expect(niche.candidates.length).toBeGreaterThan(0);
        expect(new Set(niche.candidates.map((c) => c.level)))
            .toEqual(new Set(["broad", "sub", "hyper"]));

        await importAllEvidence(runId);

        // Screenshot upload path: authenticated upload -> fileRef ->
        // ownership-validated import.
        const upload = createResearchUploadHandler({
            storage: createMemoryUploadStorage(),
            runBelongsToUser: async (userId, id) =>
                (await store.getRun(userId, id)) !== null,
            getSessionUser: async () => "user-a",
        });
        const form = new FormData();
        form.set("runId", runId);
        form.set("file", new File(
            [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
            "scorecard.png", { type: "image/png" },
        ));
        const uploadRes = await upload.POST(new Request(
            "http://localhost/api/research/uploads",
            { method: "POST", body: form },
        ));
        expect(uploadRes.status).toBe(201);
        const { fileRef } = await uploadRes.json() as { fileRef: string };
        expect(validateUploadFileRef(fileRef, "user-a", runId)).toBe(true);
        const shot = await service.importVidiqEvidence(alice, {
            runId, kind: "screenshot", pageType: "video", fileRef,
            fields: { title: "Scorecard example", outlierScore: 4.2 },
        });
        expect(shot.rowsImported).toBe(1);

        // Classify/sample: 3 channels x 10 rows, separate cohorts.
        const { samplePlan } = await service.samplePlan(alice, { runId });
        expect(samplePlan.contentMode).toBe("both");
        expect(samplePlan.current.channels).toBe(3);
        expect(samplePlan.current.candidateVideos).toBe(31); // +1 screenshot
        expect(samplePlan.current.byFormat.shorts).toBe(15);
        expect(samplePlan.current.byFormat.long_form).toBe(15);
        expect(samplePlan.current.byFormat.unknown).toBe(1); // screenshot
        expect(samplePlan.targetVsActual.rowsPerChannelTarget).toBe(10);
        expect(samplePlan.targetVsActual.byChannel
            .every((c) => c.actualRows === 10)).toBe(true);
        // Honest shortfalls vs the 20-30 channel / 200-300 candidate target.
        expect(samplePlan.shortfalls.channelsNeeded).toBeGreaterThan(0);
        expect(samplePlan.missingEvidence.join(" "))
            .toContain("not counted as watched");

        const { analysis } = await service.analyzeSample(alice, { runId });
        expect(analysis.evidenceStrength).toBeDefined();

        const { plan } = await service.build10VideoPlan(alice, { runId });
        const concepts = (plan as { concepts: {
            contentFormat: string; formatLabel: string; titleDirection: string;
        }[] }).concepts;
        expect(concepts).toHaveLength(10);
        expect(concepts.every((c) =>
            ["shorts", "long_form"].includes(c.contentFormat)
            && ["Shorts", "Long-form"].includes(c.formatLabel))).toBe(true);
        // Both mode: evidence exists for both cohorts, so both appear.
        expect(new Set(concepts.map((c) => c.contentFormat)).size).toBe(2);

        const { report } = await service.getReport(alice, { runId });
        expect(JSON.stringify(report)).toContain("both");

        const proposal = await service.prepareProduction(alice, {
            runId, style: "stickman documentary",
        });
        expect(proposal.manifest).toBeDefined();
        const status = await service.getStatus(alice, { runId });
        expect(status.status).toBe("completed");
        expect(status.phase).toBe("production");
    });

    it("pause blocks mutations, resume unblocks, cancel is terminal", async () => {
        const { runId } = await service.start(alice, {
            goal: "shorts about ancient inventions",
            language: "en", regions: ["US"], audience: "students",
            contentMode: "shorts",
        });
        await service.pause(alice, { runId });
        await expect(service.nicheTree(alice, { runId }))
            .rejects.toMatchObject({ code: "invalid_state" });
        // Runner reports paused instead of advancing.
        const runner = createResearchRunner(service);
        expect((await runner.processNextStep(alice, runId)).action)
            .toBe("paused");
        await service.resume(alice, { runId });
        await service.nicheTree(alice, { runId });

        const other = await service.start(alice, {
            intake: "/research longform roman engineering",
            language: "en", regions: [], audience: "history fans",
        });
        expect(other.contentMode).toBe("long_form");
        await service.cancel(alice, { runId: other.runId });
        await expect(service.resume(alice, { runId: other.runId }))
            .rejects.toMatchObject({ code: "invalid_state" });
        expect((await runner.processNextStep(alice, other.runId)).action)
            .toBe("cancelled");
    });

    it("worker restart recovers from persisted state (fresh service+runner)", async () => {
        const { runId } = await service.start(alice, {
            goal: "long-form videos about lost cities",
            language: "en", regions: ["US"], audience: "documentary fans",
            contentMode: "long_form",
        });
        await importAllEvidence(runId);

        // Simulate a worker restart: brand-new service/runner, same store.
        const restartedService = createResearchService(store);
        const runner = createResearchRunner(restartedService);
        const actions: string[] = [];
        for (let i = 0; i < 6; i++) {
            const step = await runner.processNextStep(alice, runId);
            actions.push(step.action);
            if (step.action === "report" || step.action === "blocked") break;
        }
        expect(actions).toContain("analysis");
        expect(actions).toContain("plan");
        const status = await restartedService.getStatus(alice, { runId });
        expect(status.counts.samples).toBe(30);
        expect(status.contentMode).toBe("long_form");
        // Long-form cohort excludes the 15 Shorts from analysis baselines.
        const { samplePlan } = await restartedService
            .samplePlan(alice, { runId });
        expect(samplePlan.current.cohortVideos).toBe(15);
        expect(samplePlan.current.excludedByModeVideos).toBe(15);
    });
});
