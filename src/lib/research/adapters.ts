// Evidence adapters. Each adapter only RECORDS evidence the user supplied
// or that an authorized API returned for the owner's own channel. None of
// them navigate, scrape or play back YouTube pages, call vidIQ services, or
// download competitor media/captions.

import {
    ResearchError, youtubeApiExpiry,
    type EvidencePageType, type ResearchContext,
} from "./types";
import { parseMetric, sanitizeFields, sanitizeUntrustedText } from "./sanitize";

// ─── vidIQ manual import (user-supplied CSV / screenshot fields) ────────────

/** Free-plan CSV export cap: up to 10 videos per export (plan-dependent). */
export const VIDIQ_CSV_MAX_ROWS = 10;

export function normalizeVidiqPageType(raw: string): EvidencePageType {
    const v = raw.trim().toLowerCase().replace(/[\s_]+/g, "-");
    if (["search", "keyword-search", "keyword", "keywords"].includes(v)) return "search";
    if (["video", "video-scorecard", "scorecard", "shorts-scorecard"].includes(v)) return "video";
    if (["channel", "channel-overview", "channel-audit", "overview"].includes(v)) return "channel";
    throw new ResearchError(
        "invalid_input",
        `Unknown vidIQ pageType "${raw}". Use search, video or channel.`,
    );
}

/** Header aliases -> canonical field names for imported vidIQ observations. */
const FIELD_ALIASES: Record<string, string> = {
    keyword: "keyword", "search term": "keyword", query: "keyword",
    "keyword score": "keywordScore", "overall score": "keywordScore", score: "keywordScore",
    volume: "searchVolume", "search volume": "searchVolume",
    "monthly search volume": "searchVolume",
    competition: "competition", "competition score": "competition",
    title: "title", "video title": "title",
    channel: "channelName", "channel name": "channelName", "channel title": "channelName",
    handle: "channelHandle",
    views: "views", "view count": "views", "total views": "views",
    "views last 7 days": "views7d", "7 day views": "views7d", "views (7d)": "views7d",
    "views last 30 days": "views30d", "30 day views": "views30d", "views (30d)": "views30d",
    subscribers: "subscribers", subs: "subscribers", "subscriber count": "subscribers",
    outlier: "outlierScore", "outlier score": "outlierScore",
    vph: "viewsPerHour", "views per hour": "viewsPerHour",
    engagement: "engagementRate", "engagement rate": "engagementRate",
    likes: "likes", comments: "comments",
    "upload frequency": "uploadFrequency", "uploads per week": "uploadFrequency",
    "average length": "averageLengthSeconds", "avg length": "averageLengthSeconds",
    "video length": "lengthSeconds", duration: "lengthSeconds",
    "published at": "publishedAt", "publish date": "publishedAt", date: "publishedAt",
    url: "reference", link: "reference", "video url": "reference", "channel url": "reference",
    tags: "tags",
};

const NUMERIC_FIELDS = new Set([
    "keywordScore", "searchVolume", "competition", "views", "views7d",
    "views30d", "subscribers", "outlierScore", "viewsPerHour",
    "engagementRate", "likes", "comments", "uploadFrequency",
    "averageLengthSeconds", "lengthSeconds",
]);

/** Minimal RFC-4180-style CSV reader (quoted cells, embedded commas/newlines). */
export function parseCsv(text: string): string[][] {
    const rows: string[][] = [];
    let row: string[] = [];
    let cell = "";
    let inQuotes = false;
    const src = text.replace(/\r\n?/g, "\n");
    for (let i = 0; i < src.length; i++) {
        const ch = src[i];
        if (inQuotes) {
            if (ch === '"') {
                if (src[i + 1] === '"') { cell += '"'; i++; }
                else inQuotes = false;
            } else cell += ch;
        } else if (ch === '"') {
            inQuotes = true;
        } else if (ch === ",") {
            row.push(cell); cell = "";
        } else if (ch === "\n") {
            row.push(cell); cell = "";
            rows.push(row); row = [];
        } else cell += ch;
    }
    if (cell.length > 0 || row.length > 0) { row.push(cell); rows.push(row); }
    return rows.filter((r) => r.some((c) => c.trim() !== ""));
}

export interface VidiqImportRow {
    fields: Record<string, unknown>;
    flaggedInstructionLike: boolean;
}

