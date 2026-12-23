# GapTuber Approval Requirements

**Status:** Pre-implementation audit. No code modified.
**Scope:** All YouTube-dependent behaviours in `app/` and `extension/`.
**Purpose:** Enumerate every feature that requires written YouTube approval, formal consent, or policy-amendment acceptance before Research Studio or any commercial expansion.

---

## 1. YouTube API Services Terms — Written Approval Required

| # | Feature | File reference | Why approval is required |
|---|---------|----------------|--------------------------|
| 1 | **Commercial derivative scoring service** — credits-gated gap scans returning composite gap scores, velocity, saturation, frustration, competition, revenue estimates | `app/src/app/api/analyze/route.ts`, `app/src/lib/engine/scoring.ts`, `app/src/lib/engine/outcome-learning.ts` | Charging for access to scores derived from YouTube Data API data is a commercial derivative service. Requires approval under API Services Terms (no sale of API data without permission). |
| 2 | **Cross-channel competitor aggregation** — competitor monitors, outlier detections, competition difficulty scores aggregating third-party channel/video performance | `app/src/db/schema.ts:260-294` (`competitorMonitors`, `competitorInsights`), `app/src/lib/engine/scoring.ts:569` (`computeCompetitionScore`), `app/src/lib/engine/scoring.ts:818-838` (outlier engine) | Aggregating and ranking third-party channel performance beyond individual user context is cross-channel data use requiring written approval. |
| 3 | **Revenue estimation / earnings projections** — CPM-based monthly revenue estimates shown to users | `app/src/lib/engine/scoring.ts:728` (`estimateRevenue`), `app/src/app/api/channel-analyze/route.ts:368-392` | Presenting estimated creator earnings derived from public views may fall under earnings-claim and monetisation-data restrictions. |
| 4 | **Outcome-learning loop** — day-1/7/30 multipliers adjusting future recommendations based on measured linked-video outcomes | `app/src/lib/engine/outcome-learning.ts`, `app/src/db/schema.ts:338-342` (`ideaVault.outcomeMultipliers`), `app/src/db/schema.ts:378-392` (`videoPerformanceSnapshots`) | Closed-loop calibration on creator outcomes is a derived-metrics use case requiring formal acceptance of the derived-metrics policy amendment. |
| 5 | **Sentiment / frustration analysis of YouTube comments** — NLP classification of comments into pain points and frustration signals | `app/src/lib/engine/scoring.ts:294` (`computeFrustrationScore`), `extension/src/content/content.ts:243-274` (DOM comment scraping) | Comments are user-generated content; analysing them at scale for commercial sentiment scoring requires comment-data handling approval and user consent. |
| 6 | **Custom channel health scores** — proprietary velocity, hit-rate, consistency, engagement scores not provided by YouTube | `app/src/lib/engine/channel-prompts.ts`, `app/src/app/api/channel-analyze/route.ts:496-509` | Proprietary scores derived from API data presented as channel diagnostics are derived metrics requiring review. |

---

## 2. Extension-Specific Approvals (Manifest V3 + YouTube)

| # | Behaviour | File reference | Approval needed |
|---|-----------|----------------|-----------------|
| 7 | **DOM scraping of YouTube pages** (videos, search, comments, current video) | `extension/src/content/content.ts:105-457` | Scraping youtube.com pages is outside the API; written approval required for any continued DOM-derived data in a commercial extension. Redesign recommended (see `docs/EXTENSION_REDESIGN.md`). |
| 8 | **Injected UI on YouTube search results** (Search Companion) | `extension/src/content/content.ts:658-774` | Third-party UI injected into YouTube pages requires branding/embedding approval. |
| 9 | **Automated scroll / lazy-load forcing** | `extension/src/content/content.ts:444-457` | Automated interaction with YouTube UI to extract data may violate no-automated-access clauses. |
| 10 | **Session-cookie harvesting for background polling** | `extension/src/background/background.ts:57-69`, `extension/src/sidebar/sidebar.ts:407-432` | Reusing next-auth session cookies in a background worker exceeds the signed-in tab context; requires auth-review approval. Replace with `chrome.identity` OAuth. |
| 11 | **Background trend polling every 6h** | `extension/src/background/background.ts:31-131` | Periodic background server calls using user identity; requires disclosure and OAuth-based auth. |
| 12 | **Active-tab hijack to competitor URLs** | `extension/src/sidebar/sidebar.ts:278-290` | Programmatic navigation of user's active tab requires explicit per-action user consent. |

