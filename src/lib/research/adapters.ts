// Evidence adapters. Each adapter only RECORDS evidence the user supplied
// or that an authorized API returned for the owner's own channel. None of
// them navigate, scrape or play back YouTube pages, call vidIQ services, or
// download competitor media/captions.

import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import {
    ResearchError, youtubeApiExpiry,
    type ChannelOwnerInfo, type EvidencePageType, type EvidenceRecord,
    type ResearchContext,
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
//
// Capability label: CREDENTIAL-REQUIRED, real fetch implemented.
// The fetch below calls the official YouTube Data/Analytics APIs with the
// channel owner's own OAuth token (existing encrypted token handling via
// getValidYouTubeToken; scopes youtube.readonly + yt-analytics.readonly are
// already requested at connect time — see src/auth.ts). It refuses any
// channel the caller does not own BEFORE touching a token, verifies the
// API-returned channel id matches the connected channel, drops any video
// whose channelId is not the owner's, and never aggregates across owners.
// The access token is used only in the Authorization header and is never
// returned, stored in evidence, or logged. Results carry fetchedAt +
// expiresAt = fetchedAt + 30 days (API Services retention rule).
// The API-key helpers in "@/lib/youtube-server" (public data for arbitrary
// channels) must NOT be used here: that would build a cross-owner cohort.

export interface YoutubeOwnerFetchResult {
    capability: "credential_required";
    fields: Record<string, unknown>;
    metadata: ReturnType<typeof youtubeOwnerEvidenceMetadata>;
    warnings: string[];
}

export interface YoutubeOwnerAdapter {
    /**
     * Fetch evidence for the authenticated owner's OWN connected channel.
     * Implementations must refuse any channel the user does not own.
     * Throws ResearchError("forbidden") when no usable owner credential
     * exists (channel not connected / token expired) — callers should
     * surface "reconnect your channel", never fabricate a baseline.
     */
    fetchOwnChannelEvidence(args: {
        ctx: ResearchContext;
        channelId: string;
    }): Promise<YoutubeOwnerFetchResult>;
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
            capability: "credential_required",
        },
    };
}

export interface YoutubeOwnerAdapterDeps {
    /** Resolve GapTuber channel ownership (store.getChannelOwner). */
    getChannelOwner: (channelId: string) => Promise<ChannelOwnerInfo | null>;
    /**
     * Owner OAuth access token for this GapTuber channel. Production
     * default: getValidYouTubeToken (encrypted storage + refresh).
     * Must throw Error("NO_TOKEN" | "REFRESH_FAILED") when unusable.
     */
    getAccessToken: (
        channelId: string,
    ) => Promise<{ accessToken: string } | string>;
    fetchFn?: typeof fetch;
    now?: () => Date;
    /** Own uploads to include (default 25, hard cap 50). */
    maxVideos?: number;
    /** Analytics window in days (default 28). */
    analyticsDays?: number;
    /**
     * Per-video Day1/7/30 views via getHistoricalVideoViews
     * (channel==MINE, owner-only). Pass null to disable; default is the
     * real helper, applied to the 3 most recent uploads only.
     */
    historicalViews?: ((
        videoId: string, publishedAt: Date, accessToken: string,
    ) => Promise<unknown>) | null;
}

const YT_DATA_API = "https://www.googleapis.com/youtube/v3";
const YT_ANALYTICS_API = "https://youtubeanalytics.googleapis.com/v2/reports";

function numOrNull(v: unknown): number | null {
    const n = typeof v === "string" ? Number(v) : v;
    return typeof n === "number" && Number.isFinite(n) ? n : null;
}

