# GapTuber Deterministic Scoring — Policy Review

**Status:** Pre-implementation audit. Algorithms preserved; no code modified.
**Scope:** `app/src/lib/engine/scoring.ts`, `app/src/lib/engine/outcome-learning.ts`, `app/src/lib/engine/market-intelligence.ts`, `app/src/lib/engine/channel-prompts.ts`, `app/src/lib/engine/channel-schemas.ts`, `app/src/lib/engine/ai-grounding.ts`.
**Rule:** Existing algorithms are preserved in this audit. This document classifies each metric against YouTube policy considerations and flags derived-metrics approval requirements.

---

## 1. Metric Inventory — `scoring.ts`

| Metric | File:Function | Input data | Calculation method | Storage behaviour | Policy classification |
|--------|---------------|------------|-------------------|-------------------|----------------------|
| Velocity Score | `scoring.ts:170` `computeVelocityScore` | VideoData[] (views, uploadDate, subscriberCount optional) | views/days × exponential decay (half-life 60d); viralityRatio = views/subscribers; baseScore = min(10, log10(maxDecayedVelocity)*1.8) + viralityBonus | Returned in `GapCandidate.scores.velocityScore`; stored inside `scans.result` JSONB | Derived from public video stats. Custom channel score. |
| Avg Virality Ratio | `scoring.ts:196` | same | mean(views/subscribers) across videos | Inside score breakdown | Derived metric (views normalised by subscriber count) |
| Saturation Score | `scoring.ts:230` `computeSaturationScore` | SearchResult[] (views, uploadDate, channel, subscriberCount) | 10 − log1p(recent30d)*1.8 − log1p(last90d)*0.6 − channelDiversityRatio*3 − viewConcentration*2 − subscriber penalty | `GapCandidate.scores.saturationScore`; inside `scans.analytics.saturation` | Competition metric from public search sample. Cross-channel aggregation. |
| Frustration Score | `scoring.ts:294` `computeFrustrationScore` | CommentData[] (text, likeCount) | Weighted phrase matching (FRUSTRATION_PHRASES list); Wilson score lower bound for small sets; implicit boost from short/question comments | `GapCandidate.scores.frustrationScore`; inside `scans.analytics.frustration` | Sentiment analysis of user-generated comments. Requires care with comment data handling. |
| Verbatim Questions | `scoring.ts:324` | high-liked question comments | Extract first clause up to "?", max 60 chars, strip filler | `frustration.verbatimQuestions` | User-generated content excerpts. |
| Freshness Gap Score | `scoring.ts:428` `computeFreshnessGapScore` | VideoData[] | High-performing (>50K views) with no recent uploads → score 10; upload gap days → score 5; else low | `GapCandidate.scores.freshnessGapScore` | Derived from public video metadata. |
| Engagement Score | `scoring.ts:487` `computeEngagementScore` | VideoData[] (likes, views, comments) | likeRate/0.05, commentRate/0.005, Wilson lower bound on like/view; weighted sum /10 | `GapCandidate.scores.engagementScore`; inside `scans.analytics.engagement` | Derived engagement metric. |
| Trend Momentum | `scoring.ts:526` `computeTrendMomentum` | VideoData[] sorted by date | EMA7/EMA21 crossover ratio on views/day; accelerating/stable/decelerating | `GapCandidate.scores.trendMomentum`; inside `scans.analytics.trend` | Trend classification from public data. |
| Competition Score | `scoring.ts:569` `computeCompetitionScore` | SearchResult[] | 10 − subscriber penalties (4/3/2/1) − view dominance penalties − engagement penalties − result-count penalty | `GapCandidate.scores.competitionScore`; inside `scans.analytics.competition` | Competition/difficulty metric. Cross-channel aggregation. |
| Composite Score | `scoring.ts:908` | all sub-scores + channelLiftData | Weighted sum: lift(0.30) + pace(0.25) + crossChannel(0.20) + competition(0.10) + unmetDemand(0.10) + engagement(0.05); redistributed when lift data absent | `GapCandidate.scores.compositeScore`; top gap score shown in extension UI | **Custom aggregated opportunity score.** Derived-metrics candidate. |
| Confidence | `scoring.ts:797` | video count, comment count, search count | videoConf (0-0.4) + commentConf (0-0.3) + searchConf (0-0.3), capped at 1 | `GapCandidate.scores.confidence` | Data-quality weight, not YouTube metric. |
| Classification | `scoring.ts:807` | outlierCount, channelLiftData, velocity, freshnessGap, competition, engagement | BREAKOUT / EMERGING / EVERGREEN / WATCH based on outlier thresholds | `GapCandidate.classification` | Derived categorisation. |
| Outlier Strength | `scoring.ts:890-892` | channelLiftData | min(10, averageChannelLift * 1.5) | Inside composite weight | Channel-lift derived metric. |
| Cross-Channel Signal | `scoring.ts:906` | uniqueChannelCount | min(10, uniqueChannelCount * 3.3) | Inside composite weight | Cross-channel aggregation metric. |
| Revenue Estimate | `scoring.ts:728` `estimateRevenue` | views, niche string | CPM range by niche × monetizedViewRate(0.45) × creatorShare(0.55) /1000 | `scans.analytics.revenueEstimate`; channel-analyze revenue block | **Estimated earnings projection.** High-sensitivity derived metric. |
| Upload Schedule | `scoring.ts:661` `computeOptimalUploadSchedule` | VideoData[] (uploadDate UTC) | day/hour with max avg views | `scans.analytics.uploadSchedule` | Publishing-time correlation from public timestamps. |
| Tag Generation | `scoring.ts:614` `generateOptimalTags` | keyword, videos, topKeywords | keyword + variations + top title words + frustration keywords; capped at 30 | `scans.analytics.suggestedTags` | Metadata suggestion. |
| View Estimation | `scoring.ts:767` `estimateVideoViews` | velocity, saturation, competition, avgChannelViews | opportunityMultiplier × base × {0.5, 1.5, 4} | Returned per candidate as `estimatedViews` | Forward-looking projection. |
| Market Intelligence | `scoring.ts:1115` `computeMarketIntelligence` | topic, videos, searchResults, comments | demandScore = velocity*3 + engagement*2 + trend*2.5 + frustration*1.5 + (10−saturation)*1; yearly views projection | Returned to channel-analyze flow | Aggregate market verdict. |

