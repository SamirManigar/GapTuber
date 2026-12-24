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

/**
 * Per-run content-format focus. Explicit on every run — never a silent
 * default and never an account-wide setting. null = not chosen yet; the
 * run sits in clarification state (clarificationNeeded) until answered
 * via research_set_content_mode.
 */
export const CONTENT_MODES = ["shorts", "long_form", "both"] as const;
export type ContentMode = (typeof CONTENT_MODES)[number];

/** Classification of one sampled video. "unknown" is honest, not a guess. */
export type VideoFormatClass = "shorts" | "long_form" | "unknown";

/** The one clarification question, verbatim, used everywhere. */
export const CONTENT_MODE_QUESTION =
    "Should this research focus on Shorts, long-form videos, or both?";

export function isContentMode(value: unknown): value is ContentMode {
    return value === "shorts" || value === "long_form" || value === "both";
}

export function contentModeLabel(mode: ContentMode): string {
    return mode === "shorts" ? "Shorts"
        : mode === "long_form" ? "Long-form" : "Both";
}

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
    /** Explicit per-run format focus; null while clarification is pending. */
    contentMode: ContentMode | null;
    /** True until contentMode is answered; mutations are blocked meanwhile. */
    clarificationNeeded: boolean;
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
    /** shorts | long_form | unknown — from duration/import fields only. */
    formatClass: VideoFormatClass;
    /** Observed duration in seconds when the source reported one. */
    durationSeconds: number | null;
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

// ─── Content-mode intake parsing ────────────────────────────────────────────

const SHORTS_SIGNAL =
    /\bshorts?\b|\bshort[-\s]?form\b|\bvertical\s+videos?\b/i;
const LONG_FORM_SIGNAL =
    /\blong[-\s]?form\b|\blongform\b|\blong\s+videos?\b|\bfull[-\s]?length\b/i;
const BOTH_SIGNAL =
    /\bboth\s+(formats?|shorts|long[-\s]?form)\b|\bshorts?\s*(?:and|\+|&|\/)\s*long[-\s]?form\b|\blong[-\s]?form\s*(?:and|\+|&|\/)\s*shorts?\b|\bshorts?\s*(?:and|\+|&)\s*long\s+videos?\b/i;

/**
 * Detect an explicit format focus in natural language. Returns null when
 * the text does not say — callers must then ask CONTENT_MODE_QUESTION
 * rather than defaulting. Mentioning both formats counts as "both".
 */
export function detectContentMode(text: string): ContentMode | null {
    if (!text) return null;
    if (BOTH_SIGNAL.test(text)) return "both";
    const shorts = SHORTS_SIGNAL.test(text);
    const longForm = LONG_FORM_SIGNAL.test(text);
    if (shorts && longForm) return "both";
    if (shorts) return "shorts";
    if (longForm) return "long_form";
    return null;
}

export interface ResearchIntakeParse {
    /** Explicit/detected mode, or null when clarification is required. */
    contentMode: ContentMode | null;
    /** Topic/brief with any /research shortcut prefix stripped. */
    topic: string;
    /** True when a /research shortcut prefix was present. */
    shortcut: boolean;
    needsClarification: boolean;
    /** CONTENT_MODE_QUESTION when needsClarification, else null. */
    clarificationQuestion: string | null;
}

/**
 * Parse a research intake string. Shortcuts map onto the same
 * research_start input (not separate implementations):
 *   /research shorts <topic> | /research longform <topic> |
 *   /research both <topic>   | /research <topic> (detect or clarify)
 * Plain natural language without the prefix is detected the same way.
 */
export function parseResearchIntake(input: string): ResearchIntakeParse {
    const raw = (input ?? "").trim();
    const shortcutMatch = raw.match(
        /^\/research(?:\s+(shorts|longform|long-form|long_form|both))?(?:\s+([\s\S]*))?$/i,
    );
    let contentMode: ContentMode | null = null;
    let topic = raw;
    let shortcut = false;
    if (shortcutMatch) {
        shortcut = true;
        topic = (shortcutMatch[2] ?? "").trim();
        const word = shortcutMatch[1]?.toLowerCase();
        if (word === "shorts") contentMode = "shorts";
        else if (word === "both") contentMode = "both";
        else if (word) contentMode = "long_form";
    }
    contentMode ??= detectContentMode(topic);
    const needsClarification = contentMode === null;
    return {
        contentMode,
        topic,
        shortcut,
        needsClarification,
        clarificationQuestion: needsClarification
            ? CONTENT_MODE_QUESTION : null,
    };
}

// ─── Video format classification ────────────────────────────────────────────

/** Parse "0:45" / "12:30" / "1:02:03" / plain seconds; null if unusable. */
export function parseDurationSeconds(value: unknown): number | null {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
        return Math.round(value);
    }
    if (typeof value !== "string") return null;
    const text = value.trim();
    const clock = text.match(/^(?:(\d+):)?([0-5]?\d):([0-5]\d)$/);
    if (clock) {
        return Number(clock[1] ?? 0) * 3600
            + Number(clock[2]) * 60 + Number(clock[3]);
    }
    const plain = Number(text.replace(/s$/i, ""));
    return Number.isFinite(plain) && plain > 0 ? Math.round(plain) : null;
}

export interface VideoFormatClassification {
    formatClass: VideoFormatClass;
    durationSeconds: number | null;
    /** How the class was decided, for provenance/report honesty. */
    basis: "explicit_field" | "shorts_url" | "duration" | "unknown";
}

/**
 * Classify one sampled video from observed import fields only:
 * explicit format/isShort field > /shorts/ URL path > duration
 * (≤60s Shorts; >180s long-form; 61–180s could be either since Shorts
 * may run to 3 minutes, so it stays honestly "unknown").
 * No duration and no explicit field = "unknown", never inferred from
 * the run's contentMode.
 */
export function classifyVideoFormat(input: {
    fields?: Record<string, unknown>;
    reference?: string | null;
    formatHint?: string | null;
    durationSeconds?: number | null;
}): VideoFormatClassification {
    const fields = input.fields ?? {};
    const durationSeconds = input.durationSeconds
        ?? parseDurationSeconds(fields.lengthSeconds)
        ?? parseDurationSeconds(fields.durationSeconds)
        ?? parseDurationSeconds(fields.duration)
        ?? parseDurationSeconds(fields.length);
    const explicit = [input.formatHint, fields.formatClass, fields.format,
        fields.contentType, fields.videoType]
        .find((v): v is string => typeof v === "string" && v.trim() !== "");
    if (explicit) {
        const v = explicit.trim().toLowerCase().replace(/[\s-]+/g, "_");
        if (v === "shorts" || v === "short" || v === "short_form") {
            return { formatClass: "shorts", durationSeconds, basis: "explicit_field" };
        }
        if (v === "long_form" || v === "longform" || v === "long") {
            return { formatClass: "long_form", durationSeconds, basis: "explicit_field" };
        }
    }
    if (fields.isShort === true || fields.isShorts === true) {
        return { formatClass: "shorts", durationSeconds, basis: "explicit_field" };
    }
    if (input.reference && /\/shorts\//i.test(input.reference)) {
        return { formatClass: "shorts", durationSeconds, basis: "shorts_url" };
    }
    if (durationSeconds !== null) {
        if (durationSeconds <= 60) {
            return { formatClass: "shorts", durationSeconds, basis: "duration" };
        }
        if (durationSeconds > 180) {
            return { formatClass: "long_form", durationSeconds, basis: "duration" };
        }
    }
    return { formatClass: "unknown", durationSeconds, basis: "unknown" };
}