export function createYoutubeOwnerAdapter(
    deps: YoutubeOwnerAdapterDeps,
): YoutubeOwnerAdapter {
    const fetchFn = deps.fetchFn ?? fetch;
    const now = deps.now ?? (() => new Date());
    const maxVideos = Math.min(Math.max(deps.maxVideos ?? 25, 1), 50);
    const analyticsDays = Math.min(Math.max(deps.analyticsDays ?? 28, 1), 365);

    async function apiGet(
        url: string, accessToken: string,
    ): Promise<Record<string, unknown>> {
        const res = await fetchFn(url, {
            headers: { Authorization: `Bearer ${accessToken}` },
        });
        if (!res.ok) {
            // Status only: never echo response bodies or the token.
            if (res.status === 401 || res.status === 403) {
                throw new ResearchError(
                    "forbidden",
                    `YouTube API refused the owner credential (HTTP ` +
                    `${res.status}). Reconnect the channel with YouTube ` +
                    `readonly + analytics scopes.`,
                );
            }
            throw new ResearchError(
                "invalid_state",
                `YouTube API request failed (HTTP ${res.status}).`,
            );
        }
        return (await res.json()) as Record<string, unknown>;
    }

    return {
        async fetchOwnChannelEvidence({ ctx, channelId }) {
            // Fence first: no token is touched for a non-owned channel.
            const owner = await deps.getChannelOwner(channelId);
            const { youtubeChannelId } = assertOwnChannel(ctx, owner, channelId);

            let accessToken: string;
            try {
                const tok = await deps.getAccessToken(channelId);
                accessToken = typeof tok === "string" ? tok : tok.accessToken;
            } catch (err) {
                const msg = err instanceof Error ? err.message : "";
                if (msg === "NO_TOKEN" || msg === "REFRESH_FAILED") {
                    throw new ResearchError(
                        "forbidden",
                        "No usable YouTube credential for this channel " +
                        `(${msg}). The owner must (re)connect the channel ` +
                        "in Settings; no baseline was fabricated.",
                    );
                }
                throw err;
            }
            if (!accessToken) {
                throw new ResearchError(
                    "forbidden", "Empty YouTube access token for channel.",
                );
            }

            const warnings: string[] = [];
            const fetchedAt = now().toISOString();

            // Own channel only: mine=true, never an arbitrary channel id.
            const channelRes = await apiGet(
                `${YT_DATA_API}/channels?part=snippet,statistics,contentDetails&mine=true`,
                accessToken,
            );
            const channelItems = Array.isArray(channelRes.items)
                ? channelRes.items as Record<string, unknown>[] : [];
            if (channelItems.length !== 1) {
                throw new ResearchError(
                    "invalid_state",
                    "YouTube API did not return exactly one own channel " +
                    "for this credential.",
                );
            }
            const ch = channelItems[0];
            const ownYoutubeId = typeof ch.id === "string" ? ch.id : null;
            if (!ownYoutubeId) {
                throw new ResearchError(
                    "invalid_state", "Own channel response had no channel id.",
                );
            }
            if (youtubeChannelId && youtubeChannelId !== ownYoutubeId) {
                // Credential belongs to a different channel than the one
                // connected in GapTuber: refuse rather than misattribute.
                throw new ResearchError(
                    "forbidden",
                    "YouTube credential resolves to a different channel " +
                    "than the connected channel; refusing to collect.",
                );
            }
            const snippet = (ch.snippet ?? {}) as Record<string, unknown>;
            const statistics = (ch.statistics ?? {}) as Record<string, unknown>;
            const contentDetails =
                (ch.contentDetails ?? {}) as Record<string, unknown>;
            const related = (contentDetails.relatedPlaylists ?? {}) as
                Record<string, unknown>;
            const uploadsPlaylist = typeof related.uploads === "string"
                ? related.uploads : null;

            // Own uploads via the channel's uploads playlist.
            const videos: Record<string, unknown>[] = [];
            if (uploadsPlaylist) {
                const pl = await apiGet(
                    `${YT_DATA_API}/playlistItems?part=contentDetails` +
                    `&playlistId=${encodeURIComponent(uploadsPlaylist)}` +
                    `&maxResults=${maxVideos}`,
                    accessToken,
                );
                const plItems = Array.isArray(pl.items)
                    ? pl.items as Record<string, unknown>[] : [];
                const videoIds = plItems
                    .map((i) => (i.contentDetails as
                        Record<string, unknown> | undefined)?.videoId)
                    .filter((v): v is string => typeof v === "string")
                    .slice(0, maxVideos);
                if (videoIds.length > 0) {
                    const vres = await apiGet(
                        `${YT_DATA_API}/videos?part=snippet,statistics,contentDetails` +
                        `&id=${videoIds.map(encodeURIComponent).join(",")}`,
                        accessToken,
                    );
                    const vItems = Array.isArray(vres.items)
                        ? vres.items as Record<string, unknown>[] : [];
                    for (const v of vItems) {
                        const vs = (v.snippet ?? {}) as Record<string, unknown>;
                        if (vs.channelId !== ownYoutubeId) {
                            warnings.push(
                                "Dropped a video whose channelId is not " +
                                "the owner's (cross-owner fence).",
                            );
                            continue;
                        }
                        const vStats =
                            (v.statistics ?? {}) as Record<string, unknown>;
                        const vCd =
                            (v.contentDetails ?? {}) as Record<string, unknown>;
                        videos.push({
                            videoId: v.id,
                            title: sanitizeUntrustedText(vs.title, 300).text,
                            publishedAt: vs.publishedAt ?? null,
                            duration: vCd.duration ?? null,
                            viewCount: numOrNull(vStats.viewCount),
                            likeCount: numOrNull(vStats.likeCount),
                            commentCount: numOrNull(vStats.commentCount),
                        });
                    }
                }
            } else {
                warnings.push("No uploads playlist in own-channel response.");
            }

            // Own-channel Analytics summary (channel==MINE). A scope or
            // permission failure degrades to a labelled partial result,
            // never to invented numbers.
            let analytics: Record<string, unknown> | null = null;
            try {
                const end = now();
                const start = new Date(
                    end.getTime() - analyticsDays * 24 * 60 * 60 * 1000,
                );
                const isoDay = (d: Date) => d.toISOString().slice(0, 10);
                const ares = await apiGet(
                    `${YT_ANALYTICS_API}?ids=channel==MINE` +
                    `&startDate=${isoDay(start)}&endDate=${isoDay(end)}` +
                    "&metrics=views,estimatedMinutesWatched," +
                    "averageViewDuration,subscribersGained,subscribersLost",
                    accessToken,
                );
                const headers = Array.isArray(ares.columnHeaders)
                    ? ares.columnHeaders as Record<string, unknown>[] : [];
                const rows = Array.isArray(ares.rows)
                    ? ares.rows as unknown[][] : [];
                analytics = { windowDays: analyticsDays, metrics: {} };
                const metrics = analytics.metrics as Record<string, unknown>;
                headers.forEach((h, i) => {
                    if (typeof h.name === "string") {
                        metrics[h.name] = rows[0]?.[i] ?? null;
                    }
                });
            } catch (err) {
                warnings.push(
                    "Own-channel Analytics unavailable (" +
                    (err instanceof ResearchError ? err.message : "error") +
                    "); Data API fields only.",
                );
            }

            // Day1/7/30 history for the 3 most recent own uploads.
            const historical = deps.historicalViews === undefined
                ? async (videoId: string, publishedAt: Date, tok: string) => {
                    const mod = await import("../youtube-analytics");
                    return mod.getHistoricalVideoViews(videoId, publishedAt, tok);
                }
                : deps.historicalViews;
            if (historical) {
                for (const v of videos.slice(0, 3)) {
                    if (typeof v.videoId !== "string"
                        || typeof v.publishedAt !== "string") continue;
                    try {
                        v.historicalViews = await historical(
                            v.videoId, new Date(v.publishedAt), accessToken,
                        );
                    } catch {
                        warnings.push(
                            `Historical views unavailable for video ${v.videoId}.`,
                        );
                    }
                }
            }

            return {
                capability: "credential_required",
                fields: {
                    channel: {
                        youtubeChannelId: ownYoutubeId,
                        title: sanitizeUntrustedText(snippet.title, 200).text,
                        handle: typeof snippet.customUrl === "string"
                            ? snippet.customUrl : null,
                        publishedAt: snippet.publishedAt ?? null,
                        subscriberCount: numOrNull(statistics.subscriberCount),
                        videoCount: numOrNull(statistics.videoCount),
                        viewCount: numOrNull(statistics.viewCount),
                    },
                    videos,
                    analytics,
                },
                metadata: youtubeOwnerEvidenceMetadata(fetchedAt),
                warnings,
            };
        },
    };
}

