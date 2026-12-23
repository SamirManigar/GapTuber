# GapTuber Data Provenance Map

**Status:** Pre-implementation audit. No code modified.
**Scope:** `app/` (Next.js API + DB) and `extension/` (Chrome extension).
**Purpose:** Trace every data element from origin to storage, classify provenance, and flag cross-boundary transfers.

---

## 1. Data Origin Classification

| Class | Definition | Examples in GapTuber |
|-------|------------|----------------------|
| **A — Official YouTube API data** | Data returned by YouTube Data API v3 calls made server-side with API keys | video stats, search results, channel IDs, subscriber counts, comment threads (server-fetched) |
| **B — Independently licensed market data** | Data from third-party providers under separate licences | Exa neural search (`EXA_API_KEY`), Filmot caption search (`FILMOT_API_KEY`) |
| **C — Creator-owned Analytics** | Private YouTube Analytics via OAuth `yt-analytics.readonly` | Not yet wired into stored schema; OAuth scope is requested in `auth.ts` |
| **D — User-supplied research material** | Keywords, channel URLs, titles, tags the user enters in the extension or dashboard | `keyword` input, `competitors` URLs, SEO audit title/description/tags, tag-generator keyword/niche |
| **E — DOM-extracted information** | Data scraped from youtube.com pages by the content script | video titles/views/dates, comments, search-result rows, current-video tags/description (`content.ts`) |
| **F — AI-generated interpretation** | Outputs from Groq models and deterministic scoring algorithms | gap titles/hooks/reasoning, channel niche/summary, SEO improvements, tag suggestions, velocity/saturation/frustration scores |

---

## 2. End-to-End Data Flow by Feature

### 2.1 Gap Scan (`/api/analyze`) — `app/src/app/api/analyze/route.ts`

```
Input (D): keyword, competitors (channel URLs/handles)
   │
   ├──► YouTube Data API v3 (A): getChannelIdFromHandle, getRecentChannelVideos,
   │                                  getSearchResults, getTopComments
   │                                  [youtube-server.ts:65-262]
   │
   ├──► Content-script DOM (E): if extension sends videos/comments/searchResults
   │                                  [sidebar.ts:1250, content.ts:353-371]
   │
   └──► Deterministic scoring (F): buildGapCandidates, computeVelocityScore,
                                    computeSaturationScore, computeFrustrationScore,
                                    computeEngagementScore, computeTrendMomentum,
                                    computeCompetitionScore, estimateRevenue,
                                    generateOptimalTags
                                    [scoring.ts:786-1083]
                                    │
                                    ▼
                           Groq AI (F): generateText(gpt-oss-20b) → GapOutput JSON
                           [analyze/route.ts:228-245]
                                    │
                                    ▼
                           Neon Postgres (storage): scans table
                           [db/schema.ts:48-65]
```

### 2.2 Channel Analysis (`/api/channel-analyze`) — `app/src/app/api/channel-analyze/route.ts`

```
Input (D): channelUrl, videos (scraped by extension), channelInfo
   │
   ├──► YouTube Data API v3 (A): getChannelIdFromHandle, fetchMarketData per keyword
   │                                  [youtube-server.ts, channel-analyze/route.ts:261-277]
   │
   └──► Groq AI (F): generateText(gpt-oss-120b) → ChannelAnalysis JSON
                           [channel-analyze/route.ts:201-228]
                                    │
                                    ▼
                           Neon Postgres (storage): not directly persisted;
                           returned to extension, optionally saved to ideaVault via /api/save-idea
```

### 2.3 Comment Mining (`/api/gap-scanner`) — `app/src/app/api/gap-scanner/route.ts`

```
Input (D): keyword, videoTitle
   │
   ├──► DOM-extracted comments (E): from content script SCRAPE_VIDEO_COMMENTS
   │                                  [content.ts:527-551, sidebar.ts:1129-1138]
   │
   └──► Groq AI (F): gap ideas from comments
                                    │
                                    ▼
                           Neon Postgres (storage): scans table (via save-scan fallback)
```

### 2.4 SEO Audit / Tag Generator

```
Input (D): title, keyword, description, tags (user-entered)
   │
   └──► Groq AI (F): SEO scores, improved title/description, tags
                                [api/seo-audit/, api/tag-generator/]
                                │
                                ▼
                          Returned to extension sidebar only (not persisted by default)
```

### 2.5 Save Idea to Vault (`/api/save-idea`) — `app/src/app/api/save-idea/route.ts`

```
Input (D): idea fields (title, hook, format, etc.)
   │
   ├──► Fetch original scan (A/E/F): scans.result.gaps matched by scanId + gapId
   │                                  [save-idea/route.ts:89-116]
   │
   └──► Neon Postgres (storage): ideaVault table
                                  [db/schema.ts:302-351]
```