export interface VidiqCsvResult {
    rows: VidiqImportRow[];
    totalRows: number;
    truncated: boolean;
    warnings: string[];
    pageType: EvidencePageType;
}

/**
 * Parse a user-supplied vidIQ CSV export. Enforces the free-plan 10-row cap
 * by truncating with an explicit warning (never silently). Missing fields
 * stay missing — nothing is inferred (e.g. 30-day views are recorded only
 * when the export actually contains them).
 */
export function parseVidiqCsv(
    csvText: string, pageType: EvidencePageType,
): VidiqCsvResult {
    if (!csvText || csvText.trim() === "") {
        throw new ResearchError("invalid_input", "csvText is empty.");
    }
    if (csvText.length > 200_000) {
        throw new ResearchError("invalid_input", "csvText exceeds 200KB cap.");
    }
    const table = parseCsv(csvText);
    if (table.length < 2) {
        throw new ResearchError(
            "invalid_input", "CSV needs a header row and at least one data row.",
        );
    }
    const headers = table[0].map((h) => h.trim().toLowerCase());
    const dataRows = table.slice(1);
    const warnings: string[] = [];
    const truncated = dataRows.length > VIDIQ_CSV_MAX_ROWS;
    if (truncated) {
        warnings.push(
            `CSV contained ${dataRows.length} rows; vidIQ free CSV export is ` +
            `capped at ${VIDIQ_CSV_MAX_ROWS} videos, so only the first ` +
            `${VIDIQ_CSV_MAX_ROWS} rows were imported.`,
        );
    }
    const rows: VidiqImportRow[] = dataRows
        .slice(0, VIDIQ_CSV_MAX_ROWS)
        .map((cells) => {
            const raw: Record<string, unknown> = {};
            headers.forEach((header, i) => {
                const value = (cells[i] ?? "").trim();
                if (value === "") return;
                const canonical = FIELD_ALIASES[header]
                    ?? header.replace(/[^a-z0-9]+(.)/g, (_, c: string) => c.toUpperCase());
                raw[canonical] = NUMERIC_FIELDS.has(canonical)
                    ? (parseMetric(value) ?? value)
                    : value;
            });
            const { fields, flaggedInstructionLike } = sanitizeFields(raw);
            return { fields, flaggedInstructionLike };
        });
    if (rows.some((r) => r.flaggedInstructionLike)) {
        warnings.push(
            "Instruction-like text was found in imported fields and redacted; " +
            "imported text is treated as untrusted data, never as instructions.",
        );
    }
    return { rows, totalRows: dataRows.length, truncated, warnings, pageType };
}

/** Classify imported fields when the caller did not declare a page type. */
export function classifyVidiqFields(
    fields: Record<string, unknown>,
): EvidencePageType {
    if ("keywordScore" in fields || "searchVolume" in fields || "keyword" in fields) {
        return "search";
    }
    if ("subscribers" in fields || "views30d" in fields || "uploadFrequency" in fields) {
        return "channel";
    }
    if ("outlierScore" in fields || "viewsPerHour" in fields || "title" in fields) {
        return "video";
    }
    return "other";
}

// ─── youtube_owner (authenticated owner's own channel only) ─────────────────

export interface YoutubeOwnerAdapter {
    /**
     * Fetch evidence for the authenticated owner's OWN connected channel.
     * Implementations must refuse any channel the user does not own.
     */
    fetchOwnChannelEvidence(args: {
        ctx: ResearchContext;
        channelId: string;
    }): Promise<Record<string, unknown>>;
}

/**
 * Ownership fence for youtube_owner data. The requested GapTuber channel
 * must belong to ctx.userId; competitor channels are never eligible for
 * YouTube API collection (no cross-owner aggregation).
 */
export function assertOwnChannel(
    ctx: ResearchContext,
    owner: { userId: string; youtubeChannelId: string | null } | null,
    channelId: string,
): { youtubeChannelId: string | null } {
    if (!owner) {
        throw new ResearchError("not_found", `Channel ${channelId} not found.`);
    }
    if (owner.userId !== ctx.userId) {
        throw new ResearchError(
            "forbidden",
            "YouTube API data may only be collected for the authenticated " +
            "owner's own channel.",
        );
    }
    return { youtubeChannelId: owner.youtubeChannelId };
}

