// GapTuber Research MCP — service layer entry point.
//
// Contract for the MCP specialist:
//   const service = createResearchService(createDrizzleResearchStore());
//   service.start(ctx, { goal, language, regions, audience, format, channelId? })
//   service.getStatus(ctx, { runId })
//   service.nicheTree(ctx, { runId, seed? })
//   service.importVidiqEvidence(ctx, { runId, kind, pageType, csvText?,
//                                      fileRef?, observedAt?, fields? })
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
    type ResearchService, type ResearchServiceOptions,
} from "./service";
export { createMemoryResearchStore, type MemoryResearchStore } from "./store-memory";
export { createDrizzleResearchStore } from "./store-drizzle";
export {
    createResearchRunner, RESEARCH_STEP_EVENT,
    type ResearchRunner, type ResearchStepEventData,
} from "./jobs";
export {
    ResearchError, RESEARCH_PHASES, RESEARCH_SCOPES,
    YOUTUBE_API_RETENTION_MS, youtubeApiExpiry, phaseProgress, advancePhase,
    type ResearchContext, type ResearchErrorCode, type ResearchPhase,
    type ResearchRunStatus, type ResearchRunRecord, type ResearchStore,
    type EvidenceRecord, type EvidenceSourceType, type EvidencePageType,
    type CompetitorRecord, type VideoSampleRecord, type ReviewLevel,
    type NicheCandidateRecord, type AnalysisRecord, type VideoPlanRecord,
    type ProductionManifestRecord, type ChannelOwnerInfo,
} from "./types";
export {
    parseVidiqCsv, parseCsv, normalizeVidiqPageType, classifyVidiqFields,
    VIDIQ_CSV_MAX_ROWS, assertOwnChannel, youtubeOwnerEvidenceMetadata,
    youtubeOwnerAdapter, licensedProviderAdapter,
    LICENSED_PROVIDER_EVALUATION_CRITERIA, validateExternalWebUrl,
    type YoutubeOwnerAdapter, type LicensedProviderAdapter,
    type VidiqCsvResult,
} from "./adapters";
export {
    sanitizeUntrustedText, sanitizeFields, parseMetric,
    type SanitizedText,
} from "./sanitize";
export {
    buildNicheTree, buildSamplePlan, analyzeSampleData,
    build10VideoConcepts, assembleReport, buildProductionProposal,
    keywordsFrom, evidenceFieldRows, SAMPLE_TARGETS,
    type SamplePlan, type SampleAnalysis, type VideoConcept,
} from "./workflow";
