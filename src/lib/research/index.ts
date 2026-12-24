// GapTuber Research MCP — service layer entry point.
//
// Contract for the MCP specialist:
//   const service = createResearchService(createDrizzleResearchStore());
//   service.start(ctx, { goal?, language, regions, audience, format?,
//                        channelId?, contentMode?, intake? })
//                        -> { runId, run, contentMode, needsClarification,
//                             clarificationQuestion }
//   service.setContentMode(ctx, { runId, contentMode })
//   service.getStatus(ctx, { runId })
//   service.nicheTree(ctx, { runId, seed? })
//   service.importVidiqEvidence(ctx, { runId, kind, pageType, csvText?,
//                                      fileRef?, observedAt?, fields? })
//   service.syncOwnerChannel(ctx, { runId })  // youtube_owner, own channel
//   service.addExternalEvidence(ctx, { runId, url })  // explicit URL only
//   service.addCompetitor(ctx, { runId, reference, sourceType, notes? })
//   service.samplePlan(ctx, { runId })
//   service.addVideoEvidence(ctx, { runId, competitorId?, reference,
//                                   transcript?, notes?, thumbnailRef? })
//   service.analyzeSample(ctx, { runId })
//   service.build10VideoPlan(ctx, { runId })
//   service.getReport(ctx, { runId })
//   service.prepareProduction(ctx, { runId, style })
//   service.pause / resume / cancel(ctx, { runId })
// ctx = { userId, scopes } with scopes containing "research:read" and/or
// "research:write" ("research" or "*" satisfy both). All methods are
// tenant-scoped by ctx.userId and throw ResearchError with a stable `code`.
// Tests/local agents: createMemoryResearchStore() (seedChannel() registers
// channel ownership for start({channelId})).

export {
    createResearchService, deleteExpiredEvidence,
    OWNER_CHANNEL_SYNC_FAILED_BLOCKER_PREFIX,
    type ResearchService, type ResearchServiceOptions,
} from "./service";
export { createMemoryResearchStore, type MemoryResearchStore } from "./store-memory";
export { createDrizzleResearchStore } from "./store-drizzle";
export {
    createResearchRunner, RESEARCH_STEP_EVENT, RESEARCH_RETENTION_CRON,
    RESEARCH_STEP_RETRIES, RESEARCH_STEP_MAX_ATTEMPTS,
    createResearchStepHandler, createResearchRetentionHandler,
    runResearchRetentionSweep, reenqueueStaleResearchRuns,
    markResearchRunDeadLetter,
    type ResearchRunner, type ResearchStepEventData,
    type ResearchEnqueueFn, type ResearchEnqueueReason,
    type ResearchEnqueueResult, type ResearchJobsStore,
    type RetentionSweepResult, type ResearchStepOutcome,
    type StaleRecoveryResult,
} from "./jobs";
export {
    createResearchEnqueue, researchStepKey,
    type ResearchEventSender, type ResearchEnqueueDeps,
} from "./enqueue";
export {
    researchRateLimitPosture, createResearchMcpRateLimiter,
    createMemoryRateLimiter, type ResearchRateLimitPosture,
} from "./rate-limit";
export {
    ResearchError, RESEARCH_PHASES, RESEARCH_SCOPES, CONTENT_MODES,
    CONTENT_MODE_QUESTION, isContentMode, contentModeLabel,
    detectContentMode, parseResearchIntake, parseDurationSeconds,
    classifyVideoFormat,
    YOUTUBE_API_RETENTION_MS, youtubeApiExpiry, phaseProgress, advancePhase,
    type ResearchContext, type ResearchErrorCode, type ResearchPhase,
    type ResearchRunStatus, type ResearchRunRecord, type ResearchStore,
    type EvidenceRecord, type EvidenceSourceType, type EvidencePageType,
    type CompetitorRecord, type VideoSampleRecord, type ReviewLevel,
    type NicheCandidateRecord, type AnalysisRecord, type VideoPlanRecord,
    type ProductionManifestRecord, type ChannelOwnerInfo,
    type ContentMode, type VideoFormatClass, type ResearchIntakeParse,
    type VideoFormatClassification,
} from "./types";
export {
    parseVidiqCsv, parseCsv, normalizeVidiqPageType, classifyVidiqFields,
    VIDIQ_CSV_MAX_ROWS, assertOwnChannel, youtubeOwnerEvidenceMetadata,
    youtubeOwnerAdapter, createYoutubeOwnerAdapter,
    youtubeOwnerEvidenceRecord, licensedProviderAdapter,
    LICENSED_PROVIDER_EVALUATION_CRITERIA, validateExternalWebUrl,
    fetchExternalWebEvidence, isBlockedIp,
    EXTERNAL_WEB_MAX_BYTES, EXTERNAL_WEB_TIMEOUT_MS,
    type YoutubeOwnerAdapter, type YoutubeOwnerAdapterDeps,
    type YoutubeOwnerFetchResult, type LicensedProviderAdapter,
    type ExternalWebDeps, type ExternalWebFetchResult,
    type ExternalWebFetcher,
    type VidiqCsvResult,
} from "./adapters";
export {
    createResearchUploadHandler, createLocalDiskUploadStorage,
    createMemoryUploadStorage, validateUploadFileRef, buildUploadFileRef,
    RESEARCH_UPLOAD_MAX_BYTES, RESEARCH_UPLOAD_SCHEME,
    type ResearchUploadStorage, type ResearchUploadHandlerDeps,
} from "./uploads";
export {
    sanitizeUntrustedText, sanitizeFields, parseMetric,
    type SanitizedText,
} from "./sanitize";
export {
    buildNicheTree, buildSamplePlan, analyzeSampleData,
    build10VideoConcepts, assembleReport, buildProductionProposal,
    keywordsFrom, evidenceFieldRows, SAMPLE_TARGETS, splitCohorts,
    formatCounts, allocatePlanSlots,
    type SamplePlan, type SampleAnalysis, type VideoConcept,
    type CohortAnalysis, type FormatCohorts, type PlanAllocation,
    type VideoPlanResult, type ChannelSampleActual,
} from "./workflow";
