// Drizzle-backed ResearchStore. Every query is tenant-scoped by userId in
// addition to runId. The DB handle is resolved lazily (dynamic import of
// "../../db") so importing the research index in tests/tools does not require
// DATABASE_URL; callers may also inject a db instance explicitly.

import { and, asc, desc, eq, inArray, isNotNull, lt, lte } from "drizzle-orm";
import {
    analysisResults, channels, competitorReferences, evidenceSources,
    nicheCandidates, productionManifests, researchRuns, videoPlans,
    videoSamples,
} from "../../db/schema";
import type { DB } from "../../db";
import type {
    AnalysisRecord, CompetitorRecord, EvidenceRecord, NicheCandidateRecord,
    ProductionManifestRecord, ResearchPhase, ResearchRunRecord,
    ContentMode, ResearchRunStatus, VideoFormatClass,
    VideoPlanRecord, VideoSampleRecord,
} from "./types";
import {
    REPORT_REGENERATION_BLOCKER, retentionScrubbedFields,
    type ResearchJobsStore,
} from "./jobs";

const iso = (d: Date | null | undefined): string | null =>
    d ? d.toISOString() : null;
const date = (s: string | null | undefined): Date | null =>
    s ? new Date(s) : null;

type RunRow = typeof researchRuns.$inferSelect;
const toRun = (r: RunRow): ResearchRunRecord => ({
    id: r.id, userId: r.userId, channelId: r.channelId,
    goal: r.goal, language: r.language, regions: r.regions ?? [],
    audience: r.audience, format: r.format,
    contentMode: (r.contentMode as ContentMode | null) ?? null,
    clarificationNeeded: r.clarificationNeeded ?? false,
    phase: r.phase as ResearchPhase, status: r.status as ResearchRunStatus,
    progress: r.progress, blockers: r.blockers ?? [],
    retryCount: r.retryCount, reportVersion: r.reportVersion,
    createdAt: r.createdAt.toISOString(), updatedAt: r.updatedAt.toISOString(),
});

