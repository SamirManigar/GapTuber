// Deterministic research workflow scaffolding. Everything here is derived
// only from run inputs and recorded evidence: observations (directly in the
// evidence) are labelled separately from interpretations (inferred), missing
// metrics stay missing, and no view counts are ever inferred across time
// windows (e.g. 30-day views are never derived from lifetime views).

import {
    CONTENT_MODE_QUESTION,
    type CompetitorRecord, type ContentMode, type EvidenceRecord,
    type NicheCandidateRecord, type ResearchRunRecord,
    type VideoFormatClass, type VideoSampleRecord,
} from "./types";
import { sanitizeUntrustedText } from "./sanitize";

const STOPWORDS = new Set([
    "the", "a", "an", "and", "or", "for", "to", "of", "in", "on", "with",
    "how", "why", "what", "my", "your", "i", "we", "channel", "videos",
    "video", "youtube", "make", "making", "grow", "growth", "audience",
]);

export function keywordsFrom(text: string, limit = 8): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const word of text.toLowerCase().replace(/[^a-z0-9\s-]/g, " ").split(/\s+/)) {
        if (word.length < 3 || STOPWORDS.has(word) || seen.has(word)) continue;
        seen.add(word);
        out.push(word);
        if (out.length >= limit) break;
    }
    return out;
}

/** Evidence fields may be a single record or { rows: [...] } from a CSV. */
export function evidenceFieldRows(
    e: EvidenceRecord,
): Record<string, unknown>[] {
    const rows = e.sanitizedFields.rows;
    if (Array.isArray(rows)) {
        return rows.filter(
            (r): r is Record<string, unknown> =>
                typeof r === "object" && r !== null,
        );
    }
    return [e.sanitizedFields];
}

// ─── Content-mode cohorts ───────────────────────────────────────────────────
// Shorts and long-form are separate cohorts with separate baselines.
// Raw Shorts views/VPH are never compared against long-form performance.
// "unknown" samples are counted and reported, but excluded from every
// format baseline until classified from duration/import fields.

export interface FormatCohorts {
    shorts: VideoSampleRecord[];
    long_form: VideoSampleRecord[];
    unknown: VideoSampleRecord[];
    /** Classified samples inside the run's contentMode. */
    inCohort: VideoSampleRecord[];
    /** Classified samples outside a single-format mode (excluded). */
    excludedByMode: VideoSampleRecord[];
}

export function splitCohorts(
    contentMode: ContentMode | null, samples: VideoSampleRecord[],
): FormatCohorts {
    const shorts = samples.filter((s) => s.formatClass === "shorts");
    const long_form = samples.filter((s) => s.formatClass === "long_form");
    const unknown = samples.filter(
        (s) => s.formatClass !== "shorts" && s.formatClass !== "long_form",
    );
    const inCohort = contentMode === "shorts" ? shorts
        : contentMode === "long_form" ? long_form
        : [...shorts, ...long_form]; // both, or pending clarification
    const excludedByMode = contentMode === "shorts" ? long_form
        : contentMode === "long_form" ? shorts : [];
    return { shorts, long_form, unknown, inCohort, excludedByMode };
}

export function formatCounts(samples: VideoSampleRecord[]): Record<VideoFormatClass, number> {
    const c = splitCohorts(null, samples);
    return {
        shorts: c.shorts.length,
        long_form: c.long_form.length,
        unknown: c.unknown.length,
    };
}

function titleCase(s: string): string {
    return s.replace(/\b\w/g, (c) => c.toUpperCase());
}

export interface NicheTreeInput {
    run: ResearchRunRecord;
    seed?: string;
    evidence: EvidenceRecord[];
    newId: () => string;
    nowIso: string;
}

/**
 * Broad -> sub -> hyper niche scaffolding. Sub-niches seeded from imported
 * keyword evidence are labelled observations; combinations generated from
 * run inputs alone are interpretations until evidence supports them.
 */
