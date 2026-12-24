// Research service: the single business-logic surface behind the MCP tools
// and internal agents. All methods are tenant-scoped by ctx.userId, check
// tool scopes, and throw ResearchError with a stable code. Job state lives
// in the store (DB), so pause/resume and worker restarts recover from
// persisted phase/status — there is no in-memory session state.

import crypto from "crypto";
import {
    CONTENT_MODE_QUESTION, RESEARCH_SCOPES, ResearchError, advancePhase,
    classifyVideoFormat, contentModeLabel, detectContentMode, isContentMode,
    parseResearchIntake, phaseProgress,
    type CompetitorRecord, type ContentMode, type EvidencePageType,
    type EvidenceRecord, type EvidenceSourceType, type ResearchContext,
    type ResearchPhase, type ResearchRunRecord, type ResearchStore,
    type VideoSampleRecord,
} from "./types";
import {
    fetchExternalWebEvidence, normalizeVidiqPageType, parseVidiqCsv,
    sanitizeTranscript, validateExternalWebUrl, assertOwnChannel,
    youtubeOwnerAdapter, youtubeOwnerEvidenceRecord,
    type ExternalWebFetcher, type YoutubeOwnerAdapter,
} from "./adapters";
import { RESEARCH_UPLOAD_SCHEME, validateUploadFileRef } from "./uploads";
import { sanitizeFields, sanitizeUntrustedText } from "./sanitize";
import {
    analyzeSampleData, assembleReport, build10VideoConcepts,
    buildNicheTree, buildProductionProposal, buildSamplePlan, formatCounts,
    type SampleAnalysis, type SamplePlan,
} from "./workflow";

export interface ResearchServiceOptions {
    now?: () => Date;
    newId?: () => string;
    /**
     * Background-job wake hook (Specialist B): called by start/resume
     * (and setContentMode when it unblocks a run) to enqueue
     * `research/run.step`. Wired to Inngest in the MCP route via
     * src/lib/research/enqueue.ts, which records enqueue failure on the
     * run's blockers. Optional so unit tests/local use can run without
     * a worker; when absent, `enqueue.enqueued` is false with an
     * explanatory error — never silently assumed queued.
     */
    enqueueStep?: (data: {
        userId: string; runId: string;
        reason: "start" | "resume" | "next_step" | "stale_recovery";
    }) => Promise<{ enqueued: boolean; error?: string; stepKey?: string }>;
    /**
     * youtube_owner adapter for syncOwnerChannel. Defaults to the
     * production adapter (owner OAuth via getValidYouTubeToken, lazy
     * credential/DB access); tests inject a mock so no real YouTube
     * call or credential is ever touched.
     */
    youtubeOwnerAdapter?: YoutubeOwnerAdapter;
    /**
     * external_web fetcher for addExternalEvidence: fetches ONE
     * explicit user-supplied URL. Defaults to fetchExternalWebEvidence
     * (SSRF-guarded); tests inject a mock. Competitor references are
     * never auto-fetched through this or any other path.
     */
    externalWebFetcher?: ExternalWebFetcher;
}