export function createDrizzleResearchStore(injectedDb?: DB): ResearchJobsStore {
    let cached: DB | null = injectedDb ?? null;
    const getDb = async (): Promise<DB> => {
        if (!cached) cached = (await import("../../db")).db;
        return cached;
    };

    const store: ResearchJobsStore = {
        async createRun(run) {
            const db = await getDb();
            const [row] = await db.insert(researchRuns).values({
                id: run.id, userId: run.userId, channelId: run.channelId,
                goal: run.goal, language: run.language, regions: run.regions,
                audience: run.audience, format: run.format,
                contentMode: run.contentMode,
                clarificationNeeded: run.clarificationNeeded,
                phase: run.phase,
                status: run.status, progress: run.progress,
                blockers: run.blockers, retryCount: run.retryCount,
                reportVersion: run.reportVersion,
                createdAt: new Date(run.createdAt),
                updatedAt: new Date(run.updatedAt),
            }).returning();
            return toRun(row);
        },
        async getRun(userId, runId) {
            const db = await getDb();
            const rows = await db.select().from(researchRuns).where(and(
                eq(researchRuns.id, runId), eq(researchRuns.userId, userId),
            )).limit(1);
            return rows[0] ? toRun(rows[0]) : null;
        },
        async updateRun(userId, runId, patch) {
            const db = await getDb();
            const rows = await db.update(researchRuns).set({
                ...(patch.channelId !== undefined ? { channelId: patch.channelId } : {}),
                ...(patch.goal !== undefined ? { goal: patch.goal } : {}),
                ...(patch.language !== undefined ? { language: patch.language } : {}),
                ...(patch.regions !== undefined ? { regions: patch.regions } : {}),
                ...(patch.audience !== undefined ? { audience: patch.audience } : {}),
                ...(patch.format !== undefined ? { format: patch.format } : {}),
                ...(patch.contentMode !== undefined ? { contentMode: patch.contentMode } : {}),
                ...(patch.clarificationNeeded !== undefined ? { clarificationNeeded: patch.clarificationNeeded } : {}),
                ...(patch.phase !== undefined ? { phase: patch.phase } : {}),
                ...(patch.status !== undefined ? { status: patch.status } : {}),
                ...(patch.progress !== undefined ? { progress: patch.progress } : {}),
                ...(patch.blockers !== undefined ? { blockers: patch.blockers } : {}),
                ...(patch.retryCount !== undefined ? { retryCount: patch.retryCount } : {}),
                ...(patch.reportVersion !== undefined ? { reportVersion: patch.reportVersion } : {}),
                updatedAt: patch.updatedAt ? new Date(patch.updatedAt) : new Date(),
            }).where(and(
                eq(researchRuns.id, runId), eq(researchRuns.userId, userId),
            )).returning();
            return rows[0] ? toRun(rows[0]) : null;
        },
        async replaceNicheCandidates(userId, runId, rows) {
            const db = await getDb();
            return db.transaction(async (tx) => {
                await tx.delete(nicheCandidates).where(and(
                    eq(nicheCandidates.userId, userId),
                    eq(nicheCandidates.runId, runId),
                ));
                if (rows.length === 0) return [];
                const inserted = await tx.insert(nicheCandidates).values(
                    rows.map((r) => ({
                        id: r.id, runId: r.runId, userId: r.userId,
                        parentId: r.parentId, level: r.level, title: r.title,
                        rationale: r.rationale, label: r.label,
                        evidenceIds: r.evidenceIds, score: r.score,
                        createdAt: new Date(r.createdAt),
                    })),
                ).returning();
                return inserted.map((r): NicheCandidateRecord => ({
                    id: r.id, runId: r.runId, userId: r.userId,
                    parentId: r.parentId,
                    level: r.level as NicheCandidateRecord["level"],
                    title: r.title, rationale: r.rationale,
                    label: r.label as NicheCandidateRecord["label"],
                    evidenceIds: r.evidenceIds ?? [], score: r.score,
                    createdAt: r.createdAt.toISOString(),
                }));
            });
        },
        async listNicheCandidates(userId, runId) {
            const db = await getDb();
            const rows = await db.select().from(nicheCandidates).where(and(
                eq(nicheCandidates.userId, userId),
                eq(nicheCandidates.runId, runId),
            )).orderBy(asc(nicheCandidates.createdAt));
            return rows.map((r): NicheCandidateRecord => ({
                id: r.id, runId: r.runId, userId: r.userId,
                parentId: r.parentId,
                level: r.level as NicheCandidateRecord["level"],
                title: r.title, rationale: r.rationale,
                label: r.label as NicheCandidateRecord["label"],
                evidenceIds: r.evidenceIds ?? [], score: r.score,
                createdAt: r.createdAt.toISOString(),
            }));
        },
        async insertEvidence(row) {
            const db = await getDb();
            const [r] = await db.insert(evidenceSources).values({
                id: row.id, runId: row.runId, userId: row.userId,
                sourceType: row.sourceType, pageType: row.pageType,
                reference: row.reference, provenance: row.provenance,
                observedAt: date(row.observedAt), fetchedAt: date(row.fetchedAt),
                expiresAt: date(row.expiresAt), confidence: row.confidence,
                isPrivate: row.isPrivate, rawRef: row.rawRef,
                sanitizedFields: row.sanitizedFields,
                createdAt: new Date(row.createdAt),
            }).returning();
            return toEvidence(r);
        },
        async listEvidence(userId, runId) {
            const db = await getDb();
            const rows = await db.select().from(evidenceSources).where(and(
                eq(evidenceSources.userId, userId),
                eq(evidenceSources.runId, runId),
            )).orderBy(asc(evidenceSources.createdAt));
            return rows.map(toEvidence);
        },
        async insertCompetitor(row) {
            const db = await getDb();
            const [r] = await db.insert(competitorReferences).values({
                id: row.id, runId: row.runId, userId: row.userId,
                reference: row.reference, sourceType: row.sourceType,
                notes: row.notes, evidenceId: row.evidenceId,
                fields: row.fields, createdAt: new Date(row.createdAt),
            }).onConflictDoNothing({
                target: [competitorReferences.runId, competitorReferences.reference],
            }).returning();
            if (r) return toCompetitor(r);
            // Idempotent re-add: return the existing row for this tenant.
            const existing = await store.listCompetitors(row.userId, row.runId);
            const found = existing.find((c) => c.reference === row.reference);
            if (!found) throw new Error("competitor insert conflict without existing row");
            return found;
        },
        async listCompetitors(userId, runId) {
            const db = await getDb();
            const rows = await db.select().from(competitorReferences).where(and(
                eq(competitorReferences.userId, userId),
                eq(competitorReferences.runId, runId),
            )).orderBy(asc(competitorReferences.createdAt));
            return rows.map(toCompetitor);
        },
        async insertVideoSample(row) {
            const db = await getDb();
            const [r] = await db.insert(videoSamples).values({
                id: row.id, runId: row.runId, userId: row.userId,
                competitorId: row.competitorId, evidenceId: row.evidenceId,
                reference: row.reference, title: row.title, format: row.format,
                formatClass: row.formatClass,
                durationSeconds: row.durationSeconds,
                reviewLevel: row.reviewLevel, fields: row.fields,
                notes: row.notes, thumbnailRef: row.thumbnailRef,
                createdAt: new Date(row.createdAt),
            }).returning();
            return toSample(r);
        },
        async listVideoSamples(userId, runId) {
            const db = await getDb();
            const rows = await db.select().from(videoSamples).where(and(
                eq(videoSamples.userId, userId),
                eq(videoSamples.runId, runId),
            )).orderBy(asc(videoSamples.createdAt));
            return rows.map(toSample);
        },
        async insertAnalysis(row) {
            const db = await getDb();
            const [r] = await db.insert(analysisResults).values({
                id: row.id, runId: row.runId, userId: row.userId,
                version: row.version, evidenceStrength: row.evidenceStrength,
                result: row.result, createdAt: new Date(row.createdAt),
            }).returning();
            return toAnalysis(r);
        },
        async latestAnalysis(userId, runId) {
            const db = await getDb();
            const rows = await db.select().from(analysisResults).where(and(
                eq(analysisResults.userId, userId),
                eq(analysisResults.runId, runId),
            )).orderBy(desc(analysisResults.createdAt)).limit(1);
            return rows[0] ? toAnalysis(rows[0]) : null;
        },
        async insertVideoPlan(row) {
            const db = await getDb();
            const [r] = await db.insert(videoPlans).values({
                id: row.id, runId: row.runId, userId: row.userId,
                version: row.version, plan: row.plan,
                createdAt: new Date(row.createdAt),
            }).returning();
            return toPlan(r);
        },
        async latestVideoPlan(userId, runId) {
            const db = await getDb();
            const rows = await db.select().from(videoPlans).where(and(
                eq(videoPlans.userId, userId), eq(videoPlans.runId, runId),
            )).orderBy(desc(videoPlans.createdAt)).limit(1);
            return rows[0] ? toPlan(rows[0]) : null;
        },
        async insertProductionManifest(row) {
            const db = await getDb();
            const [r] = await db.insert(productionManifests).values({
                id: row.id, runId: row.runId, userId: row.userId,
                style: row.style, status: row.status, manifest: row.manifest,
                createdAt: new Date(row.createdAt),
            }).returning();
            return toManifest(r);
        },
        async latestProductionManifest(userId, runId) {
            const db = await getDb();
            const rows = await db.select().from(productionManifests).where(and(
                eq(productionManifests.userId, userId),
                eq(productionManifests.runId, runId),
            )).orderBy(desc(productionManifests.createdAt)).limit(1);
            return rows[0] ? toManifest(rows[0]) : null;
        },
        async deleteExpiredEvidence(nowIso) {
            const db = await getDb();
            const deleted = await db.delete(evidenceSources).where(and(
                isNotNull(evidenceSources.expiresAt),
                lte(evidenceSources.expiresAt, new Date(nowIso)),
            )).returning({ id: evidenceSources.id });
            return deleted.length;
        },
        async getChannelOwner(channelId) {
            const db = await getDb();
            const rows = await db.select({
                userId: channels.userId,
                youtubeChannelId: channels.youtubeChannelId,
            }).from(channels).where(eq(channels.id, channelId)).limit(1);
            return rows[0] ?? null;
        },
        // Cascade-safe retention (jobs.ts), one transaction: scrub
        // dependents, delete derived analysis/plan, delete the expired
        // evidence, flag affected runs for report regeneration. FK
        // onDelete:"set null" alone would leave expired API data in
        // sample/competitor fields and cached analysis/report rows.
        async deleteExpiredEvidenceCascade(nowIso) {
            const db = await getDb();
            const now = new Date(nowIso);
            return db.transaction(async (tx) => {
                const expired = await tx.select({
                    id: evidenceSources.id, runId: evidenceSources.runId,
                }).from(evidenceSources).where(and(
                    isNotNull(evidenceSources.expiresAt),
                    lte(evidenceSources.expiresAt, now),
                ));
                const result = {
                    evidenceDeleted: 0, samplesScrubbed: 0,
                    competitorsScrubbed: 0, nicheCandidatesScrubbed: 0,
                    analysesDeleted: 0, plansDeleted: 0,
                    runsFlaggedForReportRegeneration: [] as string[],
                };
                if (expired.length === 0) return result;
                const expiredIds = expired.map((e) => e.id);
                const affectedRunIds = [...new Set(expired.map((e) => e.runId))];
                const scrubbed = retentionScrubbedFields(nowIso);

                const samples = await tx.update(videoSamples).set({
                    evidenceId: null, fields: scrubbed,
                    notes: null, thumbnailRef: null,
                }).where(inArray(videoSamples.evidenceId, expiredIds))
                    .returning({ id: videoSamples.id });
                result.samplesScrubbed = samples.length;

                const competitors = await tx.update(competitorReferences)
                    .set({ evidenceId: null, fields: scrubbed })
                    .where(inArray(competitorReferences.evidenceId, expiredIds))
                    .returning({ id: competitorReferences.id });
                result.competitorsScrubbed = competitors.length;

                const candidates = await tx.select().from(nicheCandidates)
                    .where(inArray(nicheCandidates.runId, affectedRunIds));
                for (const candidate of candidates) {
                    const kept = (candidate.evidenceIds ?? []).filter(
                        (id) => !expiredIds.includes(id),
                    );
                    if (kept.length !== (candidate.evidenceIds ?? []).length) {
                        await tx.update(nicheCandidates)
                            .set({ evidenceIds: kept })
                            .where(eq(nicheCandidates.id, candidate.id));
                        result.nicheCandidatesScrubbed++;
                    }
                }

                const analyses = await tx.delete(analysisResults)
                    .where(inArray(analysisResults.runId, affectedRunIds))
                    .returning({ id: analysisResults.id });
                result.analysesDeleted = analyses.length;
                const plans = await tx.delete(videoPlans)
                    .where(inArray(videoPlans.runId, affectedRunIds))
                    .returning({ id: videoPlans.id });
                result.plansDeleted = plans.length;

                const deleted = await tx.delete(evidenceSources)
                    .where(inArray(evidenceSources.id, expiredIds))
                    .returning({ id: evidenceSources.id });
                result.evidenceDeleted = deleted.length;

                const runs = await tx.select().from(researchRuns)
                    .where(inArray(researchRuns.id, affectedRunIds));
                for (const run of runs) {
                    const blockers = run.blockers ?? [];
                    await tx.update(researchRuns).set({
                        blockers: blockers.includes(REPORT_REGENERATION_BLOCKER)
                            ? blockers
                            : [...blockers, REPORT_REGENERATION_BLOCKER],
                        reportVersion: run.reportVersion + 1,
                        updatedAt: now,
                    }).where(eq(researchRuns.id, run.id));
                    result.runsFlaggedForReportRegeneration.push(run.id);
                }
                return result;
            });
        },
        async listActiveRunsUpdatedBefore(beforeIso, limit) {
            const db = await getDb();
            const rows = await db.select().from(researchRuns).where(and(
                eq(researchRuns.status, "active"),
                lt(researchRuns.updatedAt, new Date(beforeIso)),
            )).orderBy(asc(researchRuns.updatedAt)).limit(limit);
            return rows.map(toRun);
        },
    };
    return store;
}