export function buildNicheTree(input: NicheTreeInput): NicheCandidateRecord[] {
    const { run, evidence, newId, nowIso } = input;
    const rows: NicheCandidateRecord[] = [];
    const base = {
        runId: run.id, userId: run.userId, createdAt: nowIso,
    };

    const broadTitle = titleCase(
        sanitizeUntrustedText(input.seed || run.goal, 120).text || run.format,
    );
    const broad: NicheCandidateRecord = {
        ...base, id: newId(), parentId: null, level: "broad",
        title: broadTitle,
        rationale: `Broad niche from run goal for ${run.audience} ` +
            `(${run.language}, ${run.regions.join("/") || "global"}, ${run.format}).`,
        label: "interpretation", evidenceIds: [], score: null,
    };
    rows.push(broad);

    // Keyword evidence (vidIQ search imports) -> observed sub-niches.
    const subTitles = new Map<string, { evidenceIds: string[]; score: number | null }>();
    for (const e of evidence) {
        if (e.pageType !== "search") continue;
        for (const row of evidenceFieldRows(e)) {
            if (typeof row.keyword !== "string" || !row.keyword) continue;
            const entry = subTitles.get(row.keyword)
                ?? { evidenceIds: [], score: null };
            if (!entry.evidenceIds.includes(e.id)) entry.evidenceIds.push(e.id);
            if (typeof row.keywordScore === "number") entry.score = row.keywordScore;
            subTitles.set(row.keyword, entry);
        }
    }
    // Fall back to goal/audience keywords when no keyword evidence exists.
    if (subTitles.size === 0) {
        for (const kw of keywordsFrom(`${run.goal} ${run.audience}`, 5)) {
            subTitles.set(`${kw} ${run.format}`.trim(), { evidenceIds: [], score: null });
        }
    }

    const region = run.regions[0];
    for (const [title, meta] of [...subTitles.entries()].slice(0, 6)) {
        const observed = meta.evidenceIds.length > 0;
        const sub: NicheCandidateRecord = {
            ...base, id: newId(), parentId: broad.id, level: "sub",
            title: titleCase(title),
            rationale: observed
                ? "Keyword observed in user-imported vidIQ search evidence."
                : "Derived from run inputs; no keyword evidence imported yet.",
            label: observed ? "observation" : "interpretation",
            evidenceIds: meta.evidenceIds, score: meta.score,
        };
        rows.push(sub);
        const hyperTitle = [
            titleCase(title), "for", titleCase(run.audience),
            region ? `(${region}, ${run.language})` : `(${run.language})`,
        ].join(" ");
        rows.push({
            ...base, id: newId(), parentId: sub.id, level: "hyper",
            title: hyperTitle,
            rationale: `Hyper-specific positioning: ${run.format} format, ` +
                `${run.audience} audience. Validate against competitor ` +
                "evidence before committing.",
            label: "interpretation", evidenceIds: meta.evidenceIds,
            score: meta.score,
        });
    }
    return rows;
}

// ─── Sample plan ────────────────────────────────────────────────────────────

export const SAMPLE_TARGETS = {
    minChannels: 20,
    maxChannels: 30,
    maxVideosPerChannel: 10,
    candidateVideoRange: [200, 300] as const,
    deepReviewTarget: 100,
};

export interface ChannelSampleActual {
    competitorId: string;
    reference: string;
    /** Latest-rows target for this channel (free export cap). */
    targetRows: number;
    actualRows: number;
    byFormat: Record<VideoFormatClass, number>;
}

export interface SamplePlan {
    targets: typeof SAMPLE_TARGETS;
    contentMode: ContentMode | null;
    needsClarification: boolean;
    clarificationQuestion: string | null;
    current: {
        channels: number;
        candidateVideos: number;
        /** Classified samples inside the run's contentMode cohort. */
        cohortVideos: number;
        unknownFormatVideos: number;
        excludedByModeVideos: number;
        byFormat: Record<VideoFormatClass, number>;
        deepReviewableVideos: number;
        channelsWithObserved30dViews: number;
        channelsWithOutlierOrVph: number;
    };
    /**
     * Target vs actual, e.g. 24 channels × 10 latest rows = 240
     * candidates, then actual Shorts/long-form/unknown after
     * classification, overall and per channel.
     */
    targetVsActual: {
        channelsTarget: readonly [number, number];
        channelsActual: number;
        rowsPerChannelTarget: number;
        candidateTarget: number;
        candidateActual: number;
        byFormat: Record<VideoFormatClass, number>;
        byChannel: ChannelSampleActual[];
        unassignedRows: number;
    };
    shortfalls: {
        channelsNeeded: number;
        candidateVideosNeeded: number;
        deepReviewNeeded: number;
    };
    stratification: Record<string, number>;
    missingEvidence: string[];
    notes: string[];
}

function numField(
    fields: Record<string, unknown>, key: string,
): number | null {
    const v = fields[key];
    return typeof v === "number" && Number.isFinite(v) ? v : null;
}