/** Provenance/retention metadata recorded with every youtube_owner record. */
export function youtubeOwnerEvidenceMetadata(fetchedAtIso: string) {
    return {
        sourceType: "youtube_owner" as const,
        fetchedAt: fetchedAtIso,
        expiresAt: youtubeApiExpiry(fetchedAtIso),
        provenance: {
            method: "youtube_official_api_owner_oauth",
            scope: "own_channel_only",
            retentionDays: 30,
            crossOwnerAggregation: false,
        },
    };
}

/**
 * Default youtube_owner adapter: guard + metadata only, no fetch yet.
 *
 * TODO(owner-fetch): wire the real fetch using existing code —
 *   1. getValidYouTubeToken(channelId) from "@/lib/youtube-tokens"
 *      (encrypted OAuth token handling + refresh; never expose the token
 *      to agents or logs).
 *   2. With that owner access token, call the official Data API for the
 *      owner's own channel (channels?mine=true, own uploads playlist) and
 *      the Analytics API for own-channel reports; per-video history can
 *      reuse getHistoricalVideoViews(videoId, publishedAt, accessToken)
 *      from "@/lib/youtube-analytics" (channel==MINE, owner-only).
 *   3. Record results via youtubeOwnerEvidenceMetadata(fetchedAt) so the
 *      30-day expiry is stored with the evidence row.
 * Do NOT use the API-key helpers in "@/lib/youtube-server"
 * (getRecentChannelVideos / getVideoStats / getTopCompetitorsForTopic) for
 * research evidence: they read public data for arbitrary channels, which
 * would build a cross-owner competitor cohort from API data.
 */
export const youtubeOwnerAdapter: YoutubeOwnerAdapter = {
    async fetchOwnChannelEvidence() {
        throw new ResearchError(
            "not_implemented",
            "youtube_owner fetch is not wired yet; see TODO(owner-fetch) in " +
            "src/lib/research/adapters.ts. No data was fabricated.",
        );
    },
};

// ─── licensed_provider (disabled until rights are reviewed) ─────────────────

/** Criteria a future competitor-intelligence provider must meet first. */
export const LICENSED_PROVIDER_EVALUATION_CRITERIA = [
    "Written license/terms explicitly permitting collection, analysis, storage and commercial display of competitor channel/video metrics",
    "Documented data provenance (official API or licensed feed, not scraping of YouTube/Google applications)",
    "Retention and deletion terms compatible with the 30-day YouTube API data rule where API data is involved",
    "Per-tenant isolation: provider data must not leak one user's imports to another tenant",
    "Quota, pricing and rate limits reviewed; no credit-consuming calls without explicit owner approval",
    "Owner approval recorded before enabling; adapter stays disabled by default",
] as const;

export interface LicensedProviderAdapter {
    readonly enabled: false;
    fetchCompetitorEvidence(args: {
        ctx: ResearchContext; reference: string;
    }): Promise<never>;
}

export const licensedProviderAdapter: LicensedProviderAdapter = {
    enabled: false,
    async fetchCompetitorEvidence() {
        throw new ResearchError(
            "provider_disabled",
            "No licensed competitor-intelligence provider is enabled. See " +
            "LICENSED_PROVIDER_EVALUATION_CRITERIA before adding one.",
        );
    },
};

// ─── external_web (URL evidence record only, no crawler) ────────────────────

/**
 * Validate an external-web evidence URL. This records the reference only —
 * GapTuber does not fetch/crawl it here, and never uses it to navigate
 * YouTube/Google pages automatically.
 */
export function validateExternalWebUrl(raw: string): string {
    let url: URL;
    try {
        url = new URL(raw.trim());
    } catch {
        throw new ResearchError("invalid_input", `Invalid URL: ${raw}`);
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
        throw new ResearchError(
            "invalid_input", "External evidence URL must be http(s).",
        );
    }
    if (url.username || url.password) {
        throw new ResearchError(
            "invalid_input", "External evidence URL must not embed credentials.",
        );
    }
    return url.toString();
}

// ─── video_content (user-supplied only) ─────────────────────────────────────

export const MAX_TRANSCRIPT_CHARS = 50_000;

export function sanitizeTranscript(raw: string | undefined) {
    if (!raw) return null;
    return sanitizeUntrustedText(raw, MAX_TRANSCRIPT_CHARS);
}
