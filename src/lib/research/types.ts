// GapTuber Research MCP — shared types, errors and the store contract.
//
// Compliance boundary (see issue): no automated browsing/scraping/playback
// of YouTube, no vidIQ MCP/API/AI/credit use, YouTube API data only for the
// authenticated owner's own channel, vidIQ manual imports private per user,
// no cross-owner aggregation, 30-day retention for YouTube API data.
// The store is dependency-injected (same style as src/lib/payments) so the
// service logic is testable without a DB; the drizzle store and the
// in-memory fake share these record shapes.

export interface ResearchContext {
    userId: string;
    scopes: string[];
}

/** Tool-level scopes. "research" and "*" satisfy both read and write. */
export const RESEARCH_SCOPES = {
    read: "research:read",
    write: "research:write",
} as const;

export type ResearchErrorCode =
    | "forbidden"
    | "not_found"
    | "invalid_input"
    | "invalid_state"
    | "provider_disabled"
    | "not_implemented";

export class ResearchError extends Error {
    readonly code: ResearchErrorCode;
    constructor(code: ResearchErrorCode, message: string) {
        super(message);
        this.name = "ResearchError";
        this.code = code;
    }
}

export const RESEARCH_PHASES = [
    "intake", "niche", "sample_plan", "evidence",
    "analysis", "plan", "report", "production",
] as const;
export type ResearchPhase = (typeof RESEARCH_PHASES)[number];

export type ResearchRunStatus = "active" | "paused" | "cancelled" | "completed";

export type EvidenceSourceType =
    | "youtube_owner"
    | "vidiq_manual_import"
    | "licensed_provider"
    | "external_web"
    | "video_content"
    | "user_supplied";

export type EvidencePageType =
    | "search" | "video" | "channel" | "article" | "transcript" | "other";

export type ReviewLevel =
    | "metadata_only" | "screenshot_only" | "notes_only" | "transcript_supplied";

export interface ResearchRunRecord {
    id: string;
    userId: string;
    channelId: string | null;
    goal: string;
    language: string;
    regions: string[];
    audience: string;
    format: string;
    phase: ResearchPhase;
    status: ResearchRunStatus;
    progress: number;
    blockers: string[];
    retryCount: number;
    reportVersion: number;
    createdAt: string;
    updatedAt: string;
}

export interface NicheCandidateRecord {
    id: string;
    runId: string;
    userId: string;
    parentId: string | null;
    level: "broad" | "sub" | "hyper";
    title: string;
    rationale: string;
    /** observation = directly evidence-supported; interpretation = inferred */
    label: "observation" | "interpretation";
    evidenceIds: string[];
    score: number | null;
    createdAt: string;
}

export interface EvidenceRecord {
    id: string;
    runId: string;
    userId: string;
    sourceType: EvidenceSourceType;
    pageType: EvidencePageType | null;
    reference: string | null;
    provenance: Record<string, unknown>;
    observedAt: string | null;
    fetchedAt: string | null;
    /** Retention deadline; null = no policy expiry (e.g. user imports). */
    expiresAt: string | null;
    confidence: "low" | "medium" | "high";
    isPrivate: boolean;
    rawRef: string | null;
    sanitizedFields: Record<string, unknown>;
    createdAt: string;
}

export interface CompetitorRecord {
    id: string;
    runId: string;
    userId: string;
    reference: string;
    sourceType: EvidenceSourceType;
    notes: string | null;
    evidenceId: string | null;
    fields: Record<string, unknown>;
    createdAt: string;
}

export interface VideoSampleRecord {
    id: string;
    runId: string;
    userId: string;
    competitorId: string | null;
    evidenceId: string | null;
    reference: string;
    title: string | null;
    format: string | null;
    reviewLevel: ReviewLevel;
    fields: Record<string, unknown>;
    notes: string | null;
    thumbnailRef: string | null;
    createdAt: string;
}