### 1.1 Channel-Level Metrics — `channel-prompts.ts` / `channel-analyze/route.ts`

| Metric | File | Input | Calculation | Policy classification |
|--------|------|-------|-------------|----------------------|
| View Velocity | `channel-prompts.ts` `computeChannelMetrics` | scraped videos | views/time distribution | Custom channel score |
| Upload Consistency | `channel-prompts.ts` | upload dates | cadence regularity | Custom channel score |
| Hit Rate | `channel-prompts.ts` | top 3 vs median views | ratio | Custom channel score |
| Engagement Score | `channel-analyze/route.ts:508` | avgLikes, avgComments, avgViews | rates | Custom channel score |
| Topic Uniqueness | `channel-prompts.ts` | video titles | TF-IDF-like word frequency | Derived channel metric |
| SEO / Uniqueness / Growth per keyword | `channel-analyze/route.ts:293-334` | market context + channel metrics | computeMarketSEOScore, computeMarketUniquenessScore, channelGrowthBase blend | Per-keyword derived scores |
| Gap Score per keyword | `channel-analyze/route.ts:318` | seo*0.40 + growth*0.30 + uniqueness*0.30 | composite | **Custom aggregated opportunity score** |
| Revenue (channel) | `channel-analyze/route.ts:368-392` | recentAvgViews, postsPerWeek, niche CPM | monthlyViews × monetizedRate × CPM × creatorShare | **Estimated earnings projection** |
| Content Opportunity Gaps | `channel-analyze/route.ts:419-476` | clusterName + market data | trendingAcceleration × 0.55 + competitionGap × 0.45 | Derived gap metric |

---

## 2. Outcome Learning — `outcome-learning.ts`

