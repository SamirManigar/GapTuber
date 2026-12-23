// Research service: the single business-logic surface behind the MCP tools
// and internal agents. All methods are tenant-scoped by ctx.userId, check
// tool scopes, and throw ResearchError with a stable code. Job state lives
// in the store (DB), so pause/resume and worker restarts recover from
// persisted phase/status — there is no in-memory session state.

import crypto from "crypto";
import {
    RESEARCH_SCOPES, ResearchError, advancePhase, phaseProgress,
    type CompetitorRecord, type EvidencePageType, type EvidenceRecord,
    type EvidenceSourceType, type ResearchContext, type ResearchPhase,
    type ResearchRunRecord, type ResearchStore, type VideoSampleRecord,
} from "./types";
import {
    normalizeVidiqPageType, parseVidiqCsv, sanitizeTranscript,
    validateExternalWebUrl, assertOwnChannel,
} from "./adapters";
import { sanitizeFields, sanitizeUntrustedText } from "./sanitize";
import {
    analyzeSampleData, assembleReport, build10VideoConcepts,
    buildNicheTree, buildProductionProposal, buildSamplePlan,
    type SampleAnalysis, type SamplePlan,
} from "./workflow";

export interface ResearchServiceOptions {
    now?: () => Date;
    newId?: () => string;
}

function hasScope(ctx: ResearchContext, needed: "read" | "write"): boolean {
    const scopes = ctx.scopes ?? [];
    if (scopes.includes("*") || scopes.includes("research")) return true;
    if (needed === "read") {
        return scopes.includes(RESEARCH_SCOPES.read)
            || scopes.includes(RESEARCH_SCOPES.write);
    }
    return scopes.includes(RESEARCH_SCOPES.write);
}

function requireScope(ctx: ResearchContext, needed: "read" | "write"): void {
    if (!ctx.userId) throw new ResearchError("forbidden", "Missing userId.");
    if (!hasScope(ctx, needed)) {
        throw new ResearchError(
            "forbidden",
            `Missing research:${needed} scope.`,
        );
    }
}

function requireText(value: unknown, field: string, max = 500): string {
    const text = sanitizeUntrustedText(value, max).text;
    if (!text) {
        throw new ResearchError("invalid_input", `${field} is required.`);
    }
    return text;
}

