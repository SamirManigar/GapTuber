// In-memory ResearchStore fake for tests and local agent use. Mirrors the
// drizzle store's tenant-scoping semantics: every lookup filters by userId,
// so another user's rows are invisible (not merely forbidden).

import type {
    AnalysisRecord, ChannelOwnerInfo, CompetitorRecord, EvidenceRecord,
    NicheCandidateRecord, ProductionManifestRecord, ResearchRunRecord,
    ResearchStore, VideoPlanRecord, VideoSampleRecord,
} from "./types";

export interface MemoryResearchStore extends ResearchStore {
    /** Test helper: register a GapTuber channel owner for start()/fence. */
    seedChannel(
        channelId: string, userId: string, youtubeChannelId?: string | null,
    ): void;
}

export function createMemoryResearchStore(): MemoryResearchStore {
    const runs = new Map<string, ResearchRunRecord>();
    const niche: NicheCandidateRecord[] = [];
    const evidence: EvidenceRecord[] = [];
    const competitors: CompetitorRecord[] = [];
    const samples: VideoSampleRecord[] = [];
    const analyses: AnalysisRecord[] = [];
    const plans: VideoPlanRecord[] = [];
    const manifests: ProductionManifestRecord[] = [];
    const channels = new Map<string, ChannelOwnerInfo>();

    const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
    const owned = <T extends { userId: string; runId: string }>(
        rows: T[], userId: string, runId: string,
    ) => clone(rows.filter((r) => r.userId === userId && r.runId === runId));
    const latest = <T extends { userId: string; runId: string; createdAt: string }>(
        rows: T[], userId: string, runId: string,
    ): T | null => {
        const mine = rows.filter((r) => r.userId === userId && r.runId === runId);
        return mine.length ? clone(mine[mine.length - 1]) : null;
    };

    return {
        seedChannel(channelId, userId, youtubeChannelId = null) {
            channels.set(channelId, { userId, youtubeChannelId });
        },
        async createRun(run) {
            runs.set(run.id, clone(run));
            return clone(run);
        },
        async getRun(userId, runId) {
            const run = runs.get(runId);
            return run && run.userId === userId ? clone(run) : null;
        },
        async updateRun(userId, runId, patch) {
            const run = runs.get(runId);
            if (!run || run.userId !== userId) return null;
            const updated = { ...run, ...clone(patch) };
            runs.set(runId, updated);
            return clone(updated);
        },
        async replaceNicheCandidates(userId, runId, rows) {
            for (let i = niche.length - 1; i >= 0; i--) {
                if (niche[i].userId === userId && niche[i].runId === runId) {
                    niche.splice(i, 1);
                }
            }
            niche.push(...clone(rows));
            return clone(rows);
        },
        async listNicheCandidates(userId, runId) {
            return owned(niche, userId, runId);
        },
        async insertEvidence(row) {
            evidence.push(clone(row));
            return clone(row);
        },
        async listEvidence(userId, runId) {
            return owned(evidence, userId, runId);
        },
        async insertCompetitor(row) {
            competitors.push(clone(row));
            return clone(row);
        },
        async listCompetitors(userId, runId) {
            return owned(competitors, userId, runId);
        },
        async insertVideoSample(row) {
            samples.push(clone(row));
            return clone(row);
        },
        async listVideoSamples(userId, runId) {
            return owned(samples, userId, runId);
        },
        async insertAnalysis(row) {
            analyses.push(clone(row));
            return clone(row);
        },
        async latestAnalysis(userId, runId) {
            return latest(analyses, userId, runId);
        },
        async insertVideoPlan(row) {
            plans.push(clone(row));
            return clone(row);
        },
        async latestVideoPlan(userId, runId) {
            return latest(plans, userId, runId);
        },
        async insertProductionManifest(row) {
            manifests.push(clone(row));
            return clone(row);
        },
        async latestProductionManifest(userId, runId) {
            return latest(manifests, userId, runId);
        },
        async deleteExpiredEvidence(nowIso) {
            let deleted = 0;
            for (let i = evidence.length - 1; i >= 0; i--) {
                const exp = evidence[i].expiresAt;
                if (exp && exp <= nowIso) {
                    evidence.splice(i, 1);
                    deleted++;
                }
            }
            return deleted;
        },
        async getChannelOwner(channelId) {
            const owner = channels.get(channelId);
            return owner ? { ...owner } : null;
        },
    };
}