| Element | File:Line | Input | Calculation | Storage | Policy classification |
|---------|-----------|-------|-------------|---------|----------------------|
| selectMostMatureOutcome | outcome-learning.ts:35 | outcomeMultipliers {day1, day7, day30} | Prefers day30 (maturity 1), then day7 (0.65), then day1 (0.35); winsorised to [0.25, 4] | In-memory | Derived multiplier from linked video outcomes |
| summarize | outcome-learning.ts:54 | MatureOutcome[] | Geometric mean of multipliers; maturity-weighted confidence; adjustment = min(1.15, max(0.85, 1+(boundedObserved−1)*0.25*confidence)) | In-memory → `OutcomeLearningProfile` | Conservative calibration (±15% cap) |
| buildOutcomeLearningProfile | outcome-learning.ts:78 | OutcomeLearningRecord[] | Groups by signal referenceId; global if ≥5 outcomes, per-signal if ≥3 | `channels.marketSnapshot` or derived context | Learned ranking adjustment |
| getOutcomeAdjustment | outcome-learning.ts:109 | profile, signal | signal-specific or global fallback | Runtime only | Ranking adjustment applied to recommendations |
| formatOutcomeLearningContext | outcome-learning.ts:114 | profile | Human-readable string for AI prompt | Prompt context | Disclosure text for AI |

**Outcome data is stored in:**
- `ideaVault.outcomeMultipliers` (`schema.ts:338-342`) — day1/day7/day30 multipliers per idea
- `videoPerformanceSnapshots` (`schema.ts:378-392`) — day1/7/30 actual views vs baseline
- `baselinePerformance` (`schema.ts:358-376`) — frozen baseline from up to 15 prior videos

---

## 3. Policy Classification Summary

### 3.1 Metrics that are direct derivations of public YouTube Data API data (lower risk)
- Velocity, Saturation, Engagement, Trend Momentum, Competition, Freshness Gap, Upload Schedule, View Estimation, Tags, Market Intelligence components.

These use publicly available video/search/channel statistics via API v3. The risk is in **commercial derivative use** and **cross-channel aggregation**, not in the calculation itself.

### 3.2 Metrics requiring derived-metrics policy amendment review (higher risk)

| Feature | Why it triggers derived-metrics concern | File |
|---------|----------------------------------------|------|
| Composite / Gap Score | Aggregates multiple public signals into a single proprietary opportunity score presented as actionable guidance | `scoring.ts:908`, `channel-analyze/route.ts:318` |
| Revenue Estimate | Projects creator earnings from public views + niche CPM assumptions; can be perceived as income representation | `scoring.ts:728`, `channel-analyze/route.ts:368-392` |
| Outcome-Learning Multipliers | Adjusts future recommendations based on observed linked-video performance; closed-loop learning on creator outcomes | `outcome-learning.ts`, `schema.ts:338-342` |
| Frustration / Sentiment Analysis | NLP classification of user comments into "frustrated/pain-point" categories | `scoring.ts:294` |
| Channel-Level Custom Scores (Velocity, Hit Rate, Consistency) | Proprietary channel health scores not provided by YouTube | `channel-prompts.ts`, `channel-analyze/route.ts:496-509` |
| Competitor Watchtower / Outlier Detection | Aggregates third-party channel/video performance into comparative rankings | `scoring.ts:818-838`, `schema.ts:260-294`, `schema.ts:67-81` |

### 3.3 Features requiring formal compliance approval (written)

Under the YouTube API Services Terms and any derived-metrics policy amendment:

1. **Commercial sale/access to derived scores** — GapTuber charges credits for scans that return composite gap scores, revenue estimates, and channel health scores. This is a commercial derivative service built on YouTube data.
2. **Cross-channel aggregation** — `competitorMonitors`, `outlierDetections`, `computeCompetitionScore` aggregate third-party channel performance into comparative difficulty/opportunity rankings.
3. **Sentiment analysis of comments** — `computeFrustrationScore` classifies user comments; comment data is user-generated content with stricter handling requirements.
4. **Revenue projections** — `estimateRevenue` and channel-analyze revenue blocks present estimated earnings, which may fall under earnings-claim restrictions.
5. **Outcome-learning loop** — Adjusting recommendations based on measured video outcomes creates a feedback loop on creator performance data.

---

## 4. Algorithm Preservation Note

All functions listed above remain unchanged in the codebase. This audit does not modify:
- `scoring.ts` (all 30+ exported functions)
- `outcome-learning.ts` (OUTCOME_LEARNING_VERSION "outcome-v1", ±15% cap, geometric mean)
- `market-intelligence.ts` (fetchMarketData, computeMarketSEOScore, etc.)
- `channel-prompts.ts` / `channel-schemas.ts` (channel metrics, ContentCluster schema)
- `ai-grounding.ts` (factual integrity rules)

Any future redesign must either preserve these algorithms behind an approval boundary or replace them with API-compliant alternatives.