/**
 * Production youtube_owner adapter. All credential/DB access is lazy
 * (dynamic import) so importing this module in tests needs no env/DB.
 * Wired into the service as the default `youtubeOwnerAdapter` option:
 * service.syncOwnerChannel (MCP research_sync_owner_channel) calls it
 * for run.channelId, persists youtubeOwnerEvidenceRecord(...), and
 * surfaces ResearchError("forbidden") as a run blocker.
 */
export const youtubeOwnerAdapter: YoutubeOwnerAdapter =
    createYoutubeOwnerAdapter({
        getChannelOwner: async (channelId) => {
            const mod = await import("./store-drizzle");
            return mod.createDrizzleResearchStore().getChannelOwner(channelId);
        },
        getAccessToken: async (channelId) => {
            const mod = await import("../youtube-tokens");
            return mod.getValidYouTubeToken(channelId);
        },
    });

/** Build the evidence row for a youtube_owner fetch (30-day expiry kept). */
export function youtubeOwnerEvidenceRecord(args: {
    id: string;
    runId: string;
    userId: string;
    channelId: string;
    result: YoutubeOwnerFetchResult;
}): EvidenceRecord {
    const { metadata } = args.result;
    return {
        id: args.id,
        runId: args.runId,
        userId: args.userId,
        sourceType: "youtube_owner",
        pageType: "channel",
        reference: args.channelId,
        provenance: { ...metadata.provenance, warnings: args.result.warnings },
        observedAt: metadata.fetchedAt,
        fetchedAt: metadata.fetchedAt,
        expiresAt: metadata.expiresAt,
        confidence: "high",
        isPrivate: true,
        rawRef: null,
        sanitizedFields: args.result.fields,
        createdAt: metadata.fetchedAt,
    };
}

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

