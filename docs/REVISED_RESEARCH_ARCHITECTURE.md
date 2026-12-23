# GapTuber Research Studio — Revised Compliant Architecture

**Status:** Proposal only. No code modified. No production deployment.
**Scope:** `app/` (Next.js + Neon + Drizzle) and `extension/` (Manifest V3).
**Goal:** Separate five data classes and preserve working features within an approval boundary.

---

## 1. Five-Class Data Separation

| Class | Definition | Source in GapTuber | Storage table | Access rule |
|-------|------------|--------------------|---------------|-------------|
| **1 — Official YouTube API data** | Public data from YouTube Data API v3 (video stats, search, channels, comment threads) | `app/src/lib/youtube-server.ts` | `scans.rawData`, `videoMetricSnapshots`, `outlierDetections`, `competitorInsights` | Server-side only; API keys; quota-managed; no raw-data resale. |
| **2 — Independently licensed market data** | Third-party data under separate licences (Exa neural search, Filmot captions) | `app/src/lib/ai-grounding.ts`, `.env.example: EXA_API_KEY, FILMOT_API_KEY` | Not currently persisted; injected into AI prompts | Optional enrichment; clearly labelled as licensed third-party data. |
| **3 — Creator-owned Analytics** | Private YouTube Analytics via OAuth `yt-analytics.readonly` | OAuth scope requested in `app/src/auth.ts:21` | Not yet wired to schema | Requires separate OAuth consent; stored only with user consent; deletable on revocation. |
| **4 — User-supplied research material** | Keywords, channel URLs, SEO title/description/tags, chat messages | Extension sidebar inputs; `app/src/app/api/seo-audit/`, `app/src/app/api/tag-generator/`, `app/src/app/api/aurabot/` | `ideaVault` (user-entered ideas), `botChats`/`botMessages` | User-owned; exportable; deletable on request. |
| **5 — AI-generated interpretation** | Groq outputs + deterministic scoring | `app/src/lib/engine/scoring.ts`, `app/src/app/api/analyze/route.ts:228`, `app/src/app/api/channel-analyze/route.ts:201` | `scans.result`, `scans.analytics`, `ideaVault.recommendationSignals` | Labelled as AI interpretation; not a source of fact; provenance tracked. |

---

## 2. Revised Component Architecture

```
┌──────────────────────────────────────────────────────────────────────────────┐
│                         RESEARCH STUDIO LAYER (web app)                       │
│  Next.js 16 + React 19 + Tailwind + Drizzle + Neon (server-side only)        │
├──────────────────────────────────────────────────────────────────────────────┤
│  API Routes (authenticated, credit-gated):                                    │
│  • POST /api/research/scan       — Class 1 API data + Class 5 AI gap output   │
│  • POST /api/research/channel    — Class 1 + Class 3 (Analytics, consented)   │
│  • POST /api/research/comments   — Class 1 commentThreads (consent required)  │
│  • POST /api/research/seo-audit  — Class 4 input + Class 5 AI output          │
│  • POST /api/research/tags       — Class 4 input + Class 5 AI output          │
│  • POST /api/research/save-idea  — Class 4 + Class 5 → ideaVault              │
│  • POST /api/keyword-trend       — Class 1 only (background-safe)             │
└──────────────────────────────────────────────────────────────────────────────┘
                                    │
                                    ▼ (YouTube Data API v3, server-side)
┌──────────────────────────────────────────────────────────────────────────────┐
│  YouTube Data API v3 (Class 1) — search.list, videos.list, commentThreads,   │
│  channels.list. Quota-managed via 3 API keys + Upstash Redis cache (1h).      │
└──────────────────────────────────────────────────────────────────────────────┘
                                    │
                                    ▼ (Groq AI, Class 5)
┌──────────────────────────────────────────────────────────────────────────────┐
│  Groq (gpt-oss-*) — JSON gap/channel/seo/tag outputs, temperature 0.2,       │
│  key rotation across GROQ_API_KEY/2/3. AI output labelled as interpretation. │
└──────────────────────────────────────────────────────────────────────────────┘
                                    │
                                    ▼ (Neon Postgres)
┌──────────────────────────────────────────────────────────────────────────────┐
│  Persistence (Class 1 raw data, Class 4 user data, Class 5 AI output)        │
│  • users, channels (encrypted OAuth tokens)                                  │
│  • scans (rawData + result + analytics, provenance-tagged)                   │
│  • ideaVault (outcomeMultipliers, youtubeVideoId link)                       │
│  • videoMetricSnapshots / baselinePerformance (outcome learning)             │
│  • botChats / botMessages (AuraBot)                                          │
└──────────────────────────────────────────────────────────────────────────────┘
                                    ▲
                                    │
┌──────────────────────────────────────────────────────────────────────────────┐
│                         EXTENSION (Manifest V3, side panel)                   │
│  • chrome.identity OAuth (Bearer token) — no cookie harvesting               │
│  • Side panel UI only — no YouTube DOM injection, no auto-scroll             │
│  • Content script reduced to optional message relay (no scraping)            │
│  • Background alarms — trend checks via Bearer token, 6h interval            │
│  • chrome.storage.local with TTL + clear-on-uninstall                        │
└──────────────────────────────────────────────────────────────────────────────┘
```

---

## 3. Feature Disposition