export function buildSamplePlan(args: {
    run: ResearchRunRecord;
    competitors: CompetitorRecord[];
    samples: VideoSampleRecord[];
    evidence: EvidenceRecord[];
}): SamplePlan {
    const { run, competitors, samples, evidence } = args;
    const channels = competitors.length;
    const cohorts = splitCohorts(run.contentMode, samples);
    const byFormat = formatCounts(samples);
    const deepReviewable = cohorts.inCohort.filter(
        (s) => s.reviewLevel === "transcript_supplied" || s.reviewLevel === "notes_only",
    ).length;

    // 30-day views count ONLY where a source actually reported that window.
    const channelsWith30d = new Set<string>();
    for (const c of competitors) {
        if (numField(c.fields, "views30d") !== null) channelsWith30d.add(c.id);
    }
    for (const e of evidence) {
        if (e.pageType !== "channel") continue;
        for (const row of evidenceFieldRows(e)) {
            if (numField(row, "views30d") === null) continue;
            const name = row.channelName ?? row.channelHandle;
            if (typeof name !== "string") continue;
            // Avoid double-counting a channel already counted via its
            // competitor record (reference = handle or name).
            const match = competitors.find(
                (c) => c.reference === name
                    || c.fields.channelName === name
                    || c.fields.channelHandle === name,
            );
            channelsWith30d.add(match ? match.id : name);
        }
    }
    const outlierChannels = new Set<string>();
    for (const s of samples) {
        if ((numField(s.fields, "outlierScore") !== null
            || numField(s.fields, "viewsPerHour") !== null) && s.competitorId) {
            outlierChannels.add(s.competitorId);
        }
    }

    const stratification: Record<string, number> = {
        under_10k_subs: 0, "10k_100k_subs": 0, "100k_1m_subs": 0,
        over_1m_subs: 0, unknown_size: 0,
    };
    for (const c of competitors) {
        const subs = numField(c.fields, "subscribers");
        if (subs === null) stratification.unknown_size++;
        else if (subs < 10_000) stratification.under_10k_subs++;
        else if (subs < 100_000) stratification["10k_100k_subs"]++;
        else if (subs < 1_000_000) stratification["100k_1m_subs"]++;
        else stratification.over_1m_subs++;
    }

    const missingEvidence: string[] = [];
    if (run.clarificationNeeded || run.contentMode === null) {
        missingEvidence.push(CONTENT_MODE_QUESTION);
    }
    if (cohorts.unknown.length > 0) {
        missingEvidence.push(
            `${cohorts.unknown.length} sampled videos have unknown format ` +
            "(no duration/format field observed); they are excluded from " +
            "format baselines until classified. Import duration to classify.",
        );
    }
    if (cohorts.excludedByMode.length > 0) {
        missingEvidence.push(
            `${cohorts.excludedByMode.length} sampled videos are outside this ` +
            `run's ${run.contentMode} cohort and are excluded from analysis.`,
        );
    }
    if (channels < SAMPLE_TARGETS.minChannels) {
        missingEvidence.push(
            `${SAMPLE_TARGETS.minChannels - channels} more competitor channels ` +
            `needed to reach the ${SAMPLE_TARGETS.minChannels}-${SAMPLE_TARGETS.maxChannels} channel target.`,
        );
    }
    if (samples.length < SAMPLE_TARGETS.candidateVideoRange[0]) {
        missingEvidence.push(
            `Candidate video references: ${samples.length} recorded, target ` +
            `${SAMPLE_TARGETS.candidateVideoRange[0]}-${SAMPLE_TARGETS.candidateVideoRange[1]} ` +
            `(up to ${SAMPLE_TARGETS.maxVideosPerChannel} per channel).`,
        );
    }
    if (deepReviewable < SAMPLE_TARGETS.deepReviewTarget) {
        missingEvidence.push(
            `Deep-reviewable samples (transcript/notes supplied): ${deepReviewable}, ` +
            `target ${SAMPLE_TARGETS.deepReviewTarget}. Metadata-only samples are ` +
            "not counted as watched.",
        );
    }
    if (channels > 0 && channelsWith30d.size < channels) {
        missingEvidence.push(
            `Observed 30-day views available for ${channelsWith30d.size}/${channels} ` +
            "channels. A 100k-views-in-30-days filter can only be applied to " +
            "those; 30-day views are never inferred from lifetime views.",
        );
    }
    if (stratification.unknown_size > 0) {
        missingEvidence.push(
            `${stratification.unknown_size} channels have no observed subscriber ` +
            "count, so size stratification is incomplete.",
        );
    }

    const byChannel: ChannelSampleActual[] = competitors.map((c) => {
        const mine = samples.filter((s) => s.competitorId === c.id);
        return {
            competitorId: c.id,
            reference: c.reference,
            targetRows: SAMPLE_TARGETS.maxVideosPerChannel,
            actualRows: mine.length,
            byFormat: formatCounts(mine),
        };
    });

    return {
        targets: SAMPLE_TARGETS,
        contentMode: run.contentMode,
        needsClarification: run.clarificationNeeded,
        clarificationQuestion: run.clarificationNeeded
            ? CONTENT_MODE_QUESTION : null,
        current: {
            channels,
            candidateVideos: samples.length,
            cohortVideos: cohorts.inCohort.length,
            unknownFormatVideos: cohorts.unknown.length,
            excludedByModeVideos: cohorts.excludedByMode.length,
            byFormat,
            deepReviewableVideos: deepReviewable,
            channelsWithObserved30dViews: channelsWith30d.size,
            channelsWithOutlierOrVph: outlierChannels.size,
        },
        targetVsActual: {
            channelsTarget: [SAMPLE_TARGETS.minChannels, SAMPLE_TARGETS.maxChannels],
            channelsActual: channels,
            rowsPerChannelTarget: SAMPLE_TARGETS.maxVideosPerChannel,
            // e.g. 24 channels × 10 latest rows = 240 candidate rows.
            candidateTarget: channels * SAMPLE_TARGETS.maxVideosPerChannel,
            candidateActual: samples.length,
            byFormat,
            byChannel,
            unassignedRows: samples.filter((s) => !s.competitorId).length,
        },
        shortfalls: {
            channelsNeeded: Math.max(0, SAMPLE_TARGETS.minChannels - channels),
            candidateVideosNeeded: Math.max(
                0, SAMPLE_TARGETS.candidateVideoRange[0] - samples.length,
            ),
            deepReviewNeeded: Math.max(
                0, SAMPLE_TARGETS.deepReviewTarget - deepReviewable,
            ),
        },
        stratification,
        missingEvidence,
        notes: [
            "Separate long-form, Shorts and other formats; do not mix incompatible cohorts.",
            "Compare each video against its own channel baseline (Outlier/VPH) where observed, not raw views alone.",
            "Sample counts report actual recorded evidence only; nothing here claims videos were watched.",
        ],
    };
}