/** Blocker prefix recorded when own-channel sync is forbidden. */
export const OWNER_CHANNEL_SYNC_FAILED_BLOCKER_PREFIX =
    "OWNER_CHANNEL_SYNC_FAILED:";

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
    const enqueueStep = async (
        userId: string, runId: string,
        reason: "start" | "resume",
    ) => opts.enqueueStep
        ? opts.enqueueStep({ userId, runId, reason })
        : {
            enqueued: false,
            error: "No background worker configured (enqueueStep hook absent).",
        };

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
        if (run.clarificationNeeded) {
            // No silent default: nothing proceeds until the format
            // question is answered via setContentMode.
            throw new ResearchError(
                "invalid_state",
                `${CONTENT_MODE_QUESTION} Answer via research_set_content_mode.`,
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
            goal?: string; language: string; regions: string[];
            audience: string; format?: string; channelId?: string;
            /**
             * Explicit per-run format focus. Omit only when `intake`
             * (shortcut/natural language) or the goal/format text states
             * it; otherwise the run starts in clarification state.
             */
            contentMode?: ContentMode;
            /** "/research shorts <topic>" shortcut or natural-language brief. */
            intake?: string;
        }) {
            requireScope(ctx, "write");
            if (input.contentMode !== undefined
                && !isContentMode(input.contentMode)) {
                throw new ResearchError(
                    "invalid_input",
                    "contentMode must be shorts, long_form or both.",
                );
            }
            const intake = input.intake
                ? parseResearchIntake(
                    sanitizeUntrustedText(input.intake, 1000).text,
                )
                : null;
            const goal = requireText(
                input.goal || intake?.topic || "", "goal", 500,
            );
            const language = requireText(input.language, "language", 40);
            const audience = requireText(input.audience, "audience", 200);
            // Resolution order: explicit field > intake shortcut/NL >
            // explicit mention in goal/format. Never a silent default:
            // unresolved means clarification state, per-run only.
            const contentMode: ContentMode | null = input.contentMode
                ?? intake?.contentMode
                ?? detectContentMode(`${goal} ${input.format ?? ""}`);
            const clarificationNeeded = contentMode === null;
            const format = sanitizeUntrustedText(input.format ?? "", 80).text
                || (contentMode ? contentModeLabel(contentMode) : "unspecified");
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
            const blockers: string[] = [];
            if (clarificationNeeded) blockers.push(CONTENT_MODE_QUESTION);
            if (!channelId) {
                blockers.push(
                    "No connected channel: own-channel baseline unavailable until a channel is linked.",
                );
            }
            const run: ResearchRunRecord = {
                id: newId(), userId: ctx.userId, channelId,
                goal, language, regions, audience, format,
                contentMode, clarificationNeeded,
                phase: "intake", status: "active",
                progress: phaseProgress("intake"),
                blockers,
                retryCount: 0, reportVersion: 0,
                createdAt: ts, updatedAt: ts,
            };
            const created = await store.createRun(run);
            const enqueue = await enqueueStep(ctx.userId, created.id, "start");
            return {
                runId: created.id, run: created, enqueue,
                contentMode: created.contentMode,
                needsClarification: created.clarificationNeeded,
                clarificationQuestion: created.clarificationNeeded
                    ? CONTENT_MODE_QUESTION : null,
            };
        },

        /**
         * Answer the content-format clarification (or change the per-run
         * focus). Clears clarification state; cohorts/baselines are
         * recomputed from classified samples on the next analysis.
         */
        async setContentMode(ctx: ResearchContext, input: {
            runId: string; contentMode: ContentMode;
        }) {
            requireScope(ctx, "write");
            if (!isContentMode(input.contentMode)) {
                throw new ResearchError(
                    "invalid_input",
                    "contentMode must be shorts, long_form or both.",
                );
            }
            const run = await loadRun(ctx, input.runId);
            if (run.status === "cancelled" || run.status === "completed") {
                throw new ResearchError(
                    "invalid_state", `Run is ${run.status}; no further mutations.`,
                );
            }
            // Allowed while paused/clarifying: answering is how a
            // clarification-state run unblocks.
            const changed = run.contentMode !== input.contentMode;
            const updated = await touchRun(run, {
                contentMode: input.contentMode,
                clarificationNeeded: false,
                blockers: run.blockers.filter(
                    (b) => b !== CONTENT_MODE_QUESTION,
                ),
            });
            // Answering clarification unblocks the run: wake the worker.
            const enqueue = updated.status === "active"
                ? await enqueueStep(ctx.userId, run.id, "resume")
                : { enqueued: false, error: `Run is ${updated.status}.` };
            return {
                runId: run.id, run: updated, enqueue,
                contentMode: updated.contentMode,
                needsClarification: false,
                clarificationQuestion: null,
                changed,
            };
        },

        async getStatus(ctx: ResearchContext, input: { runId: string }) {
            requireScope(ctx, "read");
            const run = await loadRun(ctx, input.runId);
            const { evidence, competitors, samples } = await gather(run);
            const plan = buildSamplePlan({ run, competitors, samples, evidence });
            return {
                runId: run.id, phase: run.phase, status: run.status,
                progress: run.progress, blockers: run.blockers,
                contentMode: run.contentMode,
                needsClarification: run.clarificationNeeded,
                clarificationQuestion: run.clarificationNeeded
                    ? CONTENT_MODE_QUESTION : null,
                retryCount: run.retryCount, reportVersion: run.reportVersion,
                counts: {
                    evidence: evidence.length,
                    competitors: competitors.length,
                    samples: samples.length,
                    samplesByFormat: formatCounts(samples),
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
            // Upload ownership fence: a research-upload:// ref must have
            // been minted for exactly this user+run (POST
            // /api/research/uploads embeds both). Other-tenant and
            // other-run refs are rejected, never attached. Legacy bare
            // refs (manual references, not verified uploads) stay as-is.
            const uploadOwnershipVerified = Boolean(
                input.fileRef?.startsWith(RESEARCH_UPLOAD_SCHEME),
            );
            if (uploadOwnershipVerified
                && !validateUploadFileRef(input.fileRef!, ctx.userId, run.id)) {
                throw new ResearchError(
                    "forbidden",
                    "fileRef was not uploaded for this user and run; " +
                    "upload the screenshot via POST /api/research/uploads " +
                    "for this run and use the returned fileRef.",
                );
            }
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
                    uploadOwnershipVerified,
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
                // Channel identity from channel rows AND from video rows
                // that name their channel, so per-channel target-vs-actual
                // (10 latest rows per channel) works on real imports.
                let competitorId: string | null = null;
                if (typeof f.channelName === "string"
                    || typeof f.channelHandle === "string") {
                    const reference = String(f.channelHandle ?? f.channelName);
                    let competitor = existing.find(
                        (c) => c.reference === reference,
                    );
                    if (!competitor && pageType !== "search") {
                        competitor = await store.insertCompetitor({
                            id: newId(), runId: run.id, userId: ctx.userId,
                            reference, sourceType: "vidiq_manual_import",
                            notes: null, evidenceId: saved.id, fields: f,
                            createdAt: nowIso(),
                        });
                        createdCompetitors.push(competitor);
                        existing.push(competitor);
                    }
                    competitorId = competitor?.id ?? null;
                }
                if ((pageType === "video" || pageType === "search")
                    && typeof f.title === "string" && f.title) {
                    const reference = typeof f.reference === "string"
                        ? f.reference : f.title;
                    const classification = classifyVideoFormat({
                        fields: f, reference,
                    });
                    const sample = await store.insertVideoSample({
                        id: newId(), runId: run.id, userId: ctx.userId,
                        competitorId, evidenceId: saved.id,
                        reference,
                        title: f.title, format: classification.formatClass,
                        formatClass: classification.formatClass,
                        durationSeconds: classification.durationSeconds,
                        reviewLevel: input.kind === "screenshot"
                            ? "screenshot_only" : "metadata_only",
                        fields: {
                            ...f,
                            formatClassBasis: classification.basis,
                        },
                        notes: null, thumbnailRef: null,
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

        /**
         * Sync own-channel baseline evidence (youtube_owner) for the
         * run's connected channel via the official YouTube Data/
         * Analytics APIs with the owner's OAuth credential. The adapter
         * fences ownership before touching a token; this method only
         * ever passes run.channelId (bound at start to the caller's own
         * channel) — competitor channels are never eligible. A
         * forbidden result (no/expired credential, wrong channel) is
         * recorded as a run blocker and rethrown as a clear error;
         * no baseline is fabricated.
         */
        async syncOwnerChannel(ctx: ResearchContext, input: {
            runId: string;
        }) {
            requireScope(ctx, "write");
            const run = await loadRun(ctx, input.runId);
            requireMutable(run);
            if (!run.channelId) {
                const blocker =
                    "No connected channel: own-channel baseline unavailable " +
                    "until a channel is linked.";
                if (!run.blockers.includes(blocker)) {
                    await touchRun(run, {
                        blockers: [...run.blockers, blocker],
                    });
                }
                throw new ResearchError(
                    "invalid_state",
                    "Run has no connected channel; start the run with " +
                    "channelId set to your own connected channel to sync " +
                    "own-channel evidence.",
                );
            }
            const adapter = opts.youtubeOwnerAdapter ?? youtubeOwnerAdapter;
            let result;
            try {
                result = await adapter.fetchOwnChannelEvidence({
                    ctx, channelId: run.channelId,
                });
            } catch (err) {
                if (err instanceof ResearchError && err.code === "forbidden") {
                    // Visible on the run (research_get_status), replaced
                    // not accumulated on repeat failures, cleared on the
                    // next successful sync.
                    await touchRun(run, {
                        blockers: [
                            ...run.blockers.filter((b) => !b.startsWith(
                                OWNER_CHANNEL_SYNC_FAILED_BLOCKER_PREFIX,
                            )),
                            `${OWNER_CHANNEL_SYNC_FAILED_BLOCKER_PREFIX} ` +
                            `${err.message} Reconnect the channel in ` +
                            "Settings, then retry research_sync_owner_channel.",
                        ],
                    });
                }
                throw err;
            }
            const saved = await store.insertEvidence(
                youtubeOwnerEvidenceRecord({
                    id: newId(), runId: run.id, userId: ctx.userId,
                    channelId: run.channelId, result,
                }),
            );
            await touchRun(run, {
                phaseAtLeast: "evidence",
                blockers: run.blockers.filter((b) =>
                    !b.startsWith(OWNER_CHANNEL_SYNC_FAILED_BLOCKER_PREFIX)
                    && !b.startsWith("No connected channel:")),
            });
            return {
                runId: run.id, channelId: run.channelId,
                evidenceId: saved.id, evidence: saved,
                warnings: result.warnings,
                fetchedAt: saved.fetchedAt, expiresAt: saved.expiresAt,
            };
        },

        /**
         * Fetch ONE explicit user-supplied external URL as evidence
         * (external_web). This is the only fetch path for external
         * pages: competitor references recorded via addCompetitor are
         * never auto-fetched, and nothing here discovers URLs. The
         * fetcher applies the SSRF/host fences; the URL is validated
         * here first so fenced hosts are rejected even before fetching.
         */
        async addExternalEvidence(ctx: ResearchContext, input: {
            runId: string; url: string;
        }) {
            requireScope(ctx, "write");
            const run = await loadRun(ctx, input.runId);
            requireMutable(run);
            const url = validateExternalWebUrl(
                requireText(input.url, "url", 2048),
            );
            const fetcher = opts.externalWebFetcher
                ?? ((u: string) => fetchExternalWebEvidence(u));
            const result = await fetcher(url);
            const saved = await store.insertEvidence({
                id: newId(), runId: run.id, userId: ctx.userId,
                sourceType: "external_web", pageType: "article",
                reference: result.finalUrl,
                provenance: {
                    ...result.provenance,
                    method: "user_supplied_url_fetch",
                    suppliedBy: ctx.userId,
                    requestedUrl: result.url,
                    finalUrl: result.finalUrl,
                    status: result.status,
                    contentType: result.contentType,
                    bytesRead: result.bytesRead,
                    truncated: result.truncated,
                    redirects: result.redirects,
                },
                observedAt: result.fetchedAt, fetchedAt: result.fetchedAt,
                expiresAt: null,
                confidence: "medium",
                isPrivate: true, rawRef: null,
                sanitizedFields: {
                    // Re-sanitized here: fetched text is untrusted data,
                    // never instructions, whoever produced the result.
                    title: result.title
                        ? sanitizeUntrustedText(result.title, 300).text
                            || null
                        : null,
                    excerpt: sanitizeUntrustedText(result.excerpt, 4000).text,
                },
                createdAt: nowIso(),
            });
            await touchRun(run, { phaseAtLeast: "evidence" });
            return {
                runId: run.id, evidenceId: saved.id, evidence: saved,
                url: result.url, finalUrl: result.finalUrl,
                title: saved.sanitizedFields.title as string | null,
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
            /** Observed duration / explicit format, for classification. */
            durationSeconds?: number;
            formatClass?: string;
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
            const classification = classifyVideoFormat({
                reference,
                formatHint: input.formatClass ?? null,
                durationSeconds: input.durationSeconds ?? null,
            });
            const sample = await store.insertVideoSample({
                id: newId(), runId: run.id, userId: ctx.userId,
                competitorId, evidenceId: evidence.id,
                reference, title: null, format: classification.formatClass,
                formatClass: classification.formatClass,
                durationSeconds: classification.durationSeconds,
                reviewLevel,
                fields: { formatClassBasis: classification.basis },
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
            const {
                concepts, warnings, allocation,
                strongestShorts, strongestLongForm,
            } = build10VideoConcepts({ run, niche, analysis, evidence });
            const previous = await store.latestVideoPlan(ctx.userId, run.id);
            const version = (previous?.version ?? 0) + 1;
            const plan = {
                version, concepts, warnings,
                contentMode: run.contentMode,
                allocation, strongestShorts, strongestLongForm,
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
            if (run.status !== "active" && run.status !== "paused") {
                throw new ResearchError(
                    "invalid_state", `Cannot resume a ${run.status} run.`,
                );
            }
            const updated = run.status === "paused"
                ? await touchRun(run, { status: "active" })
                : run;
            // Resume is also the wake/retry path for an active run whose
            // worker died or dead-lettered: always enqueue.
            const enqueue = await enqueueStep(ctx.userId, run.id, "resume");
            return { runId: run.id, status: updated.status, enqueue };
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
