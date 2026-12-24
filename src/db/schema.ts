import { pgTable, uuid, text, timestamp, jsonb, index, integer, real, uniqueIndex, unique, bigint, varchar, boolean } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

export const users = pgTable("users", {
    id: uuid("id").defaultRandom().primaryKey(),
    email: text("email").unique().notNull(),
    name: text("name"),
    image: text("image"),
    credits: integer("credits").default(20).notNull(),
    tier: text("tier").default("free").notNull(),
    // Historical provider identifiers, retained for audit/customer
    // transition only. Paddle is the sole active payment provider.
    lsCustomerId: text("ls_customer_id"),
    lsSubscriptionId: text("ls_subscription_id"),
    lsOrderId: text("ls_order_id"),
    razorpayCustomerId: text("razorpay_customer_id"),
    razorpaySubscriptionId: text("razorpay_subscription_id"),
    razorpayOrderId: text("razorpay_order_id"),
    paddleCustomerId: text("paddle_customer_id"),
    paddleSubscriptionId: text("paddle_subscription_id"),
    paddleSubscriptionStatus: text("paddle_subscription_status"),
    paddleCurrentPeriodEndsAt: timestamp("paddle_current_period_ends_at", { withTimezone: true }),
    paddleLastEventAt: timestamp("paddle_last_event_at", { withTimezone: true }),
    createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const creditHistory = pgTable("credit_history", {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    amount: integer("amount").notNull(),
    action: text("action").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const channels = pgTable("channels", {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
        .notNull()
        .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    role: text("role").$type<"new_tuber" | "existing_tuber">().notNull(),
    category: text("category"),
    topic: text("topic"),
    brandingData: jsonb("branding_data"),
    youtubeChannelId: text("youtube_channel_id"),
    youtubeAccessToken: text("youtube_access_token"),
    youtubeRefreshToken: text("youtube_refresh_token"),
    youtubeTokenExpiresAt: timestamp("youtube_token_expires_at"),
    contentStrategy: text("content_strategy"),
    marketSnapshot: jsonb("market_snapshot").$type<Record<string, unknown>>(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => [
    index("channel_user_idx").on(table.userId)
]);

export const scans = pgTable("scans", {
    id: uuid("id").defaultRandom().primaryKey(),
    channelId: uuid("channel_id")
        .notNull()
        .references(() => channels.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
        .notNull()
        .references(() => users.id, { onDelete: "cascade" }),
    keyword: text("keyword").notNull(),
    competitors: jsonb("competitors").notNull().$type<string[]>(),
    rawData: jsonb("raw_data").$type<Record<string, unknown>>(),
    result: jsonb("result").$type<ScanResult>(),
    analytics: jsonb("analytics").$type<ScanAnalytics>(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => [
    index("scan_channel_idx").on(table.channelId),
    index("scan_user_idx").on(table.userId)
]);

export const outlierDetections = pgTable("outlier_detections", {
    id: uuid("id").primaryKey().defaultRandom(),
    searchRunId: uuid("search_run_id").references(() => scans.id),
    videoId: varchar("video_id", { length: 255 }).notNull(),
    keyword: varchar("keyword", { length: 255 }).notNull(),
    detectedAt: timestamp("detected_at", { withTimezone: true }).defaultNow().notNull(),
    relevanceScore: real("relevance_score").notNull(),
    pacePercentile: real("pace_percentile").notNull(),
    channelLift: real("channel_lift").notNull(),
    classification: varchar("classification", { length: 50 }).notNull(),
    engineVersion: varchar("engine_version", { length: 50 }).notNull(),
}, (table) => [
    index("detection_video_idx").on(table.videoId),
    index("detection_search_idx").on(table.searchRunId)
]);

export const trackedVideos = pgTable("tracked_videos", {
    id: uuid("id").primaryKey().defaultRandom(),
    videoId: varchar("video_id", { length: 255 }).notNull().unique(),
    firstDetectedAt: timestamp("first_detected_at", { withTimezone: true }).notNull(),
    trackingStartedAt: timestamp("tracking_started_at", { withTimezone: true }).notNull(),
    trackingExpiresAt: timestamp("tracking_expires_at", { withTimezone: true }).notNull(),
    status: varchar("status", { length: 50 }).notNull(),
    priority: varchar("priority", { length: 50 }).notNull(),
    lastSnapshotAt: timestamp("last_snapshot_at", { withTimezone: true }),
    nextSnapshotAt: timestamp("next_snapshot_at", { withTimezone: true }),
    detectionReason: varchar("detection_reason", { length: 255 }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

export const videoMetricSnapshots = pgTable("video_metric_snapshots", {
    id: uuid("id").primaryKey().defaultRandom(),
    trackingId: uuid("tracking_id").notNull().references(() => trackedVideos.id),
    videoId: varchar("video_id", { length: 255 }).notNull(),
    targetOffsetHours: real("target_offset_hours").notNull(),
    scheduledFor: timestamp("scheduled_for", { withTimezone: true }).notNull(),
    capturedAt: timestamp("captured_at", { withTimezone: true }).defaultNow().notNull(),
    views: bigint("views", { mode: "number" }).notNull(),
    likes: bigint("likes", { mode: "number" }),
    comments: bigint("comments", { mode: "number" }),
    captureTrigger: varchar("capture_trigger", { length: 50 }),
    collectorVersion: varchar("collector_version", { length: 50 }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
    unique("snapshot_tracking_offset_idx").on(table.trackingId, table.targetOffsetHours),
    index("snapshot_video_idx").on(table.videoId),
    index("snapshot_time_idx").on(table.capturedAt)
]);

export interface VideoIdeaDB {
    id?: string;
    title: string;
    hook: string;
    format: string;
    whyItWorks: string;
    estimatedViewPotential: "high" | "medium" | "low";
    targetAudience: string;
    script?: string;
    description?: string;
    tags?: string[];
    signalSource?: string;
    status?: string;
    youtubeVideoId?: string | null;
    outcomeMultipliers?: {
        day1?: number;
        day7?: number;
        day30?: number;
    } | null;
    recommendedAt?: string;
    confidenceAtRecommendation?: number | null;
    recommendationSignals?: Record<string, unknown> | null;
    opportunityScoreAtRecommendation?: number | null;
}

export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;
export type Channel = typeof channels.$inferSelect;
export type NewChannel = typeof channels.$inferInsert;
export type Scan = typeof scans.$inferSelect;
export type NewScan = typeof scans.$inferInsert;
export type TrackedVideo = typeof trackedVideos.$inferSelect;
export type NewTrackedVideo = typeof trackedVideos.$inferInsert;
export type VideoMetricSnapshot = typeof videoMetricSnapshots.$inferSelect;
export type NewVideoMetricSnapshot = typeof videoMetricSnapshots.$inferInsert;
export type OutlierDetection = typeof outlierDetections.$inferSelect;
export type NewOutlierDetection = typeof outlierDetections.$inferInsert;

export interface ScanResult {
    gaps: GapItem[];
    overallOpportunity?: string;
    recommendedNiche?: string;
}

export interface GapItem {
    id?: string;
    scanId?: string;
    title: string;
    gapScore: number;
    confidence?: number;
    reasoning: string;
    classification?: "BREAKOUT" | "EMERGING" | "EVERGREEN" | "WATCH";
    scoringVersion?: string;
    scoreReasons?: string[];
    evidenceOutliers?: { channelName: string; normalMedian: number; candidateViews: number; lift: number; ageHours: number; }[];
    whyNow?: string;
    quantitativeReasons?: { type: string; label: string; value: string; source?: string }[];
    evidenceComments?: { commentId: string; text?: string; likes?: number }[];
    hook: string;
    suggestedTitle?: string;
    psychologicalTrigger?: string;
    titleVariants?: string[];
    format: string;
    monetizationAngle: string;
    targetAudience?: string;
    contentOutline?: string[];
    seoTips?: string[];
    competitorWeakness?: string;
}

export interface ScanAnalytics {
    velocity: { score: number; insight: string; weeklyGrowthRate: number };
    saturation: { score: number; insight: string; competitionLevel: string };
    frustration: { score: number; topKeywords: string[]; painPoints: string[] };
    engagement: { score: number; avgLikeRate: number; avgCommentRate: number };
    trend: { score: number; trend: string; insight: string };
    competition: { score: number; difficulty: string; insight: string };
    uploadSchedule: { bestDay: string; bestHour: number; insight: string };
    revenueEstimate: { low: number; mid: number; high: number };
    suggestedTags: string[];
    provenance?: {
        source: "YouTube Data API v3" | "YouTube Data API v3 + extension-collected public page data";
        generatedAt: string;
        cacheMaxAgeMinutes: number;
        scoringVersion: string;
        dataConfidence: number;
        sample: {
            competitorsRequested: number;
            competitorsResolved: number;
            videos: number;
            comments: number;
            searchResults: number;
        };
        aiRole: string;
        limitations: string[];
    };
}

// ─── AuraBot Schema ──────────────────────────────────────────────────────────

// Foundation for true velocity acceleration tracking (v2.1)
export const metricSnapshots = pgTable("metric_snapshots", {
    id: text("id").primaryKey(),
    videoId: text("video_id").notNull(),
    views: integer("views").notNull(),
    likes: integer("likes").notNull(),
    comments: integer("comments").notNull(),
    capturedAt: timestamp("captured_at").defaultNow().notNull(),
});

export const botChats = pgTable("bot_chats", {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
        .notNull()
        .references(() => users.id, { onDelete: "cascade" }),
    channelId: uuid("channel_id")
        .references(() => channels.id, { onDelete: "cascade" }),
    title: text("title").notNull().default("New Chat"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => [
    index("bot_chat_user_idx").on(table.userId),
    index("bot_chat_channel_idx").on(table.channelId)
]);

export const botMessages = pgTable("bot_messages", {
    id: uuid("id").defaultRandom().primaryKey(),
    chatId: uuid("chat_id")
        .notNull()
        .references(() => botChats.id, { onDelete: "cascade" }),
    sender: text("sender").$type<"user" | "ai">().notNull(),
    content: text("content").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => [
    index("bot_msg_chat_idx").on(table.chatId)
]);

export type BotChat = typeof botChats.$inferSelect;
export type NewBotChat = typeof botChats.$inferInsert;
export type BotMessage = typeof botMessages.$inferSelect;
export type NewBotMessage = typeof botMessages.$inferInsert;

// ─── Competitor Watchtower Schema ─────────────────────────────────────────────
export const competitorMonitors = pgTable("competitor_monitors", {
    id: uuid("id").defaultRandom().primaryKey(),
    channelId: uuid("channel_id")
        .notNull()
        .references(() => channels.id, { onDelete: "cascade" }),
    competitorChannelId: text("competitor_channel_id").notNull(),
    competitorName: text("competitor_name").notNull(),
    competitorHandle: text("competitor_handle").notNull(),
    competitorImage: text("competitor_image"),
    lastScannedAt: timestamp("last_scanned_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => [
    index("comp_monitor_channel_idx").on(table.channelId)
]);

export const competitorInsights = pgTable("competitor_insights", {
    id: uuid("id").defaultRandom().primaryKey(),
    monitorId: uuid("monitor_id")
        .notNull()
        .references(() => competitorMonitors.id, { onDelete: "cascade" }),
    videoId: text("video_id").notNull(),
    title: text("title").notNull(),
    thumbnail: text("thumbnail"),
    views: text("views").notNull(),
    publishedAt: timestamp("published_at").notNull(),
    analysis: jsonb("analysis").$type<{
        whyItWorked: string;
        theGap: string;
        suggestedHook: string;
        viralityScore: number;
    }>(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => [
    index("comp_insight_monitor_idx").on(table.monitorId)
]);

export type CompetitorMonitor = typeof competitorMonitors.$inferSelect;
export type NewCompetitorMonitor = typeof competitorMonitors.$inferInsert;
export type CompetitorInsight = typeof competitorInsights.$inferSelect;
export type NewCompetitorInsight = typeof competitorInsights.$inferInsert;

// ─── Idea Vault Schema ────────────────────────────────────────────────────────
export const ideaVault = pgTable("idea_vault", {
    id: uuid("id").defaultRandom().primaryKey(),
    channelId: uuid("channel_id")
        .notNull()
        .references(() => channels.id, { onDelete: "cascade" }),
    
    // Core Idea Data
    title: text("title").notNull(),
    hook: text("hook"),
    format: text("format"),
    targetAudience: text("target_audience"),
    
    // Status & Tracking
    status: text("status").$type<"backlog" | "scripting" | "filming" | "production" | "launched">().default("backlog").notNull(),
    estimatedViewPotential: text("estimated_view_potential").$type<"high" | "medium" | "low">(),
    
    // Origin Tracking
    source: text("source").$type<"extension" | "gapscan" | "watchtower" | "ai_studio" | "manual" | "system" | "comment_mining">().notNull(),
    referenceId: text("reference_id"),
    
    // Dynamic/Rich Content
    whyItWorks: text("why_it_works"),
    script: text("script"),
    description: text("description"),
    tags: jsonb("tags").$type<string[]>(),

    // ─── Frozen Recommendation Snapshot ───
    opportunityScoreAtRecommendation: real("opportunity_score_at_recommendation"),
    confidenceAtRecommendation: real("confidence_at_recommendation"),
    recommendationSignals: jsonb("recommendation_signals").$type<Record<string, unknown>>(),
    recommendedAt: timestamp("recommended_at"),
    scoringVersion: text("scoring_version"),

    // Linked YouTube Data (Outcome Tracking)
    youtubeVideoId: text("youtube_video_id"), // Linked when creator publishes
    publishedAt: timestamp("published_at"),
    outcomeMultipliers: jsonb("outcome_multipliers").$type<{
        day1?: number;
        day7?: number;
        day30?: number;
    }>(),
    
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => [
    index("vault_channel_idx").on(table.channelId),
    index("vault_status_idx").on(table.status),
    index("vault_source_idx").on(table.source),
    index("vault_yt_id_idx").on(table.youtubeVideoId)
]);

export type IdeaVault = typeof ideaVault.$inferSelect;
export type NewIdeaVault = typeof ideaVault.$inferInsert;

// ─── Outcome Tracking & Analytics Schema ──────────────────────────────────────

export const baselinePerformance = pgTable("baseline_performance", {
    id: uuid("id").defaultRandom().primaryKey(),
    channelId: uuid("channel_id").notNull().references(() => channels.id, { onDelete: "cascade" }),
    vaultIdeaId: uuid("vault_idea_id").references(() => ideaVault.id, { onDelete: "cascade" }),
    targetVideoId: text("target_video_id"),
    computedAt: timestamp("computed_at").defaultNow().notNull(),

    // Baseline metrics derived from up to 15 prior comparable videos
    day1MedianViews: integer("day1_median_views"),
    day7MedianViews: integer("day7_median_views"),
    day30MedianViews: integer("day30_median_views"),

    sampleSize: integer("sample_size").notNull(),
    baselineVideoIds: jsonb("baseline_video_ids").$type<string[]>(), // The exact 15 videos used
    confidence: text("confidence").$type<"high" | "low">().notNull() // low if < 5 videos
}, (table) => [
    index("baseline_channel_idx").on(table.channelId),
    uniqueIndex("unique_baseline_vault_target").on(table.vaultIdeaId, table.targetVideoId)
]);

export const videoPerformanceSnapshots = pgTable("video_performance_snapshots", {
    id: uuid("id").defaultRandom().primaryKey(),
    vaultIdeaId: uuid("vault_idea_id").notNull().references(() => ideaVault.id, { onDelete: "cascade" }),
    youtubeVideoId: text("youtube_video_id").notNull(), // Denormalized for easier querying

    snapshotType: text("snapshot_type").$type<"day1" | "day7" | "day30">().notNull(),
    recordedAt: timestamp("recorded_at").defaultNow().notNull(),
    actualViews: integer("actual_views").notNull(),
    baselineViewsAtTime: integer("baseline_views_at_time"), // Frozen snapshot of what baseline was
    performanceMultiplier: real("performance_multiplier"), // actual / baseline
}, (table) => [
    index("snapshot_vault_idx").on(table.vaultIdeaId),
    index("snapshot_yt_id_idx").on(table.youtubeVideoId),
    uniqueIndex("unique_video_snapshot_idx").on(table.youtubeVideoId, table.snapshotType)
]);

export type BaselinePerformance = typeof baselinePerformance.$inferSelect;
export type VideoPerformanceSnapshot = typeof videoPerformanceSnapshots.$inferSelect;

// ─── Payment Events (audit + idempotency) ────────────────────────────────────
// One row per processed payment event. The unique (provider, event_key)
// constraint is the concurrency-safe idempotency mechanism for entitlement
// grants/revocations: claim + user mutation happen in one transaction.
// Never store card data, signatures, or secrets here.
export const paymentEvents = pgTable("payment_events", {
    id: uuid("id").defaultRandom().primaryKey(),
    provider: text("provider").notNull(),
    eventKey: text("event_key").notNull(),
    eventType: text("event_type").notNull(),
    userId: uuid("user_id"),
    plan: text("plan"),
    amount: integer("amount"),
    currency: text("currency"),
    status: text("status").notNull(),
    testMode: boolean("test_mode").notNull().default(false),
    paddleTransactionId: text("paddle_transaction_id"),
    // Deterministic grant -> entitlement linkage for refund association.
    // Set on every grant row; adjustments resolve through it, never by
    // searching user+plan (ambiguous with multiple same-plan subs).
    entitlementId: uuid("entitlement_id"),
    occurredAt: timestamp("occurred_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
    uniqueIndex("payment_events_provider_key_unique").on(table.provider, table.eventKey),
    index("payment_events_user_idx").on(table.userId),
    index("payment_events_created_idx").on(table.createdAt),
    index("payment_events_paddle_txn_idx").on(table.paddleTransactionId),
    index("payment_events_entitlement_idx").on(table.entitlementId),
]);

export type PaymentEvent = typeof paymentEvents.$inferSelect;

// ─── Paddle checkout intents (secure ownership claim) ───────────────────────
// Browser custom_data is not authenticated, so checkout carries only an
// opaque single-use intent token. Only its SHA-256 hash is stored; the
// webhook resolves user/plan/price from this row and consumes it
// atomically with the grant.
export const checkoutIntents = pgTable("checkout_intents", {
    id: uuid("id").defaultRandom().primaryKey(),
    tokenHash: text("token_hash").notNull(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    plan: text("plan").notNull(),
    priceId: text("price_id").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    paddleTransactionId: text("paddle_transaction_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
    uniqueIndex("checkout_intents_token_hash_unique").on(table.tokenHash),
    index("checkout_intents_user_idx").on(table.userId),
]);

export type CheckoutIntent = typeof checkoutIntents.$inferSelect;

// ─── Purchase-specific entitlements ─────────────────────────────────────────
// One row per subscription or one-time purchase. users.tier is a cache of
// the recomputed effective tier across active entitlements, so refunding
// one purchase never revokes unrelated access. A pre-Paddle non-free
// tier is preserved as an explicit source='legacy' entitlement row on
// first Paddle purchase, until an owner-approved transition policy.
export const entitlements = pgTable("entitlements", {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    source: text("source").notNull(), // paddle_subscription | paddle_one_time | legacy
    plan: text("plan").notNull(),
    tier: text("tier").notNull(),
    paddleSubscriptionId: text("paddle_subscription_id"),
    paddleTransactionId: text("paddle_transaction_id"),
    // active | canceled_pending | expired | paused | past_due | refunded | chargeback
    status: text("status").notNull().default("active"),
    currentPeriodEndsAt: timestamp("current_period_ends_at", { withTimezone: true }),
    creditsGranted: integer("credits_granted").notNull().default(0),
    creditsRevoked: integer("credits_revoked").notNull().default(0),
    lastEventAt: timestamp("last_event_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
    uniqueIndex("entitlements_subscription_unique").on(table.paddleSubscriptionId),
    // At most one preserved legacy entitlement per user.
    uniqueIndex("entitlements_legacy_user_unique").on(table.userId)
        .where(sql`source = 'legacy'`),
    uniqueIndex("entitlements_transaction_unique").on(table.paddleTransactionId),
    index("entitlements_user_idx").on(table.userId),
]);

export type Entitlement = typeof entitlements.$inferSelect;

// ─── Pending / manual-review adjustments ────────────────────────────────────
// Adjustments can arrive before the original transaction grant is recorded
// (no ordering guarantee). They are parked here and applied exactly once
// when the grant lands; unidentifiable reversals go to manual_review.
export const pendingAdjustments = pgTable("pending_adjustments", {
    id: uuid("id").defaultRandom().primaryKey(),
    adjustmentId: text("adjustment_id").notNull(),
    transactionId: text("transaction_id").notNull(),
    action: text("action").notNull(),
    amount: integer("amount"),
    currency: text("currency"),
    occurredAt: timestamp("occurred_at", { withTimezone: true }),
    status: text("status").notNull().default("pending"), // pending | applied | manual_review
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    appliedAt: timestamp("applied_at", { withTimezone: true }),
}, (table) => [
    uniqueIndex("pending_adjustments_adjustment_unique").on(table.adjustmentId),
    index("pending_adjustments_txn_idx").on(table.transactionId),
    index("pending_adjustments_status_idx").on(table.status),
]);

export type PendingAdjustment = typeof pendingAdjustments.$inferSelect;

// ─── Research MCP foundation ────────────────────────────────────────────────
// Compliant research runs: owner-only YouTube API data, user-supplied vidIQ
// manual imports (private per user, never shared cross-tenant), external-web
// references and user-supplied video content. No automated browsing/scraping
// of YouTube, no vidIQ MCP/API/AI-credit use, no cross-owner aggregation of
// YouTube API data. evidence_sources.expires_at carries the 30-day retention
// deadline for YouTube API data (null = no policy expiry, e.g. user imports).
export const researchRuns = pgTable("research_runs", {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    channelId: uuid("channel_id").references(() => channels.id, { onDelete: "set null" }),
    goal: text("goal").notNull(),
    language: text("language").notNull(),
    regions: jsonb("regions").$type<string[]>().notNull().default([]),
    audience: text("audience").notNull(),
    format: text("format").notNull(),
    // shorts | long_form | both — explicit per run, never a silent default.
    // Null while clarification_needed: the run waits for the user's answer
    // to "Should this research focus on Shorts, long-form videos, or both?"
    contentMode: text("content_mode"),
    clarificationNeeded: boolean("clarification_needed").notNull().default(false),
    // intake | niche | sample_plan | evidence | analysis | plan | report | production
    phase: text("phase").notNull().default("intake"),
    // active | paused | cancelled | completed
    status: text("status").notNull().default("active"),
    progress: integer("progress").notNull().default(0),
    blockers: jsonb("blockers").$type<string[]>().notNull().default([]),
    retryCount: integer("retry_count").notNull().default(0),
    reportVersion: integer("report_version").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
    index("research_runs_user_idx").on(table.userId),
    index("research_runs_user_status_idx").on(table.userId, table.status),
    index("research_runs_channel_idx").on(table.channelId),
]);

export const nicheCandidates = pgTable("niche_candidates", {
    id: uuid("id").defaultRandom().primaryKey(),
    runId: uuid("run_id").notNull().references(() => researchRuns.id, { onDelete: "cascade" }),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    parentId: uuid("parent_id"),
    // broad | sub | hyper
    level: text("level").notNull(),
    title: text("title").notNull(),
    rationale: text("rationale").notNull(),
    // observation = directly supported by evidence; interpretation = inferred
    label: text("label").notNull().default("interpretation"),
    evidenceIds: jsonb("evidence_ids").$type<string[]>().notNull().default([]),
    score: real("score"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
    index("niche_candidates_run_idx").on(table.runId),
    index("niche_candidates_user_run_idx").on(table.userId, table.runId),
]);

export const evidenceSources = pgTable("evidence_sources", {
    id: uuid("id").defaultRandom().primaryKey(),
    runId: uuid("run_id").notNull().references(() => researchRuns.id, { onDelete: "cascade" }),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    // youtube_owner | vidiq_manual_import | licensed_provider | external_web | video_content | user_supplied
    sourceType: text("source_type").notNull(),
    // search | video | channel | article | transcript | other
    pageType: text("page_type"),
    reference: text("reference"),
    provenance: jsonb("provenance").$type<Record<string, unknown>>().notNull().default({}),
    observedAt: timestamp("observed_at", { withTimezone: true }),
    fetchedAt: timestamp("fetched_at", { withTimezone: true }),
    // Retention deadline (YouTube API data: fetched_at + 30 days). Rows past
    // this instant must be deleted by the retention sweep.
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    confidence: text("confidence").notNull().default("medium"),
    isPrivate: boolean("is_private").notNull().default(true),
    rawRef: text("raw_ref"),
    sanitizedFields: jsonb("sanitized_fields").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
    index("evidence_sources_run_idx").on(table.runId),
    index("evidence_sources_user_run_idx").on(table.userId, table.runId),
    index("evidence_sources_expires_idx").on(table.expiresAt),
    index("evidence_sources_source_type_idx").on(table.sourceType),
]);

export const competitorReferences = pgTable("competitor_references", {
    id: uuid("id").defaultRandom().primaryKey(),
    runId: uuid("run_id").notNull().references(() => researchRuns.id, { onDelete: "cascade" }),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    reference: text("reference").notNull(),
    sourceType: text("source_type").notNull(),
    notes: text("notes"),
    evidenceId: uuid("evidence_id").references(() => evidenceSources.id, { onDelete: "set null" }),
    fields: jsonb("fields").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
    uniqueIndex("competitor_references_run_reference_unique").on(table.runId, table.reference),
    index("competitor_references_user_run_idx").on(table.userId, table.runId),
]);

export const videoSamples = pgTable("video_samples", {
    id: uuid("id").defaultRandom().primaryKey(),
    runId: uuid("run_id").notNull().references(() => researchRuns.id, { onDelete: "cascade" }),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    competitorId: uuid("competitor_id").references(() => competitorReferences.id, { onDelete: "set null" }),
    evidenceId: uuid("evidence_id").references(() => evidenceSources.id, { onDelete: "set null" }),
    reference: text("reference").notNull(),
    title: text("title"),
    format: text("format"),
    // shorts | long_form | unknown — classified from duration/import
    // fields only; unknown stays unknown, never inferred from the run mode.
    formatClass: text("format_class").notNull().default("unknown"),
    durationSeconds: integer("duration_seconds"),
    // metadata_only | screenshot_only | notes_only | transcript_supplied
    // Never "watched" unless authorized content was actually reviewed.
    reviewLevel: text("review_level").notNull().default("metadata_only"),
    fields: jsonb("fields").$type<Record<string, unknown>>().notNull().default({}),
    notes: text("notes"),
    thumbnailRef: text("thumbnail_ref"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
    index("video_samples_run_idx").on(table.runId),
    index("video_samples_user_run_idx").on(table.userId, table.runId),
    index("video_samples_competitor_idx").on(table.competitorId),
]);

export const analysisResults = pgTable("analysis_results", {
    id: uuid("id").defaultRandom().primaryKey(),
    runId: uuid("run_id").notNull().references(() => researchRuns.id, { onDelete: "cascade" }),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    version: integer("version").notNull().default(1),
    evidenceStrength: text("evidence_strength").notNull().default("low"),
    result: jsonb("result").$type<Record<string, unknown>>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
    index("analysis_results_user_run_idx").on(table.userId, table.runId),
]);

export const videoPlans = pgTable("video_plans", {
    id: uuid("id").defaultRandom().primaryKey(),
    runId: uuid("run_id").notNull().references(() => researchRuns.id, { onDelete: "cascade" }),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    version: integer("version").notNull().default(1),
    plan: jsonb("plan").$type<Record<string, unknown>>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
    index("video_plans_user_run_idx").on(table.userId, table.runId),
]);

export const productionManifests = pgTable("production_manifests", {
    id: uuid("id").defaultRandom().primaryKey(),
    runId: uuid("run_id").notNull().references(() => researchRuns.id, { onDelete: "cascade" }),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    style: text("style").notNull(),
    // proposal_only until the user separately authorizes production work
    status: text("status").notNull().default("proposal_only"),
    manifest: jsonb("manifest").$type<Record<string, unknown>>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
    index("production_manifests_user_run_idx").on(table.userId, table.runId),
]);

// Scoped service tokens for MCP/agent access. Only the SHA-256 hash is
// stored; the raw token is shown to the user once at creation.
export const researchTokens = pgTable("research_tokens", {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    name: text("name"),
    tokenHash: text("token_hash").notNull(),
    scopes: jsonb("scopes").$type<string[]>().notNull().default([]),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
    uniqueIndex("research_tokens_token_hash_unique").on(table.tokenHash),
    index("research_tokens_user_idx").on(table.userId),
]);

// Fixed-window rate-limit buckets for the opt-in PostgreSQL limiter
// (staging only, RESEARCH_RATE_LIMITER=postgres; production still
// requires Upstash — see src/lib/research/rate-limit.ts). One row per
// (bucket key, window); increments are a single atomic upsert.
export const rateLimitBuckets = pgTable("rate_limit_buckets", {
    bucketKey: text("bucket_key").notNull(),
    windowStart: timestamp("window_start", { withTimezone: true }).notNull(),
    count: integer("count").notNull().default(0),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
}, (table) => [
    uniqueIndex("rate_limit_buckets_key_window_unique")
        .on(table.bucketKey, table.windowStart),
    index("rate_limit_buckets_expires_idx").on(table.expiresAt),
]);

export type ResearchRun = typeof researchRuns.$inferSelect;
export type NicheCandidate = typeof nicheCandidates.$inferSelect;
export type EvidenceSource = typeof evidenceSources.$inferSelect;
export type CompetitorReference = typeof competitorReferences.$inferSelect;
export type VideoSample = typeof videoSamples.$inferSelect;
export type AnalysisResult = typeof analysisResults.$inferSelect;
export type VideoPlan = typeof videoPlans.$inferSelect;
export type ProductionManifest = typeof productionManifests.$inferSelect;
export type ResearchToken = typeof researchTokens.$inferSelect;