// ─── external_web (user-supplied URL fetch with SSRF guards) ────────────────
//
// Decision: REAL fetch of URLs the user explicitly supplies, not
// manual-input-only and not a crawler/search provider. Justification: the
// issue allows documented/authorized public external sources for niche
// context with attribution; a fetch of one user-named article is that,
// while discovery/search stays manual (no search provider is integrated,
// and nothing here discovers URLs). Hard limits keep it from becoming a
// crawler or an SSRF oracle:
//   - http(s) only, standard ports only, no embedded credentials
//   - YouTube/Google/vidIQ hosts are refused outright (compliance fence:
//     this must never become a YouTube/Google page fetcher)
//   - hostname must resolve (all A/AAAA answers) to public IPs only:
//     loopback/private/link-local/CGNAT/reserved/metadata addresses and
//     *.local/*.internal/localhost names are blocked, re-checked on
//     every redirect hop (max 3)
//   - 8s timeout, 512KB body cap, text content-types only, no cookies or
//     auth headers sent, identifying User-Agent
// Residual risk (documented, not hidden): DNS is checked then the fetch
// re-resolves, so a hostile authoritative server could rebind between
// check and connect (TOCTOU). Pinning the validated IP would need a
// custom dispatcher with SNI/Host handling; until then treat fetched
// text as untrusted data (it is sanitized as such) and do not run this
// fetcher with network reachability to anything sensitive.

export const EXTERNAL_WEB_MAX_BYTES = 512_000;
export const EXTERNAL_WEB_TIMEOUT_MS = 8_000;
export const EXTERNAL_WEB_MAX_REDIRECTS = 3;

const BLOCKED_EXTERNAL_HOSTS = [
    "youtube.com", "youtu.be", "youtube-nocookie.com",
    "google.com", "googleapis.com", "googleusercontent.com",
    "vidiq.com",
];

function isBlockedExternalHost(hostname: string): boolean {
    const host = hostname.toLowerCase().replace(/\.$/, "");
    if (host === "localhost" || host.endsWith(".localhost")
        || host.endsWith(".local") || host.endsWith(".internal")) {
        return true;
    }
    return BLOCKED_EXTERNAL_HOSTS.some(
        (b) => host === b || host.endsWith(`.${b}`),
    );
}

/** True for loopback/private/link-local/CGNAT/reserved/metadata IPs. */
export function isBlockedIp(address: string): boolean {
    const kind = isIP(address);
    if (kind === 4) {
        const [a, b] = address.split(".").map(Number);
        return a === 0 || a === 10 || a === 127
            || (a === 169 && b === 254) // link-local incl. cloud metadata
            || (a === 172 && b >= 16 && b <= 31)
            || (a === 192 && b === 168)
            || (a === 192 && b === 0) // 192.0.0.0/24 + TEST-NET-1 via 192.0.2
            || (a === 198 && (b === 18 || b === 19 || b === 51))
            || (a === 203 && b === 0)
            || (a === 100 && b >= 64 && b <= 127) // CGNAT 100.64/10
            || a >= 224; // multicast + reserved + broadcast
    }
    if (kind === 6) {
        const v6 = address.toLowerCase().split("%")[0];
        if (v6 === "::" || v6 === "::1") return true;
        if (v6.startsWith("fe8") || v6.startsWith("fe9")
            || v6.startsWith("fea") || v6.startsWith("feb")) return true;
        if (v6.startsWith("fc") || v6.startsWith("fd")) return true; // ULA
        if (v6.startsWith("ff")) return true; // multicast
        const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(v6);
        if (mapped) return isBlockedIp(mapped[1]);
        return false;
    }
    return true; // unparseable: fail closed
}