### 2.6 Background Trend Polling — `extension/src/background/background.ts`

```
Input (D): trackedKeywords (from chrome.storage.local)
   │
   ├──► Session cookie (user auth): harvested from gaptuber.app cookies
   │                                  [background.ts:57-69]
   │
   └──► POST /api/keyword-trend → YouTube Data API v3 (A) → velocity score
                                   [keyword-trend/route.ts:34-45]
                                         │
                                         ▼
                                   Chrome notification (extension-local)
```

---

## 3. Database Storage Classification — `app/src/db/schema.ts`

| Table | Data class | Retention | Deletion behaviour | Policy notes |
|-------|-----------|-----------|-------------------|--------------|
| `users` | D (user profile), credits, tier, payment customer IDs | Indefinite | `onDelete: cascade` on user delete | OAuth email/name/image from Google |
| `creditHistory` | D (usage accounting) | Indefinite | cascades with user | No YouTube data |
| `channels` | A (youtubeChannelId), D (name, topic, category), encrypted A (OAuth tokens) | Indefinite | cascades with user | Tokens AES-256-GCM encrypted; revocation not handled |
| `scans` | A (rawData video stats), D (keyword, competitors), F (result AI gaps, analytics) | Indefinite | cascades with channel/user | Mixed provenance; rawData may contain DOM-derived data from extension |
| `outlierDetections` | A (videoId), F (scores/classification) | Indefinite | none specified | Derived from API data |
| `trackedVideos` | A (videoId), D (tracking metadata) | Indefinite | none specified | Tracking expires at `trackingExpiresAt` but no auto-delete |
| `videoMetricSnapshots` | A (views/likes/comments at offsets) | Indefinite | none specified | Outcome snapshots day1/7/30 |
| `ideaVault` | D (title, hook, etc.), F (frozen signals/opportunity score), A (youtubeVideoId when linked) | Indefinite | none specified | Mixed provenance; source field tags origin |
| `baselinePerformance` | A (median views), F (confidence) | Indefinite | none specified | Outcome-learning baseline |
| `videoPerformanceSnapshots` | A (actualViews), F (performanceMultiplier) | Indefinite | none specified | Day-1/7/30 outcomes |
| `competitorMonitors` / `competitorInsights` | A (competitor channel/video data), F (analysis) | Indefinite | cascades with monitor | Cross-channel aggregation of public data |
| `botChats` / `botMessages` | D (user chat content), F (AI replies) | Indefinite | cascades with user/chat | User-provided + AI-generated |
| `metricSnapshots` (AuraBot) | A (views/likes/comments) | Indefinite | none specified | AuraBot velocity tracking |

**No table has an explicit TTL or automated deletion.** Deletion only occurs via cascade on `users`/`channels` deletion. There is no OAuth revocation webhook that deletes stored tokens when a user revokes Google access.

---

## 4. Cross-Boundary Transfers

| Transfer | Source | Destination | Data classes | Safeguards |
|----------|--------|-------------|--------------|------------|
| Extension → Server API | chrome.extension | `https://www.gaptuber.app/api/*` | D, E (scraped), session cookie | CORS allowlist + `X-Session-Token` header; TLS only |
| Server → YouTube Data API | Next.js server | `googleapis.com/youtube/v3` | A (request: channel IDs, video IDs, keywords) | API key rotation (3 keys); 1-hour cache via Upstash Redis |
| Server → Groq AI | Next.js server | `api.groq.com` | A (video titles/stats), D (keyword), E (comments) | Temperature 0.2, maxOutputTokens 2000; no PII sanitisation visible |
| Server → Exa (optional) | Next.js server | `api.exa.ai` | D (keyword) | Optional; 6s timeout; 90-day date filter |
| Background → Server | extension service worker | `gaptuber.app/api/keyword-trend` | D (keyword), session cookie | 6-hour alarm; 25s timeout |
| Extension local storage | content script / sidebar | `chrome.storage.local` | E (channelData), D/F (history, tracked keywords) | 60-minute TTL on channelData only; no TTL on history/keywords |

---

## 5. Summary of Provenance Gaps

1. **No single field tags provenance per row.** `scans.rawData` and `scans.result` mix A, D, E, and F without a provenance flag per sub-field. `ScanAnalytics.provenance` exists (`schema.ts:197-212`) but is not applied to every row consistently.
2. **DOM-extracted comments (E) are sent to Groq (F) without per-user consent capture.**
3. **OAuth tokens are stored encrypted but never deleted on revocation.** No `https://oauth2.googleapis.com/revoke` call on sign-out/disconnect.
4. **No retention TTL** on any persisted table; `ideaVault`, `scans`, `videoMetricSnapshots` grow indefinitely.
5. **Cross-channel aggregation** (`competitorMonitors`, `outlierDetections`) stores third-party channel data indefinitely with no deletion on competitor request.