export interface AnalysisRecord {
    id: string;
    runId: string;
    userId: string;
    version: number;
    evidenceStrength: "low" | "medium" | "high";
    result: Record<string, unknown>;
    createdAt: string;
}

export interface VideoPlanRecord {
    id: string;
    runId: string;
    userId: string;
    version: number;
    plan: Record<string, unknown>;
    createdAt: string;
}

export interface ProductionManifestRecord {
    id: string;
    runId: string;
    userId: string;
    style: string;
    status: string;
    manifest: Record<string, unknown>;
    createdAt: string;
}

export interface ChannelOwnerInfo {
    userId: string;
    youtubeChannelId: string | null;
}

/**
 * Persistence contract. Every method is tenant-scoped by userId in addition
 * to runId (defense in depth: the service also verifies run ownership).
 * Implementations: createDrizzleResearchStore (production) and
 * createMemoryResearchStore (tests / local agent use).
 */
export interface ResearchStore {
    createRun(run: ResearchRunRecord): Promise<ResearchRunRecord>;
    getRun(userId: string, runId: string): Promise<ResearchRunRecord | null>;
    updateRun(
        userId: string, runId: string,
        patch: Partial<Omit<ResearchRunRecord, "id" | "userId" | "createdAt">>,
    ): Promise<ResearchRunRecord | null>;
    replaceNicheCandidates(
        userId: string, runId: string, rows: NicheCandidateRecord[],
    ): Promise<NicheCandidateRecord[]>;
    listNicheCandidates(userId: string, runId: string): Promise<NicheCandidateRecord[]>;
    insertEvidence(row: EvidenceRecord): Promise<EvidenceRecord>;
    listEvidence(userId: string, runId: string): Promise<EvidenceRecord[]>;
    insertCompetitor(row: CompetitorRecord): Promise<CompetitorRecord>;
    listCompetitors(userId: string, runId: string): Promise<CompetitorRecord[]>;
    insertVideoSample(row: VideoSampleRecord): Promise<VideoSampleRecord>;
    listVideoSamples(userId: string, runId: string): Promise<VideoSampleRecord[]>;
    insertAnalysis(row: AnalysisRecord): Promise<AnalysisRecord>;
    latestAnalysis(userId: string, runId: string): Promise<AnalysisRecord | null>;
    insertVideoPlan(row: VideoPlanRecord): Promise<VideoPlanRecord>;
    latestVideoPlan(userId: string, runId: string): Promise<VideoPlanRecord | null>;
    insertProductionManifest(
        row: ProductionManifestRecord,
    ): Promise<ProductionManifestRecord>;
    latestProductionManifest(
        userId: string, runId: string,
    ): Promise<ProductionManifestRecord | null>;
    /** Retention sweep: delete evidence past expiresAt. Returns count. */
    deleteExpiredEvidence(nowIso: string): Promise<number>;
    /**
     * Resolve a GapTuber channel's owner for the youtube_owner fence and
     * start(channelId) validation. Returns null when the channel is unknown.
     */
    getChannelOwner(channelId: string): Promise<ChannelOwnerInfo | null>;
}

/** 30-day retention for stored YouTube API data (API Services policy). */
export const YOUTUBE_API_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export function youtubeApiExpiry(fetchedAtIso: string): string {
    return new Date(
        new Date(fetchedAtIso).getTime() + YOUTUBE_API_RETENTION_MS,
    ).toISOString();
}

export function phaseProgress(phase: ResearchPhase): number {
    const idx = RESEARCH_PHASES.indexOf(phase);
    return Math.round((idx / (RESEARCH_PHASES.length - 1)) * 100);
}

/** Forward-only, idempotent phase advance: never moves a run backwards. */
export function advancePhase(
    current: ResearchPhase, target: ResearchPhase,
): ResearchPhase {
    return RESEARCH_PHASES.indexOf(target) > RESEARCH_PHASES.indexOf(current)
        ? target
        : current;
}