// ─── Analysis ───────────────────────────────────────────────────────────────

function median(values: number[]): number | null {
    if (values.length === 0) return null;
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export interface CohortAnalysis {
    format: "shorts" | "long_form";
    sampleCount: number;
    evidenceStrength: "low" | "medium" | "high";
    topicClusters: { keyword: string; sampleCount: number; sampleIds: string[] }[];
    titlePatterns: {
        averageTitleLength: number | null;
        withNumbers: number; withQuestions: number; sampledTitles: number;
    };
    /** This format's own baseline; never compared raw across formats. */
    baseline: {
        medianOutlierScore: number | null;
        medianViewsPerHour: number | null;
        medianEngagementRate: number | null;
        samplesWithOutlier: number;
        samplesWithVph: number;
    };
}

export interface SampleAnalysis {
    contentMode: ContentMode | null;
    evidenceStrength: "low" | "medium" | "high";
    counts: {
        competitors: number; samples: number; evidence: number;
        cohortSamples: number;
        byFormat: Record<VideoFormatClass, number>;
        unknownFormatSamples: number;
        excludedByModeSamples: number;
        transcriptSamples: number; metadataOnlySamples: number;
    };
    /** Per-format cohorts (only formats inside the run's contentMode). */
    cohorts: Partial<Record<"shorts" | "long_form", CohortAnalysis>>;
    observations: { text: string; evidenceIds: string[] }[];
    interpretations: { text: string; evidenceIds: string[] }[];
    topicClusters: { keyword: string; sampleCount: number; sampleIds: string[] }[];
    titlePatterns: {
        averageTitleLength: number | null;
        withNumbers: number; withQuestions: number; sampledTitles: number;
    };
    observedMetrics: {
        medianOutlierScore: number | null;
        medianViewsPerHour: number | null;
        medianEngagementRate: number | null;
        samplesWithOutlier: number;
        samplesWithVph: number;
    };
    biasNotes: string[];
}

function strengthFor(sampleCount: number, competitorCount: number) {
    return sampleCount >= 100 && competitorCount >= 20 ? "high" as const
        : sampleCount >= 30 && competitorCount >= 10 ? "medium" as const
        : "low" as const;
}

function analyzeCohort(
    format: "shorts" | "long_form",
    samples: VideoSampleRecord[], competitorCount: number,
): CohortAnalysis {
    const clusterMap = new Map<string, string[]>();
    for (const s of samples) {
        for (const kw of keywordsFrom(s.title ?? "", 5)) {
            const list = clusterMap.get(kw) ?? [];
            list.push(s.id);
            clusterMap.set(kw, list);
        }
    }
    const topicClusters = [...clusterMap.entries()]
        .filter(([, ids]) => ids.length >= 2)
        .sort((a, b) => b[1].length - a[1].length)
        .slice(0, 10)
        .map(([keyword, sampleIds]) => ({
            keyword, sampleCount: sampleIds.length, sampleIds,
        }));
    const titles = samples.map((s) => s.title).filter(
        (t): t is string => typeof t === "string" && t.length > 0,
    );
    const outliers = samples
        .map((s) => numField(s.fields, "outlierScore"))
        .filter((v): v is number => v !== null);
    const vphs = samples
        .map((s) => numField(s.fields, "viewsPerHour"))
        .filter((v): v is number => v !== null);
    const engagements = samples
        .map((s) => numField(s.fields, "engagementRate"))
        .filter((v): v is number => v !== null);
    return {
        format,
        sampleCount: samples.length,
        evidenceStrength: strengthFor(samples.length, competitorCount),
        topicClusters,
        titlePatterns: {
            averageTitleLength: titles.length
                ? Math.round(titles.reduce((a, t) => a + t.length, 0) / titles.length)
                : null,
            withNumbers: titles.filter((t) => /\d/.test(t)).length,
            withQuestions: titles.filter((t) => t.includes("?")).length,
            sampledTitles: titles.length,
        },
        baseline: {
            medianOutlierScore: median(outliers),
            medianViewsPerHour: median(vphs),
            medianEngagementRate: median(engagements),
            samplesWithOutlier: outliers.length,
            samplesWithVph: vphs.length,
        },
    };
}

export function analyzeSampleData(args: {
    run: ResearchRunRecord;
    competitors: CompetitorRecord[];
    samples: VideoSampleRecord[];
    evidence: EvidenceRecord[];
}): SampleAnalysis {
    const { run, competitors, samples, evidence } = args;
    const split = splitCohorts(run.contentMode, samples);
    const observations: SampleAnalysis["observations"] = [];
    const interpretations: SampleAnalysis["interpretations"] = [];

    const cohorts: SampleAnalysis["cohorts"] = {};
    if (run.contentMode !== "long_form") {
        cohorts.shorts = analyzeCohort("shorts", split.shorts, competitors.length);
    }
    if (run.contentMode !== "shorts") {
        cohorts.long_form = analyzeCohort(
            "long_form", split.long_form, competitors.length,
        );
    }
    const cohortList = Object.values(cohorts);

    for (const cohort of cohortList) {
        const label = cohort.format === "shorts" ? "Shorts" : "Long-form";
        for (const cluster of cohort.topicClusters.slice(0, 5)) {
            observations.push({
                text: `[${label}] Topic keyword "${cluster.keyword}" appears in ` +
                    `${cluster.sampleCount} sampled titles.`,
                evidenceIds: cluster.sampleIds,
            });
        }
        const tp = cohort.titlePatterns;
        if (tp.sampledTitles > 0) {
            observations.push({
                text: `[${label}] ${tp.withNumbers}/${tp.sampledTitles} sampled ` +
                    `titles contain numbers; ${tp.withQuestions} are questions; ` +
                    `average title length ${tp.averageTitleLength} chars.`,
                evidenceIds: split[cohort.format]
                    .filter((s) => s.title).map((s) => s.id),
            });
        }
        if (cohort.baseline.samplesWithOutlier > 0) {
            observations.push({
                text: `[${label}] Observed Outlier scores on ` +
                    `${cohort.baseline.samplesWithOutlier} samples (median ` +
                    `${cohort.baseline.medianOutlierScore}); Outlier is relative ` +
                    "to each channel's own baseline within this format, not an " +
                    "absolute success probability.",
                evidenceIds: split[cohort.format]
                    .filter((s) => numField(s.fields, "outlierScore") !== null)
                    .map((s) => s.id),
            });
        }
        if (cohort.topicClusters.length > 0) {
            interpretations.push({
                text: `[${label}] Repeatable topic demand may exist around ` +
                    `"${cohort.topicClusters[0].keyword}" for ${run.audience}; ` +
                    "validate with keyword evidence before treating as demand.",
                evidenceIds: cohort.topicClusters[0].sampleIds,
            });
        }
    }
    if (split.unknown.length > 0) {
        observations.push({
            text: `${split.unknown.length} sampled videos have unknown format ` +
                "and were excluded from format baselines (no duration/format " +
                "field observed).",
            evidenceIds: split.unknown.map((s) => s.id),
        });
    }

    // Legacy top-level aggregates: single-format runs report that cohort;
    // both-mode deliberately reports no blended median — raw Shorts and
    // long-form views/VPH are not comparable, so baselines stay per-cohort.
    const single = cohortList.length === 1 ? cohortList[0] : null;
    const observedMetrics = single ? single.baseline : {
        medianOutlierScore: null, medianViewsPerHour: null,
        medianEngagementRate: null,
        samplesWithOutlier: cohortList.reduce(
            (a, c) => a + c.baseline.samplesWithOutlier, 0),
        samplesWithVph: cohortList.reduce(
            (a, c) => a + c.baseline.samplesWithVph, 0),
    };
    const topicClusters = single ? single.topicClusters
        : cohortList.flatMap((c) => c.topicClusters)
            .sort((a, b) => b.sampleCount - a.sampleCount).slice(0, 10);
    const titlePatterns = single ? single.titlePatterns : {
        averageTitleLength: null, withNumbers: 0, withQuestions: 0,
        sampledTitles: cohortList.reduce(
            (a, c) => a + c.titlePatterns.sampledTitles, 0),
    };

    const transcriptSamples = split.inCohort.filter(
        (s) => s.reviewLevel === "transcript_supplied",
    ).length;
    // Both-mode overall strength is the weaker cohort's: a strong Shorts
    // sample must not mask an empty long-form cohort (or vice versa).
    const rank = { low: 0, medium: 1, high: 2 } as const;
    const evidenceStrength = cohortList.length
        ? cohortList.reduce((weakest, c) =>
            rank[c.evidenceStrength] < rank[weakest.evidenceStrength]
                ? c : weakest).evidenceStrength
        : "low" as const;

    return {
        contentMode: run.contentMode,
        evidenceStrength,
        counts: {
            competitors: competitors.length,
            samples: samples.length,
            evidence: evidence.length,
            cohortSamples: split.inCohort.length,
            byFormat: formatCounts(samples),
            unknownFormatSamples: split.unknown.length,
            excludedByModeSamples: split.excludedByMode.length,
            transcriptSamples,
            metadataOnlySamples: samples.filter(
                (s) => s.reviewLevel === "metadata_only",
            ).length,
        },
        cohorts,
        observations,
        interpretations,
        topicClusters,
        titlePatterns,
        observedMetrics,
        biasNotes: [
            "Survivorship bias: sampled channels/videos are visible winners; failed attempts in the niche are under-represented.",
            `Sample size: ${split.inCohort.length} classified in-cohort videos ` +
                `(${split.shorts.length} Shorts, ${split.long_form.length} long-form, ` +
                `${split.unknown.length} unknown format) across ` +
                `${competitors.length} channels (targets: 100 deep-reviewed, 20-30 channels).`,
            "Shorts and long-form baselines are computed separately; raw views/VPH are never compared across formats.",
            `Geography/language effects: findings are scoped to ${run.language} / ${run.regions.join(", ") || "unspecified regions"} and may not transfer.`,
            "Source limits: vidIQ fields are user-imported observations at a point in time; missing fields were not inferred.",
            "Evidence strength is reported instead of a guaranteed probability of success.",
        ],
    };
}


// ─── 10-video plan ──────────────────────────────────────────────────────────

export interface VideoConcept {
    index: number;
    titleDirection: string;
    hook: string;
    differentiatedAngle: string;
    format: string;
    /** Format label for this idea: every concept is explicitly labelled. */
    contentFormat: "shorts" | "long_form";
    formatLabel: "Shorts" | "Long-form";
    structure: string[];
    thumbnailConcept: string;
    evidenceIds: string[];
    confidence: "low" | "medium" | "high";
    productionInputs: string[];
}

export interface PlanAllocation {
    contentMode: ContentMode | null;
    shorts: number;
    long_form: number;
    /** Evidence weights behind a both-mode split (null in single mode). */
    weights: { shorts: number; long_form: number } | null;
    rationale: string;
}

export interface VideoPlanResult {
    concepts: VideoConcept[];
    warnings: string[];
    allocation: PlanAllocation;
    /** Strongest opportunities per format (both-mode lists stay separate). */
    strongestShorts: VideoConcept[];
    strongestLongForm: VideoConcept[];
}

const CONCEPT_ANGLES = [
    "beginner-first walkthrough", "common-mistakes teardown",
    "before/after transformation", "myth vs reality check",
    "step-by-step checklist", "real example breakdown",
    "budget vs premium comparison", "7-day challenge diary",
    "questions-from-comments answered", "what nobody tells you",
];

const STRENGTH_WEIGHT = { low: 1, medium: 2, high: 3 } as const;

/**
 * Evidence-weighted split of 10 ideas across formats. Weight per cohort =
 * classified sample count × evidence-strength factor, so an uneven
 * evidence base yields an uneven slate — never a forced 5/5. A cohort
 * with zero classified samples gets zero ideas (with a warning); a
 * cohort with any evidence keeps at least one slot.
 */
export function allocatePlanSlots(
    analysis: SampleAnalysis, total = 10,
): PlanAllocation {
    const mode = analysis.contentMode;
    if (mode === "shorts" || mode === "long_form") {
        return {
            contentMode: mode,
            shorts: mode === "shorts" ? total : 0,
            long_form: mode === "long_form" ? total : 0,
            weights: null,
            rationale: `Single-format run (${mode}): all ${total} ideas are ` +
                `${mode === "shorts" ? "Shorts" : "long-form"}.`,
        };
    }
    const weight = (f: "shorts" | "long_form") => {
        const c = analysis.cohorts[f];
        return c ? c.sampleCount * STRENGTH_WEIGHT[c.evidenceStrength] : 0;
    };
    const weights = { shorts: weight("shorts"), long_form: weight("long_form") };
    const sum = weights.shorts + weights.long_form;
    if (sum === 0) {
        return {
            contentMode: mode, shorts: 0, long_form: 0, weights,
            rationale: "No classified samples in either cohort; allocation " +
                "cannot be evidence-weighted until formats are classified.",
        };
    }
    // Largest-remainder proportional split, min 1 per evidenced cohort.
    const raw = {
        shorts: (weights.shorts / sum) * total,
        long_form: (weights.long_form / sum) * total,
    };
    let shorts = Math.floor(raw.shorts);
    let longForm = Math.floor(raw.long_form);
    let remaining = total - shorts - longForm;
    const order: ("shorts" | "long_form")[] = ["shorts", "long_form"];
    order.sort((a, b) => (raw[b] - Math.floor(raw[b]))
            - (raw[a] - Math.floor(raw[a])));
    for (const f of order) {
        if (remaining <= 0) break;
        if (f === "shorts") shorts++; else longForm++;
        remaining--;
    }
    if (weights.shorts > 0 && shorts === 0) { shorts = 1; longForm--; }
    if (weights.long_form > 0 && longForm === 0) { longForm = 1; shorts--; }
    return {
        contentMode: mode, shorts, long_form: longForm, weights,
        rationale: `Evidence-weighted (classified samples × strength): ` +
            `Shorts weight ${weights.shorts}, long-form weight ` +
            `${weights.long_form} → ${shorts} Shorts / ${longForm} long-form ` +
            "ideas. Not a forced 5/5 split.",
    };
}

export function build10VideoConcepts(args: {
    run: ResearchRunRecord;
    niche: NicheCandidateRecord[];
    analysis: SampleAnalysis;
    evidence: EvidenceRecord[];
}): VideoPlanResult {
    const { run, niche, analysis, evidence } = args;
    const warnings: string[] = [];
    const hyper = niche.filter((n) => n.level === "hyper");
    const subs = niche.filter((n) => n.level === "sub");
    const allocation = allocatePlanSlots(analysis);
    if (analysis.evidenceStrength === "low") {
        warnings.push(
            "Evidence strength is low; concepts are scaffolding to validate, " +
            "not proven demand. Import more competitor/keyword evidence.",
        );
    }
    if (run.contentMode === "both") {
        for (const f of ["shorts", "long_form"] as const) {
            if ((analysis.cohorts[f]?.sampleCount ?? 0) === 0) {
                warnings.push(
                    `No classified ${f === "shorts" ? "Shorts" : "long-form"} ` +
                    "samples: that format gets no plan slots until evidence " +
                    "is imported and classified.",
                );
            }
        }
    }

    const buildFor = (
        contentFormat: "shorts" | "long_form", count: number,
    ): VideoConcept[] => {
        const cohort = analysis.cohorts[contentFormat];
        const topics = [
            ...(cohort?.topicClusters ?? []).map((c) => ({
                label: c.keyword, evidenceIds: c.sampleIds,
            })),
            ...subs.map((n) => ({ label: n.title, evidenceIds: n.evidenceIds })),
            ...keywordsFrom(run.goal, 5).map((k) => ({
                label: k, evidenceIds: [] as string[],
            })),
        ];
        if (topics.length === 0) topics.push({ label: run.goal, evidenceIds: [] });
        const confidence: VideoConcept["confidence"] =
            cohort?.evidenceStrength === "high" ? "medium" : "low";
        const formatLabel = contentFormat === "shorts"
            ? "Shorts" as const : "Long-form" as const;
        return Array.from({ length: count }, (_, i) => {
            const topic = topics[i % topics.length];
            const angle = CONCEPT_ANGLES[i % CONCEPT_ANGLES.length];
            const nicheTitle = hyper[i % Math.max(1, hyper.length)]?.title
                ?? subs[0]?.title ?? run.goal;
            return {
                index: i + 1,
                titleDirection: `${titleCase(topic.label)}: ${titleCase(angle)} ` +
                    `for ${titleCase(run.audience)}`,
                hook: contentFormat === "shorts"
                    ? `Open on the concrete outcome/problem in "${topic.label}" ` +
                        "in the first 2 seconds; loop back to the hook at the end."
                    : `Open on the concrete outcome/problem in "${topic.label}" ` +
                        "within the first 5 seconds; no generic intro.",
                differentiatedAngle: `${titleCase(angle)} within ${nicheTitle}, ` +
                    `in ${run.language} for ${run.regions.join("/") || "the target region"}.`,
                format: run.format,
                contentFormat,
                formatLabel,
                structure: contentFormat === "shorts"
                    ? [
                        "Hook: outcome/problem in first 2 seconds",
                        "Core: one idea, step-by-step",
                        "Payoff + loop back to hook",
                    ]
                    : [
                        "Hook: outcome/problem statement",
                        "Context: why this matters now (evidence-linked)",
                        "Core: step-by-step / breakdown",
                        "Proof or example",
                        "Recap + next-video bridge",
                    ],
                thumbnailConcept: contentFormat === "shorts"
                    ? `Vertical cover frame: one clear subject + 2-3 word text ` +
                        `tied to "${topic.label}".`
                    : `One clear subject + 2-3 word text tied to ` +
                        `"${topic.label}"; readable at mobile size.`,
                evidenceIds: [...new Set([
                    ...topic.evidenceIds,
                    ...evidence.slice(0, 2).map((e) => e.id),
                ])],
                confidence,
                productionInputs: [
                    "Script/outline", "Thumbnail draft",
                    "Source evidence links from this run",
                    "Retention check against own-channel analytics after publish",
                ],
            };
        });
    };

    const strongestShorts = buildFor("shorts", allocation.shorts);
    const strongestLongForm = buildFor("long_form", allocation.long_form);
    // Combined slate: interleave cohorts proportionally (strongest first
    // within each format), then renumber.
    const concepts: VideoConcept[] = [];
    const queues = {
        shorts: [...strongestShorts], long_form: [...strongestLongForm],
    };
    while (queues.shorts.length || queues.long_form.length) {
        const takeShorts = queues.long_form.length === 0
            || (queues.shorts.length > 0
                && concepts.filter((c) => c.contentFormat === "shorts").length
                    / Math.max(1, allocation.shorts)
                <= concepts.filter((c) => c.contentFormat === "long_form").length
                    / Math.max(1, allocation.long_form));
        concepts.push((takeShorts ? queues.shorts : queues.long_form).shift()!);
    }
    concepts.forEach((c, i) => { c.index = i + 1; });
    // Per-format lists keep their own strongest-first order; indexes in
    // those lists refer to the combined slate.
    return { concepts, warnings, allocation, strongestShorts, strongestLongForm };
}


// ─── Report + production proposal ───────────────────────────────────────────

export function assembleReport(args: {
    run: ResearchRunRecord;
    niche: NicheCandidateRecord[];
    evidence: EvidenceRecord[];
    competitors: CompetitorRecord[];
    samples: VideoSampleRecord[];
    samplePlan: SamplePlan;
    analysis: Record<string, unknown> | null;
    plan: Record<string, unknown> | null;
}) {
    const { run, evidence } = args;
    const bySource: Record<string, number> = {};
    for (const e of evidence) bySource[e.sourceType] = (bySource[e.sourceType] ?? 0) + 1;
    return {
        runId: run.id,
        reportVersion: run.reportVersion,
        goal: run.goal, language: run.language, regions: run.regions,
        audience: run.audience, format: run.format,
        contentMode: run.contentMode,
        needsClarification: run.clarificationNeeded,
        clarificationQuestion: run.clarificationNeeded
            ? CONTENT_MODE_QUESTION : null,
        phase: run.phase, status: run.status, progress: run.progress,
        blockers: run.blockers,
        nicheTree: args.niche,
        evidenceSummary: {
            total: evidence.length,
            bySource,
            privateOnly: evidence.every((e) => e.isPrivate),
            expiring: evidence
                .filter((e) => e.expiresAt)
                .map((e) => ({ id: e.id, sourceType: e.sourceType, expiresAt: e.expiresAt })),
            provenance: evidence.map((e) => ({
                id: e.id, sourceType: e.sourceType, pageType: e.pageType,
                observedAt: e.observedAt, fetchedAt: e.fetchedAt,
                expiresAt: e.expiresAt, confidence: e.confidence,
            })),
        },
        competitors: args.competitors,
        samplesSummary: {
            total: args.samples.length,
            byFormat: formatCounts(args.samples),
            byReviewLevel: args.samples.reduce<Record<string, number>>((acc, s) => {
                acc[s.reviewLevel] = (acc[s.reviewLevel] ?? 0) + 1;
                return acc;
            }, {}),
            note: "Samples are labelled by review level; metadata-only samples were not watched. Unknown-format samples are excluded from format baselines.",
        },
        // Target vs actual by format and channel, e.g. 24 channels × 10
        // latest rows = 240 candidates vs actual classified counts.
        targetVsActual: args.samplePlan.targetVsActual,
        samplePlan: args.samplePlan,
        analysis: args.analysis,
        videoPlan: args.plan,
        limitations: [
            "No automated YouTube browsing/scraping/playback was used; competitor evidence is user-imported or reference-only.",
            "No vidIQ MCP/API/AI/credit-consuming feature was called; vidIQ data is private to the importing user.",
            "YouTube API data, where present, covers the owner's own channel only and expires 30 days after fetch.",
            "Missing metrics were never inferred (including 30-day views from lifetime views).",
            "Shorts and long-form cohorts use separate baselines, counts and evidence strength; raw Shorts views/VPH were never compared directly against long-form performance.",
        ],
        nextActions: args.samplePlan.missingEvidence.length > 0
            ? args.samplePlan.missingEvidence
            : ["Evidence targets met; review the 10-video plan and pick a production style."],
    };
}

const STYLE_TOOLCHAINS: Record<string, string[]> = {
    stickman: ["2D vector/rigged character pipeline", "Voiceover", "Captions", "Thumbnail drafts"],
    documentary: ["Licensed/stock visuals with provenance log", "Narration", "Maps/graphics", "Fact-check pass"],
    roblox: ["Game capture (own gameplay)", "Voiceover/commentary", "Captions", "Thumbnail drafts"],
    faceless: ["Screen capture of own workflow", "Voiceover", "Captions", "Thumbnail drafts"],
    talking_head: ["Camera + lighting checklist", "Script/outline", "Captions", "Thumbnail drafts"],
};

export function buildProductionProposal(args: {
    run: ResearchRunRecord; style: string;
}) {
    const styleKey = args.style.trim().toLowerCase().replace(/[\s-]+/g, "_");
    return {
        style: args.style,
        status: "proposal_only",
        toolchain: STYLE_TOOLCHAINS[styleKey] ?? [
            "Script/outline", "Visual asset list with provenance",
            "Voiceover plan", "Captions", "Thumbnail drafts",
        ],
        environment: {
            runId: args.run.id,
            language: args.run.language,
            regions: args.run.regions,
            format: args.run.format,
            workspace: "GapTuber research run artifacts (evidence, report, 10-video plan)",
        },
        guardrails: [
            "Proposal only: installs no software, creates no paid accounts, publishes nothing.",
            "Any spend, account creation or publishing needs separate explicit user authorization.",
            "Use only licensed/user-owned assets; keep provenance for every external asset.",
        ],
        nextSteps: [
            "User approves style + toolchain",
            "Pick first concept from the 10-video plan",
            "Produce pilot, then compare retention/CTR against own-channel baseline",
        ],
    };
}