export function createResearchService(
    store: ResearchStore, opts: ResearchServiceOptions = {},
) {
    const now = opts.now ?? (() => new Date());
    const newId = opts.newId ?? (() => crypto.randomUUID());
    const nowIso = () => now().toISOString();

    async function loadRun(
        ctx: ResearchContext, runId: string,
    ): Promise<ResearchRunRecord> {
        const run = await store.getRun(ctx.userId, runId);
        if (!run) {
            // Same error for missing and other-tenant runs: no existence leak.
            throw new ResearchError("not_found", `Research run ${runId} not found.`);
        }
        return run;
    }

    function requireMutable(run: ResearchRunRecord): void {
        if (run.status === "cancelled" || run.status === "completed") {
            throw new ResearchError(
                "invalid_state", `Run is ${run.status}; no further mutations.`,
            );
        }
        if (run.status === "paused") {
            throw new ResearchError(
                "invalid_state", "Run is paused; resume it before mutating.",
            );
        }
    }

    /** Idempotent forward phase advance + progress/blocker persistence. */
    async function touchRun(
        run: ResearchRunRecord,
        patch: Partial<ResearchRunRecord> & { phaseAtLeast?: ResearchPhase } = {},
    ): Promise<ResearchRunRecord> {
        const { phaseAtLeast, ...rest } = patch;
        const phase = phaseAtLeast
            ? advancePhase(run.phase, phaseAtLeast)
            : (rest.phase ?? run.phase);
        const updated = await store.updateRun(run.userId, run.id, {
            ...rest, phase, progress: phaseProgress(phase),
            updatedAt: nowIso(),
        });
        return updated ?? { ...run, ...rest, phase };
    }

    async function gather(run: ResearchRunRecord) {
        const [evidence, competitors, samples] = await Promise.all([
            store.listEvidence(run.userId, run.id),
            store.listCompetitors(run.userId, run.id),
            store.listVideoSamples(run.userId, run.id),
        ]);
        return { evidence, competitors, samples };
    }

    const service = {
        async start(ctx: ResearchContext, input: {
            goal: string; language: string; regions: string[];
            audience: string; format: string; channelId?: string;
        }) {
            requireScope(ctx, "write");
            const goal = requireText(input.goal, "goal", 500);
            const language = requireText(input.language, "language", 40);
            const audience = requireText(input.audience, "audience", 200);
            const format = requireText(input.format, "format", 80);
            const regions = (input.regions ?? [])
                .slice(0, 10)
                .map((r) => sanitizeUntrustedText(r, 40).text)
                .filter(Boolean);
            let channelId: string | null = null;
            if (input.channelId) {
                // Owner fence: a run may only bind the caller's own channel.
                const owner = await store.getChannelOwner(input.channelId);
                assertOwnChannel(ctx, owner, input.channelId);
                channelId = input.channelId;
            }
            const ts = nowIso();
            const run: ResearchRunRecord = {
                id: newId(), userId: ctx.userId, channelId,
                goal, language, regions, audience, format,
                phase: "intake", status: "active",
                progress: phaseProgress("intake"),
                blockers: channelId
                    ? []
                    : ["No connected channel: own-channel baseline unavailable until a channel is linked."],
                retryCount: 0, reportVersion: 0,
                createdAt: ts, updatedAt: ts,
            };
            const created = await store.createRun(run);
            return { runId: created.id, run: created };
        },

        async getStatus(ctx: ResearchContext, input: { runId: string }) {
            requireScope(ctx, "read");
            const run = await loadRun(ctx, input.runId);
            const { evidence, competitors, samples } = await gather(run);
            const plan = buildSamplePlan({ run, competitors, samples, evidence });
            return {
                runId: run.id, phase: run.phase, status: run.status,
                progress: run.progress, blockers: run.blockers,
                retryCount: run.retryCount, reportVersion: run.reportVersion,
                counts: {
                    evidence: evidence.length,
                    competitors: competitors.length,
                    samples: samples.length,
                },
                nextRequiredEvidence: plan.missingEvidence,
                updatedAt: run.updatedAt,
            };
        },

        async nicheTree(ctx: ResearchContext, input: {
            runId: string; seed?: string;
        }) {
            requireScope(ctx, "write");
            const run = await loadRun(ctx, input.runId);
            requireMutable(run);
            const { evidence } = await gather(run);
            const rows = buildNicheTree({
                run, seed: input.seed, evidence, newId, nowIso: nowIso(),
            });
            const saved = await store.replaceNicheCandidates(
                ctx.userId, run.id, rows,
            );
            await touchRun(run, { phaseAtLeast: "niche" });
            return { runId: run.id, candidates: saved };
        },

        async importVidiqEvidence(ctx: ResearchContext, input: {
            runId: string;
            kind: "csv" | "screenshot";
            pageType: string;
            csvText?: string;
            fileRef?: string;
            observedAt?: string;
            fields?: Record<string, unknown>;
        }) {
            requireScope(ctx, "write");
            const run = await loadRun(ctx, input.runId);
            requireMutable(run);
            const pageType: EvidencePageType = normalizeVidiqPageType(input.pageType);
            const observedAt = input.observedAt
                ? new Date(input.observedAt).toISOString()
                : nowIso();
            if (Number.isNaN(Date.parse(observedAt))) {
                throw new ResearchError("invalid_input", "observedAt is not a valid date.");
            }

            let rows: { fields: Record<string, unknown> }[] = [];
            let warnings: string[] = [];
            let totalRows = 0;
            let truncated = false;
            if (input.kind === "csv") {
                if (!input.csvText) {
                    throw new ResearchError("invalid_input", "csvText is required for kind=csv.");
                }
                const parsed = parseVidiqCsv(input.csvText, pageType);
                rows = parsed.rows;
                warnings = parsed.warnings;
                totalRows = parsed.totalRows;
                truncated = parsed.truncated;
            } else if (input.kind === "screenshot") {
                if (!input.fileRef && !input.fields) {
                    throw new ResearchError(
                        "invalid_input",
                        "Screenshot import needs fileRef and/or manually read fields.",
                    );
                }
                const { fields, flaggedInstructionLike } =
                    sanitizeFields(input.fields ?? {});
                if (flaggedInstructionLike) {
                    warnings.push(
                        "Instruction-like text in screenshot fields was redacted.",
                    );
                }
                rows = [{ fields }];
                totalRows = 1;
            } else {
                throw new ResearchError("invalid_input", `Unknown kind "${input.kind}".`);
            }

            const evidence: EvidenceRecord = {
                id: newId(), runId: run.id, userId: ctx.userId,
                sourceType: "vidiq_manual_import", pageType,
                reference: input.fileRef ?? null,
                provenance: {
                    method: "user_initiated_manual_import",
                    kind: input.kind,
                    importedBy: ctx.userId,
                    vidIqAiCreditsUsed: false,
                    vidIqMcpOrApiCalled: false,
                    totalRows, truncated,
                    warnings,
                    // Checked 23 Dec 2026 against the published free-plan
                    // matrix; limits are plan-dependent and may change.
                    freePlanLimitsCheckedAt: "2026-12-23",
                },
                observedAt, fetchedAt: nowIso(),
                // User-private import; no YouTube API retention deadline.
                expiresAt: null,
                confidence: input.kind === "csv" ? "high" : "medium",
                isPrivate: true,
                rawRef: input.fileRef ?? null,
                sanitizedFields: { rows: rows.map((r) => r.fields) },
                createdAt: nowIso(),
            };
            const saved = await store.insertEvidence(evidence);

            // Materialize competitor/sample references from observed rows so
            // sample-plan math works on real recorded evidence only.
            const createdCompetitors: CompetitorRecord[] = [];
            const createdSamples: VideoSampleRecord[] = [];
            const existing = await store.listCompetitors(ctx.userId, run.id);
            for (const row of rows) {
                const f = row.fields;
                if (pageType === "channel"
                    && (typeof f.channelName === "string"
                        || typeof f.channelHandle === "string")) {
                    const reference = String(f.channelHandle ?? f.channelName);
                    if (!existing.some((c) => c.reference === reference)) {
                        const competitor = await store.insertCompetitor({
                            id: newId(), runId: run.id, userId: ctx.userId,
                            reference, sourceType: "vidiq_manual_import",
                            notes: null, evidenceId: saved.id, fields: f,
                            createdAt: nowIso(),
                        });
                        createdCompetitors.push(competitor);
                        existing.push(competitor);
                    }
                }
                if ((pageType === "video" || pageType === "search")
                    && typeof f.title === "string" && f.title) {
                    const sample = await store.insertVideoSample({
                        id: newId(), runId: run.id, userId: ctx.userId,
                        competitorId: null, evidenceId: saved.id,
                        reference: typeof f.reference === "string"
                            ? f.reference : f.title,
                        title: f.title, format: run.format,
                        reviewLevel: input.kind === "screenshot"
                            ? "screenshot_only" : "metadata_only",
                        fields: f, notes: null, thumbnailRef: null,
                        createdAt: nowIso(),
                    });
                    createdSamples.push(sample);
                }
            }

            await touchRun(run, { phaseAtLeast: "evidence" });
            return {
                evidenceId: saved.id, evidence: saved,
                rowsImported: rows.length, totalRows, truncated, warnings,
                createdCompetitors: createdCompetitors.length,
                createdSamples: createdSamples.length,
            };
        },

        async addCompetitor(ctx: ResearchContext, input: {
            runId: string; reference: string;
            sourceType: string; notes?: string;
        }) {
            requireScope(ctx, "write");
            const run = await loadRun(ctx, input.runId);
            requireMutable(run);
            const allowed: EvidenceSourceType[] = [
                "vidiq_manual_import", "external_web",
                "user_supplied", "licensed_provider",
            ];
            if (input.sourceType === "youtube_owner") {
                throw new ResearchError(
                    "forbidden",
                    "Competitors cannot be collected via the YouTube API; " +
                    "youtube_owner covers the authenticated owner's channel only.",
                );
            }
            if (!allowed.includes(input.sourceType as EvidenceSourceType)) {
                throw new ResearchError(
                    "invalid_input",
                    `sourceType must be one of ${allowed.join(", ")}.`,
                );
            }
            if (input.sourceType === "licensed_provider") {
                throw new ResearchError(
                    "provider_disabled",
                    "No licensed provider is enabled; record the reference as " +
                    "user_supplied or external_web instead.",
                );
            }
            let reference = requireText(input.reference, "reference", 300);
            if (/^https?:\/\//i.test(reference)) {
                reference = validateExternalWebUrl(reference);
            }
            const existing = await store.listCompetitors(ctx.userId, run.id);
            const dupe = existing.find((c) => c.reference === reference);
            if (dupe) return { competitor: dupe, deduplicated: true };
            const competitor = await store.insertCompetitor({
                id: newId(), runId: run.id, userId: ctx.userId,
                reference, sourceType: input.sourceType as EvidenceSourceType,
                notes: input.notes
                    ? sanitizeUntrustedText(input.notes, 1000).text : null,
                evidenceId: null, fields: {}, createdAt: nowIso(),
            });
            await touchRun(run, { phaseAtLeast: "sample_plan" });
            return { competitor, deduplicated: false };
        },

        async samplePlan(ctx: ResearchContext, input: { runId: string }) {
            requireScope(ctx, "write");
            const run = await loadRun(ctx, input.runId);
            requireMutable(run);
            const { evidence, competitors, samples } = await gather(run);
            const plan: SamplePlan = buildSamplePlan({
                run, competitors, samples, evidence,
            });
            await touchRun(run, {
                phaseAtLeast: "sample_plan", blockers: plan.missingEvidence,
            });
            return { runId: run.id, samplePlan: plan };
        },

        async addVideoEvidence(ctx: ResearchContext, input: {
            runId: string; competitorId?: string; reference: string;
            transcript?: string; notes?: string; thumbnailRef?: string;
        }) {
            requireScope(ctx, "write");
            const run = await loadRun(ctx, input.runId);
            requireMutable(run);
            const reference = requireText(input.reference, "reference", 300);
            let competitorId: string | null = null;
            if (input.competitorId) {
                const competitors = await store.listCompetitors(ctx.userId, run.id);
                if (!competitors.some((c) => c.id === input.competitorId)) {
                    throw new ResearchError(
                        "not_found", "competitorId not found in this run.",
                    );
                }
                competitorId = input.competitorId;
            }
            const transcript = sanitizeTranscript(input.transcript);
            const notes = input.notes
                ? sanitizeUntrustedText(input.notes, 4000) : null;
            const reviewLevel = transcript?.text
                ? "transcript_supplied" as const
                : notes?.text ? "notes_only" as const
                : "metadata_only" as const;

            const evidence = await store.insertEvidence({
                id: newId(), runId: run.id, userId: ctx.userId,
                sourceType: "video_content", pageType: "video",
                reference,
                provenance: {
                    method: "user_supplied_content",
                    suppliedBy: ctx.userId,
                    transcriptSupplied: Boolean(transcript?.text),
                    instructionLikeRedacted: Boolean(
                        transcript?.flaggedInstructionLike
                        || notes?.flaggedInstructionLike,
                    ),
                    // A sample is never claimed watched from metadata alone.
                    watched: false,
                },
                observedAt: nowIso(), fetchedAt: nowIso(), expiresAt: null,
                confidence: transcript?.text ? "high" : "medium",
                isPrivate: true, rawRef: input.thumbnailRef ?? null,
                sanitizedFields: {
                    ...(transcript?.text
                        ? { transcript: transcript.text } : {}),
                    ...(notes?.text ? { notes: notes.text } : {}),
                },
                createdAt: nowIso(),
            });
            const sample = await store.insertVideoSample({
                id: newId(), runId: run.id, userId: ctx.userId,
                competitorId, evidenceId: evidence.id,
                reference, title: null, format: run.format,
                reviewLevel, fields: {},
                notes: notes?.text ?? null,
                thumbnailRef: input.thumbnailRef ?? null,
                createdAt: nowIso(),
            });
            await touchRun(run, { phaseAtLeast: "evidence" });
            return { evidenceId: evidence.id, sample, reviewLevel };
        },

        async analyzeSample(ctx: ResearchContext, input: { runId: string }) {
            requireScope(ctx, "write");
            const run = await loadRun(ctx, input.runId);
            requireMutable(run);
            const { evidence, competitors, samples } = await gather(run);
            const analysis: SampleAnalysis = analyzeSampleData({
                run, competitors, samples, evidence,
            });
            const previous = await store.latestAnalysis(ctx.userId, run.id);
            const record = await store.insertAnalysis({
                id: newId(), runId: run.id, userId: ctx.userId,
                version: (previous?.version ?? 0) + 1,
                evidenceStrength: analysis.evidenceStrength,
                result: analysis as unknown as Record<string, unknown>,
                createdAt: nowIso(),
            });
            await touchRun(run, { phaseAtLeast: "analysis" });
            return { runId: run.id, analysis, version: record.version };
        },

        async build10VideoPlan(ctx: ResearchContext, input: { runId: string }) {
            requireScope(ctx, "write");
            const run = await loadRun(ctx, input.runId);
            requireMutable(run);
            let analysisRecord = await store.latestAnalysis(ctx.userId, run.id);
            if (!analysisRecord) {
                await service.analyzeSample(ctx, { runId: run.id });
                analysisRecord = await store.latestAnalysis(ctx.userId, run.id);
            }
            const analysis = analysisRecord!.result as unknown as SampleAnalysis;
            const [niche, evidence] = await Promise.all([
                store.listNicheCandidates(ctx.userId, run.id),
                store.listEvidence(ctx.userId, run.id),
            ]);
            const { concepts, warnings } = build10VideoConcepts({
                run, niche, analysis, evidence,
            });
            const previous = await store.latestVideoPlan(ctx.userId, run.id);
            const version = (previous?.version ?? 0) + 1;
            const plan = {
                version, concepts, warnings,
                evidenceStrength: analysis.evidenceStrength,
                generatedAt: nowIso(),
            };
            await store.insertVideoPlan({
                id: newId(), runId: run.id, userId: ctx.userId,
                version, plan: plan as unknown as Record<string, unknown>,
                createdAt: nowIso(),
            });
            const fresh = await loadRun(ctx, run.id);
            await touchRun(fresh, {
                phaseAtLeast: "plan",
                reportVersion: fresh.reportVersion + 1,
            });
            return { runId: run.id, plan };
        },

        async getReport(ctx: ResearchContext, input: { runId: string }) {
            requireScope(ctx, "read");
            const run = await loadRun(ctx, input.runId);
            const { evidence, competitors, samples } = await gather(run);
            const [niche, analysis, plan] = await Promise.all([
                store.listNicheCandidates(ctx.userId, run.id),
                store.latestAnalysis(ctx.userId, run.id),
                store.latestVideoPlan(ctx.userId, run.id),
            ]);
            const report = assembleReport({
                run, niche, evidence, competitors, samples,
                samplePlan: buildSamplePlan({
                    run, competitors, samples, evidence,
                }),
                analysis: analysis?.result ?? null,
                plan: plan?.plan ?? null,
            });
            return { runId: run.id, report };
        },

        async prepareProduction(ctx: ResearchContext, input: {
            runId: string; style: string;
        }) {
            requireScope(ctx, "write");
            const run = await loadRun(ctx, input.runId);
            requireMutable(run);
            const style = requireText(input.style, "style", 80);
            const proposal = buildProductionProposal({ run, style });
            const manifest = await store.insertProductionManifest({
                id: newId(), runId: run.id, userId: ctx.userId,
                style, status: "proposal_only",
                manifest: proposal as unknown as Record<string, unknown>,
                createdAt: nowIso(),
            });
            await touchRun(run, {
                phase: "production", status: "completed", blockers: [],
            });
            return { runId: run.id, manifest: proposal, manifestId: manifest.id };
        },

        async pause(ctx: ResearchContext, input: { runId: string }) {
            requireScope(ctx, "write");
            const run = await loadRun(ctx, input.runId);
            if (run.status === "paused") return { runId: run.id, status: run.status };
            if (run.status !== "active") {
                throw new ResearchError(
                    "invalid_state", `Cannot pause a ${run.status} run.`,
                );
            }
            const updated = await touchRun(run, { status: "paused" });
            return { runId: run.id, status: updated.status };
        },

        async resume(ctx: ResearchContext, input: { runId: string }) {
            requireScope(ctx, "write");
            const run = await loadRun(ctx, input.runId);
            if (run.status === "active") return { runId: run.id, status: run.status };
            if (run.status !== "paused") {
                throw new ResearchError(
                    "invalid_state", `Cannot resume a ${run.status} run.`,
                );
            }
            const updated = await touchRun(run, { status: "active" });
            return { runId: run.id, status: updated.status };
        },

        async cancel(ctx: ResearchContext, input: { runId: string }) {
            requireScope(ctx, "write");
            const run = await loadRun(ctx, input.runId);
            if (run.status === "cancelled") {
                return { runId: run.id, status: run.status };
            }
            if (run.status === "completed") {
                throw new ResearchError(
                    "invalid_state", "Cannot cancel a completed run.",
                );
            }
            const updated = await touchRun(run, { status: "cancelled" });
            return { runId: run.id, status: updated.status };
        },
    };

    return service;
}

export type ResearchService = ReturnType<typeof createResearchService>;

/**
 * Retention sweep helper (cron/Inngest): delete evidence past its expiry
 * (YouTube API data at fetched_at + 30 days). Returns rows deleted.
 */
export async function deleteExpiredEvidence(
    store: ResearchStore, now: Date = new Date(),
): Promise<number> {
    return store.deleteExpiredEvidence(now.toISOString());
}
