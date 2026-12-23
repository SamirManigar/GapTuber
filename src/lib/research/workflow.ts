// Deterministic research workflow scaffolding. Everything here is derived
// only from run inputs and recorded evidence: observations (directly in the
// evidence) are labelled separately from interpretations (inferred), missing
// metrics stay missing, and no view counts are ever inferred across time
// windows (e.g. 30-day views are never derived from lifetime views).

import type {
    CompetitorRecord, EvidenceRecord, NicheCandidateRecord,
    ResearchRunRecord, VideoSampleRecord,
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

export interface SamplePlan {
    targets: typeof SAMPLE_TARGETS;
    current: {
        channels: number;
        candidateVideos: number;
        deepReviewableVideos: number;
        channelsWithObserved30dViews: number;
        channelsWithOutlierOrVph: number;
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
    const { competitors, samples, evidence } = args;
    const channels = competitors.length;
    const deepReviewable = samples.filter(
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

    return {
        targets: SAMPLE_TARGETS,
        current: {
            channels,
            candidateVideos: samples.length,
            deepReviewableVideos: deepReviewable,
            channelsWithObserved30dViews: channelsWith30d.size,
            channelsWithOutlierOrVph: outlierChannels.size,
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

export interface SampleAnalysis {
    evidenceStrength: "low" | "medium" | "high";
    counts: {
        competitors: number; samples: number; evidence: number;
        transcriptSamples: number; metadataOnlySamples: number;
    };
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

export function analyzeSampleData(args: {
    run: ResearchRunRecord;
    competitors: CompetitorRecord[];
    samples: VideoSampleRecord[];
    evidence: EvidenceRecord[];
}): SampleAnalysis {
    const { run, competitors, samples, evidence } = args;
    const observations: SampleAnalysis["observations"] = [];
    const interpretations: SampleAnalysis["interpretations"] = [];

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
    for (const cluster of topicClusters.slice(0, 5)) {
        observations.push({
            text: `Topic keyword "${cluster.keyword}" appears in ` +
                `${cluster.sampleCount} sampled titles.`,
            evidenceIds: cluster.sampleIds,
        });
    }

    const titles = samples.map((s) => s.title).filter(
        (t): t is string => typeof t === "string" && t.length > 0,
    );
    const titlePatterns = {
        averageTitleLength: titles.length
            ? Math.round(titles.reduce((a, t) => a + t.length, 0) / titles.length)
            : null,
        withNumbers: titles.filter((t) => /\d/.test(t)).length,
        withQuestions: titles.filter((t) => t.includes("?")).length,
        sampledTitles: titles.length,
    };
    if (titles.length > 0) {
        observations.push({
            text: `${titlePatterns.withNumbers}/${titles.length} sampled titles ` +
                `contain numbers; ${titlePatterns.withQuestions} are questions; ` +
                `average title length ${titlePatterns.averageTitleLength} chars.`,
            evidenceIds: samples.filter((s) => s.title).map((s) => s.id),
        });
    }

    const outliers = samples
        .map((s) => numField(s.fields, "outlierScore"))
        .filter((v): v is number => v !== null);
    const vphs = samples
        .map((s) => numField(s.fields, "viewsPerHour"))
        .filter((v): v is number => v !== null);
    const engagements = samples
        .map((s) => numField(s.fields, "engagementRate"))
        .filter((v): v is number => v !== null);
    const observedMetrics = {
        medianOutlierScore: median(outliers),
        medianViewsPerHour: median(vphs),
        medianEngagementRate: median(engagements),
        samplesWithOutlier: outliers.length,
        samplesWithVph: vphs.length,
    };
    if (outliers.length > 0) {
        observations.push({
            text: `Observed Outlier scores on ${outliers.length} samples ` +
                `(median ${observedMetrics.medianOutlierScore}); Outlier is ` +
                "relative to each channel's own baseline, not an absolute " +
                "success probability.",
            evidenceIds: samples
                .filter((s) => numField(s.fields, "outlierScore") !== null)
                .map((s) => s.id),
        });
    }
    if (topicClusters.length > 0) {
        interpretations.push({
            text: `Repeatable topic demand may exist around ` +
                `"${topicClusters[0].keyword}" for ${run.audience}; validate ` +
                "with keyword evidence before treating as demand.",
            evidenceIds: topicClusters[0].sampleIds,
        });
    }

    const transcriptSamples = samples.filter(
        (s) => s.reviewLevel === "transcript_supplied",
    ).length;
    const evidenceStrength: SampleAnalysis["evidenceStrength"] =
        samples.length >= 100 && competitors.length >= 20 ? "high"
        : samples.length >= 30 && competitors.length >= 10 ? "medium"
        : "low";

    return {
        evidenceStrength,
        counts: {
            competitors: competitors.length,
            samples: samples.length,
            evidence: evidence.length,
            transcriptSamples,
            metadataOnlySamples: samples.filter(
                (s) => s.reviewLevel === "metadata_only",
            ).length,
        },
        observations,
        interpretations,
        topicClusters,
        titlePatterns,
        observedMetrics,
        biasNotes: [
            "Survivorship bias: sampled channels/videos are visible winners; failed attempts in the niche are under-represented.",
            `Sample size: ${samples.length} videos across ${competitors.length} channels (targets: 100 deep-reviewed, 20-30 channels).`,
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
    structure: string[];
    thumbnailConcept: string;
    evidenceIds: string[];
    confidence: "low" | "medium" | "high";
    productionInputs: string[];
}

const CONCEPT_ANGLES = [
    "beginner-first walkthrough", "common-mistakes teardown",
    "before/after transformation", "myth vs reality check",
    "step-by-step checklist", "real example breakdown",
    "budget vs premium comparison", "7-day challenge diary",
    "questions-from-comments answered", "what nobody tells you",
];

export function build10VideoConcepts(args: {
    run: ResearchRunRecord;
    niche: NicheCandidateRecord[];
    analysis: SampleAnalysis;
    evidence: EvidenceRecord[];
}): { concepts: VideoConcept[]; warnings: string[] } {
    const { run, niche, analysis, evidence } = args;
    const warnings: string[] = [];
    const hyper = niche.filter((n) => n.level === "hyper");
    const subs = niche.filter((n) => n.level === "sub");
    const topics = [
        ...analysis.topicClusters.map((c) => ({
            label: c.keyword, evidenceIds: c.sampleIds,
        })),
        ...subs.map((n) => ({ label: n.title, evidenceIds: n.evidenceIds })),
        ...keywordsFrom(run.goal, 5).map((k) => ({ label: k, evidenceIds: [] as string[] })),
    ];
    if (topics.length === 0) topics.push({ label: run.goal, evidenceIds: [] });
    if (analysis.evidenceStrength === "low") {
        warnings.push(
            "Evidence strength is low; concepts are scaffolding to validate, " +
            "not proven demand. Import more competitor/keyword evidence.",
        );
    }
    const confidence: VideoConcept["confidence"] =
        analysis.evidenceStrength === "high" ? "medium" : "low";

    const concepts: VideoConcept[] = Array.from({ length: 10 }, (_, i) => {
        const topic = topics[i % topics.length];
        const angle = CONCEPT_ANGLES[i % CONCEPT_ANGLES.length];
        const nicheTitle = hyper[i % Math.max(1, hyper.length)]?.title
            ?? subs[0]?.title ?? run.goal;
        return {
            index: i + 1,
            titleDirection: `${titleCase(topic.label)}: ${titleCase(angle)} ` +
                `for ${titleCase(run.audience)}`,
            hook: `Open on the concrete outcome/problem in "${topic.label}" ` +
                "within the first 5 seconds; no generic intro.",
            differentiatedAngle: `${titleCase(angle)} within ${nicheTitle}, ` +
                `in ${run.language} for ${run.regions.join("/") || "the target region"}.`,
            format: run.format,
            structure: [
                "Hook: outcome/problem statement",
                "Context: why this matters now (evidence-linked)",
                "Core: step-by-step / breakdown",
                "Proof or example",
                "Recap + next-video bridge",
            ],
            thumbnailConcept: `One clear subject + 2-3 word text tied to ` +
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
    return { concepts, warnings };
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
            byReviewLevel: args.samples.reduce<Record<string, number>>((acc, s) => {
                acc[s.reviewLevel] = (acc[s.reviewLevel] ?? 0) + 1;
                return acc;
            }, {}),
            note: "Samples are labelled by review level; metadata-only samples were not watched.",
        },
        samplePlan: args.samplePlan,
        analysis: args.analysis,
        videoPlan: args.plan,
        limitations: [
            "No automated YouTube browsing/scraping/playback was used; competitor evidence is user-imported or reference-only.",
            "No vidIQ MCP/API/AI/credit-consuming feature was called; vidIQ data is private to the importing user.",
            "YouTube API data, where present, covers the owner's own channel only and expires 30 days after fetch.",
            "Missing metrics were never inferred (including 30-day views from lifetime views).",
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