/**
 * Validate an external-web evidence URL (syntax + host fences; DNS is
 * checked at fetch time by fetchExternalWebEvidence). Recording a URL
 * never fetches it; fetching only happens for an explicit user request.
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
    if (url.port && url.port !== "80" && url.port !== "443") {
        throw new ResearchError(
            "invalid_input",
            "External evidence URL must use a standard port (80/443).",
        );
    }
    const host = url.hostname.replace(/^\[|\]$/g, "");
    if (isBlockedExternalHost(host)) {
        throw new ResearchError(
            "invalid_input",
            `Host ${host} is not fetchable as external_web evidence ` +
            "(YouTube/Google/vidIQ and local names are fenced off).",
        );
    }
    if (isIP(host) && isBlockedIp(host)) {
        throw new ResearchError(
            "invalid_input",
            "External evidence URL must not point at a private/reserved IP.",
        );
    }
    return url.toString();
}

export interface ExternalWebFetchResult {
    capability: "working";
    url: string;
    finalUrl: string;
    status: number;
    contentType: string;
    title: string | null;
    /** Sanitized plain-text excerpt (untrusted data, never instructions). */
    excerpt: string;
    bytesRead: number;
    truncated: boolean;
    redirects: number;
    fetchedAt: string;
    provenance: Record<string, unknown>;
}

export interface ExternalWebDeps {
    fetchFn?: typeof fetch;
    lookupFn?: (
        hostname: string,
    ) => Promise<{ address: string; family: number }[]>;
    now?: () => Date;
    maxBytes?: number;
    timeoutMs?: number;
    maxRedirects?: number;
}

const ALLOWED_CONTENT_TYPES = [
    "text/html", "text/plain", "application/xhtml+xml", "application/json",
];

async function assertResolvesPublic(
    url: URL,
    lookupFn: NonNullable<ExternalWebDeps["lookupFn"]>,
): Promise<void> {
    const host = url.hostname.replace(/^\[|\]$/g, "");
    if (isIP(host)) {
        if (isBlockedIp(host)) {
            throw new ResearchError(
                "invalid_input", `Refusing non-public IP ${host}.`,
            );
        }
        return;
    }
    let answers: { address: string; family: number }[];
    try {
        answers = await lookupFn(host);
    } catch {
        throw new ResearchError(
            "invalid_input", `Could not resolve host ${host}.`,
        );
    }
    if (answers.length === 0 || answers.some((a) => isBlockedIp(a.address))) {
        throw new ResearchError(
            "invalid_input",
            `Host ${host} resolves to a non-public address; refusing fetch.`,
        );
    }
}

function htmlToText(html: string): { title: string | null; text: string } {
    const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
    const decode = (t: string) => t
        .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
        .replace(/&nbsp;/g, " ");
    const text = decode(html
        .replace(/<script[\s\S]*?<\/script>/gi, " ")
        .replace(/<style[\s\S]*?<\/style>/gi, " ")
        .replace(/<[^>]+>/g, " "))
        .replace(/\s+/g, " ").trim();
    return {
        title: titleMatch
            ? sanitizeUntrustedText(decode(titleMatch[1]).trim(), 300).text
                || null
            : null,
        text,
    };
}

/** Injectable external_web fetcher shape (service option / test mock). */
export type ExternalWebFetcher = (
    url: string,
) => Promise<ExternalWebFetchResult>;

/**
 * Fetch ONE user-supplied external URL as evidence. Never discovers URLs,
 * never follows more than maxRedirects hops, never sends cookies/auth.
 * Wired into the service as the default `externalWebFetcher` option:
 * service.addExternalEvidence (MCP research_add_external_evidence) is
 * the only caller, with an explicit user-supplied URL; competitor
 * references recorded via addCompetitor are never auto-fetched.
 */