| Feature | Disposition | Rationale | File references |
|---------|-------------|-----------|-----------------|
| Gap Scan (API-driven) | **Keep, redesign** | Move competitor video fetch from extension DOM scraping to server YouTube Data API v3. | `api/analyze/route.ts`, `scoring.ts`, `extension/src/sidebar/sidebar.ts:1250` |
| Channel Analysis | **Keep, redesign** | Server fetches channel/video stats via API; extension sends only channel ID/handle. | `api/channel-analyze/route.ts`, `channel-prompts.ts` |
| Comment Mining | **Redesign or remove** | Replace DOM comment scraping with `commentThreads.list` API + explicit user consent. | `api/gap-scanner/route.ts`, `content.ts:243-274` |
| SEO Audit | **Keep** | User-supplied text + Groq; no YouTube page interaction. | `api/seo-audit/`, `sidebar.ts:1528` |
| Tag Generator | **Keep** | User-supplied keyword + API search results; no page scraping. | `api/tag-generator/`, `sidebar.ts:1725` |
| Save Idea to Vault | **Keep** | Persists Class 4 + Class 5 data to `ideaVault`. | `api/save-idea/route.ts`, `schema.ts:302-351` |
| AuraBot Chat | **Keep** | Class 4 user messages + Class 5 AI replies; `botChats`/`botMessages`. | `api/aurabot/`, `api/chat/` |
| Watchtower / Competitor Monitor | **Needs approval** | Cross-channel aggregation of third-party channels. | `api/watchtower/`, `schema.ts:260-294` |
| Outcome Learning | **Needs approval** | Derived-metrics amendment; ±15% cap preserved. | `outcome-learning.ts`, `schema.ts:338-342` |
| Revenue Estimate | **Needs approval** | Earnings projection from public views. | `scoring.ts:728`, `channel-analyze/route.ts:368` |
| Search Companion (injected UI) | **Remove** | Injected UI on YouTube pages; move stats to side panel. | `content.ts:658-774` |
| Background trend polling | **Redesign** | `chrome.identity` OAuth instead of session cookies. | `background.ts:31-131` |
| Auto-scroll lazy-load | **Remove** | Automated UI interaction. | `content.ts:444-457` |

---

## 4. Provenance Tagging (New Schema Guidance)

Add a `provenance` JSONB field to every result-storing table, recording which of the five classes contributed each field:

```ts
// Example addition to scans table (conceptual, not applied to codebase)
provenance: {
  videoStats: "youtube_api_v3",      // Class 1
  comments: "youtube_api_v3",        // Class 1 (after redesign)
  aiGaps: "groq_ai",                 // Class 5
  scores: "deterministic_engine",    // Class 5
  userKeyword: "user_supplied",      // Class 4
  licensedMarket: "exa" | null       // Class 2
}
```

`ScanAnalytics.provenance` already exists at `schema.ts:197-212` but is not consistently applied; extend it to all write paths.

---

## 5. OAuth and Consent Flows

| Flow | Scope | Consent point | File |
|------|-------|---------------|------|
| Primary sign-in | `youtube.readonly`, `yt-analytics.readonly` | Google consent screen at sign-in | `auth.ts:15-27` |
| Comment analysis (if retained) | Additional user consent | Extension checkbox before `commentThreads.list` call | New UI in `sidebar.ts` |
| Channel linking (cross-account) | `youtube.readonly` on linked channel | Cookie `connect_channel_id` + redirect guard | `auth.ts:44-59` |
| Analytics data (Class 3) | `yt-analytics.readonly` | Separate consent before storing private analytics | Not yet implemented |

On OAuth revocation (user removes GapTuber from Google account):
- Call `https://oauth2.googleapis.com/revoke` for the stored refresh token.
- Delete or anonymise `channels.youtubeAccessToken` / `youtubeRefreshToken`.
- Add webhook or periodic check; currently **not implemented** (gap).

---

## 6. Retention and Deletion Policy (Proposed)

| Data class | Retention | Deletion trigger |
|------------|-----------|------------------|
| Class 1 API raw data (scans.rawData) | 90 days (cache-like) | User request or 90-day TTL job |
| Class 4 user data (ideaVault, bot chats) | Until user deletes | User delete endpoint; cascade on user deletion |
| Class 5 AI output (scans.result) | 90 days or tied to scan | Same as scan |
| Class 3 Analytics | Until user revokes OAuth | Revocation webhook + deletion |
| Extension `chrome.storage.local` | 30 days history | `runtime.setUninstallURL` + `onUninstall` clear |

None of these retention/deletion behaviours exist in the current codebase; they must be added.

---

## 7. Features That Cannot Be Supported Under Current Verified Permissions

| Feature | Blocker |
|---------|---------|
| DOM scraping of YouTube pages in extension | Outside YouTube Data API; requires written approval; redesign to API-only |
| Injected Search Companion UI on youtube.com | Requires YouTube branding/embedding approval; remove |
| Session-cookie background polling | Exceeds signed-in tab context; switch to `chrome.identity` OAuth |
| Cross-channel competitor aggregation (Watchtower) | Requires written YouTube approval; gate behind approval flag |
| Revenue estimates shown to users | Requires earnings-claim review; gate behind approval flag |
| Outcome-learning recommendation adjustments | Requires derived-metrics policy amendment acceptance; preserve ±15% cap |

---

## 8. Implementation Order (Risk & Priority)

See final recommendation in the session summary. High-risk items (extension scraping, cookie harvesting, revenue estimates, cross-channel aggregation) are addressed first; low-risk features (SEO audit, tag generator, side panel UI) are preserved and moved into the separated architecture.