---

## 3. Derived-Metrics Policy Amendment Acceptance

The following constitute **derived metrics** under a hypothetical YouTube derived-metrics policy amendment. Acceptance of the amendment + formal compliance approval is required before these are exposed commercially:

| Derived metric | Inputs | File |
|----------------|--------|------|
| Composite Gap Score | velocity + saturation + frustration + competition + engagement + channel lift | `scoring.ts:908` |
| Revenue Estimate | views × niche CPM × monetized rate × creator share | `scoring.ts:728`, `channel-analyze/route.ts:368` |
| Channel Health Score (velocity/consistency/hit-rate/engagement) | scraped video stats | `channel-prompts.ts`, `channel-analyze/route.ts:466-509` |
| Outcome-Learning Adjustment (±15% cap) | linked video day-1/7/30 multipliers | `outcome-learning.ts:54-76` |
| Competition Difficulty (Easy…Very Hard) | competitor subscriber/view data | `scoring.ts:569` |
| Content Opportunity Gap Index | clusterName + market search data | `channel-analyze/route.ts:419-476` |

---

## 4. Consent and Disclosure Requirements

| Requirement | Current state | File | Gap |
|-------------|---------------|------|-----|
| User consent before sending comments to AI | Not captured | `extension/src/sidebar/sidebar.ts:1153`, `app/src/app/api/gap-scanner/route.ts` | **Missing.** Add consent checkbox/flow before comment mining. |
| Privacy policy disclosure of YouTube data use | Not present in repo | N/A | **Missing.** Create privacy policy listing API scopes, data classes, retention. |
| Terms of service covering derived scores & revenue estimates | Not present in repo | N/A | **Missing.** Create ToS. |
| OAuth scope justification (`youtube.readonly`, `yt-analytics.readonly`) | Declared in `auth.ts:15-27` | `app/src/auth.ts` | Present but must be disclosed in consent screen and privacy policy. |
| Right to delete user data + OAuth revocation cleanup | No revocation webhook; tokens persist indefinitely | `app/src/db/queries.ts:120-151`, `app/src/auth.ts` | **Missing.** Add token revocation on disconnect and user data deletion endpoint. |
| Retention limits | None (all tables indefinite) | `app/src/db/schema.ts` | **Missing.** Add retention policy + deletion jobs. |

---

## 5. Commercial SaaS Readiness — Approval Checklist

| Item | Status | File | Action |
|------|--------|------|--------|
| OAuth consent screen verified (Google) | Not verified | `app/src/auth.ts` | Publish/verify consent screen; add `https://www.gaptuber.app/api/auth/callback/google` redirect URI. |
| `NEXT_PUBLIC_APP_URL=https://www.gaptuber.app` | Configured in `.env.example` only | `app/.env.example` | Set in production hosting. |
| Payment provider fully configured (Razorpay or Lemon Squeezy) | Not configured | `app/.env.example`, `scripts/check-production.mjs:47-60` | Complete one provider + signed webhook before launch. |
| `CRON_SECRET` set | Optional in env, required in production check | `app/.env.example:30`, `app/scripts/check-production.mjs:18` | Set >=32 random chars. |
| `TOKEN_ENCRYPTION_KEY` stable | 64-hex required | `app/.env.example:23`, `app/src/lib/token-crypto.ts` | Generate once; never rotate after storing tokens. |
| Upstash Redis configured | Optional | `app/.env.example:26-27` | Required for rate limiting + cache in production. |
| Sentry DSN | Optional | `app/.env.example:54` | Recommended for production error visibility. |
| `npm run production:check` passes | Not run | `app/scripts/check-production.mjs` | Run with production env loaded before release. |
| YouTube API quota management | 3 API keys, random rotation | `app/src/lib/youtube-server.ts:45-60` | Monitor quota; implement per-tier limits (TODO in `rate-limit.ts:121`). |

---

## 6. Items Explicitly NOT Approved by This Audit

This audit does **not** grant approval for:
- Continued DOM scraping of youtube.com in a commercial extension.
- Injected UI on YouTube pages.
- Session-cookie reuse in background workers.
- Sale of derived scores without written YouTube approval.
- Cross-channel competitor aggregation without written approval.
- Revenue projections presented to users without review.

Each of these must be addressed through the redesign in `docs/EXTENSION_REDESIGN.md` and formal YouTube developer approval before Research Studio launch.