export async function fetchExternalWebEvidence(
    rawUrl: string, deps: ExternalWebDeps = {},
): Promise<ExternalWebFetchResult> {
    const fetchFn = deps.fetchFn ?? fetch;
    const lookupFn = deps.lookupFn
        ?? ((host: string) => dnsLookup(host, { all: true, verbatim: true }));
    const now = deps.now ?? (() => new Date());
    const maxBytes = deps.maxBytes ?? EXTERNAL_WEB_MAX_BYTES;
    const timeoutMs = deps.timeoutMs ?? EXTERNAL_WEB_TIMEOUT_MS;
    const maxRedirects = deps.maxRedirects ?? EXTERNAL_WEB_MAX_REDIRECTS;

    let url = new URL(validateExternalWebUrl(rawUrl));
    let redirects = 0;
    for (;;) {
        await assertResolvesPublic(url, lookupFn);
        let res: Response;
        try {
            res = await fetchFn(url.toString(), {
                redirect: "manual",
                signal: AbortSignal.timeout(timeoutMs),
                headers: {
                    "user-agent":
                        "GapTuberResearch/1.0 (+user-supplied evidence fetch)",
                    accept: ALLOWED_CONTENT_TYPES.join(", "),
                },
            });
        } catch (err) {
            throw new ResearchError(
                "invalid_state",
                `External fetch failed for ${url.hostname}: ` +
                (err instanceof Error && err.name === "TimeoutError"
                    ? `timed out after ${timeoutMs}ms`
                    : "network error"),
            );
        }
        if (res.status >= 300 && res.status < 400) {
            const location = res.headers.get("location");
            if (!location || redirects >= maxRedirects) {
                throw new ResearchError(
                    "invalid_state",
                    `External fetch: redirect limit (${maxRedirects}) ` +
                    "exceeded or missing Location.",
                );
            }
            // Re-validate the hop from scratch (host fence + DNS).
            url = new URL(validateExternalWebUrl(
                new URL(location, url).toString(),
            ));
            redirects++;
            continue;
        }
        if (!res.ok) {
            throw new ResearchError(
                "invalid_state",
                `External fetch returned HTTP ${res.status} for ${url.hostname}.`,
            );
        }
        const contentType = (res.headers.get("content-type") ?? "")
            .split(";")[0].trim().toLowerCase();
        if (!ALLOWED_CONTENT_TYPES.includes(contentType)) {
            throw new ResearchError(
                "invalid_input",
                `Unsupported content-type "${contentType || "none"}"; ` +
                "only text articles are fetched as evidence.",
            );
        }
        let body = "";
        let bytesRead = 0;
        let truncated = false;
        if (res.body) {
            const reader = res.body.getReader();
            const chunks: Uint8Array[] = [];
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                bytesRead += value.byteLength;
                if (bytesRead > maxBytes) {
                    truncated = true;
                    chunks.push(value.slice(0, value.byteLength
                        - (bytesRead - maxBytes)));
                    bytesRead = maxBytes;
                    await reader.cancel().catch(() => {});
                    break;
                }
                chunks.push(value);
            }
            body = new TextDecoder().decode(
                Buffer.concat(chunks.map((c) => Buffer.from(c))),
            );
        } else {
            body = (await res.text()).slice(0, maxBytes);
            bytesRead = body.length;
            truncated = body.length >= maxBytes;
        }
        const { title, text } = contentType === "text/plain"
            || contentType === "application/json"
            ? { title: null, text: body.replace(/\s+/g, " ").trim() }
            : htmlToText(body);
        const fetchedAt = now().toISOString();
        return {
            capability: "working",
            url: validateExternalWebUrl(rawUrl),
            finalUrl: url.toString(),
            status: res.status,
            contentType,
            title,
            excerpt: sanitizeUntrustedText(text, 4000).text,
            bytesRead,
            truncated,
            redirects,
            fetchedAt,
            provenance: {
                method: "user_supplied_url_fetch",
                ssrfGuards: [
                    "http(s)+standard-ports only",
                    "youtube/google/vidiq/local host fence",
                    "all DNS answers must be public IPs, rechecked per redirect",
                    `${timeoutMs}ms timeout, ${maxBytes} byte cap, text types only`,
                    "no cookies/auth headers sent",
                ],
                dnsRebindingResidualRisk:
                    "DNS checked before fetch; fetch re-resolves (TOCTOU). " +
                    "Fetched text is untrusted data.",
                fetchedAt,
            },
        };
    }
}

// ─── video_content (user-supplied only) ─────────────────────────────────────

export const MAX_TRANSCRIPT_CHARS = 50_000;

export function sanitizeTranscript(raw: string | undefined) {
    if (!raw) return null;
    return sanitizeUntrustedText(raw, MAX_TRANSCRIPT_CHARS);
}