function toEvidence(r: typeof evidenceSources.$inferSelect): EvidenceRecord {
    return {
        id: r.id, runId: r.runId, userId: r.userId,
        sourceType: r.sourceType as EvidenceRecord["sourceType"],
        pageType: r.pageType as EvidenceRecord["pageType"],
        reference: r.reference, provenance: r.provenance ?? {},
        observedAt: iso(r.observedAt), fetchedAt: iso(r.fetchedAt),
        expiresAt: iso(r.expiresAt),
        confidence: r.confidence as EvidenceRecord["confidence"],
        isPrivate: r.isPrivate, rawRef: r.rawRef,
        sanitizedFields: r.sanitizedFields ?? {},
        createdAt: r.createdAt.toISOString(),
    };
}

function toCompetitor(
    r: typeof competitorReferences.$inferSelect,
): CompetitorRecord {
    return {
        id: r.id, runId: r.runId, userId: r.userId, reference: r.reference,
        sourceType: r.sourceType as CompetitorRecord["sourceType"],
        notes: r.notes, evidenceId: r.evidenceId, fields: r.fields ?? {},
        createdAt: r.createdAt.toISOString(),
    };
}

function toSample(r: typeof videoSamples.$inferSelect): VideoSampleRecord {
    return {
        id: r.id, runId: r.runId, userId: r.userId,
        competitorId: r.competitorId, evidenceId: r.evidenceId,
        reference: r.reference, title: r.title, format: r.format,
        formatClass: (r.formatClass as VideoFormatClass) ?? "unknown",
        durationSeconds: r.durationSeconds ?? null,
        reviewLevel: r.reviewLevel as VideoSampleRecord["reviewLevel"],
        fields: r.fields ?? {}, notes: r.notes, thumbnailRef: r.thumbnailRef,
        createdAt: r.createdAt.toISOString(),
    };
}

function toAnalysis(r: typeof analysisResults.$inferSelect): AnalysisRecord {
    return {
        id: r.id, runId: r.runId, userId: r.userId, version: r.version,
        evidenceStrength: r.evidenceStrength as AnalysisRecord["evidenceStrength"],
        result: r.result, createdAt: r.createdAt.toISOString(),
    };
}

function toPlan(r: typeof videoPlans.$inferSelect): VideoPlanRecord {
    return {
        id: r.id, runId: r.runId, userId: r.userId, version: r.version,
        plan: r.plan, createdAt: r.createdAt.toISOString(),
    };
}

function toManifest(
    r: typeof productionManifests.$inferSelect,
): ProductionManifestRecord {
    return {
        id: r.id, runId: r.runId, userId: r.userId, style: r.style,
        status: r.status, manifest: r.manifest,
        createdAt: r.createdAt.toISOString(),
    };
}
