# GapTuber Chrome Extension — YouTube API Policy Compliance Audit

**Status:** Pre-implementation audit. No code modified. No production deployment.
**Scope:** `extension/` — Manifest V3 side panel, content script, background service worker.
**Reference:** YouTube API Services Terms of Service + YouTube Developer Policies (current official versions).
**Rule:** No compliance exemption is invented. Every behaviour is compared against policy; behaviours requiring written approval are flagged as such.

---

## 1. Extension Source Inventory

### 1.1 Content script — `extension/src/content/content.ts`

| Behaviour | File:Line | What it does | Policy relevance |
|-----------|-----------|--------------|------------------|
| `scrapeVideoData(channels)` | content.ts:105 | Queries DOM for `ytd-video-renderer`, `ytd-grid-video-renderer`, `ytd-rich-item-renderer`, `ytd-compact-video-renderer`, `ytd-rich-grid-media`; extracts title, views, upload date, duration, channel, URL. Falls back to any `a[href^='/watch?v=']` with text >8 chars. | DOM scraping of YouTube video metadata. |
| `scrapeComments()` | content.ts:243 | Queries `#content-text, ytd-comment-renderer #content-text`; extracts comment text, like count via `#vote-count-middle`, author via `#author-text`. Caps at 200. | Extraction of user-generated content (comments) from the DOM. |
| `scrapeSearchResults()` | content.ts:278 | Queries `ytd-video-renderer` on search pages; extracts title, channel, views, likes, upload date, subscriber count. Caps at 30. | DOM scraping of YouTube search-result pages. |
| `scrapeCurrentVideoData()` | content.ts:311 | On `/watch` pages; extracts title, views, likes, upload date, channel, tags from `meta[name="keywords"]`, description (first 1000 chars). | DOM scraping of individual video pages. |
| Auto-scroll lazy-load | content.ts:444-457 | On channel pages with <20 visible renderers, scrolls to 600/1200/2000 then back to top, re-runs scrape. | Automated interaction to force additional content rendering. |
| `autoScrapeChannel(handle)` | content.ts:416 | Debounced (1s) scrape after 2s delay on any channel page; caches result to `chrome.storage.local`. | Persistent client-side storage of scraped YouTube data. |
| `scrapeTopComments(limit)` | content.ts:463 | Scrolls by 800px, waits 1.8s, queries `ytd-comment-thread-renderer`, extracts text/likes/author. Caps at 40. | Automated scroll + comment extraction on video pages. |
| Search Companion UI injection | content.ts:658-774 | On `/results` pages, injects a `<div id="gaptuber-search-companion">` into `#secondary-inner` with observed reach, competition proxy, top channels, and a "Run Deep AI Scan" link to gaptuber.app. | Injected UI on YouTube pages; deep-linking to external service. |
| `yt-navigate-finish` hook | content.ts:801 | Re-runs Search Companion on YouTube SPA navigation. | Persistent modification of YouTube page behaviour across SPA navigations. |

### 1.2 Background service worker — `extension/src/background/background.ts`

| Behaviour | File:Line | What it does | Policy relevance |
|-----------|-----------|--------------|------------------|
| Side panel auto-open | background.ts:8-13 | `chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true })`. | Extension UI, not YouTube data. |
| Trend alert alarm | background.ts:31-47 | `chrome.alarms.create` every 6 hours; `chrome.alarms.onAlarm` triggers `checkTrendAlerts()`. | Periodic background polling. |
| `checkTrendAlerts()` | background.ts:71 | Reads `trackedKeywords` from `chrome.storage.local`; for each keyword POSTs to `https://www.gaptuber.app/api/keyword-trend` with session token; if velocity rose >= 20 points, fires Chrome notification. | Background server calls authenticated via scraped session cookies. |
| Session cookie harvesting | background.ts:57-69 | `chrome.cookies.getAll({ url: "${API_URL}/" })`; reads `__Secure-authjs.session-token`, `authjs.session-token`, `__Secure-next-auth.session-token`, `next-auth.session-token` (including chunked `.N` cookies). | Reads authentication cookies for gaptuber.app. |
| `TRIGGER_TREND_CHECK` listener | background.ts:173 | `chrome.runtime.onMessage` handles manual trend-check trigger from sidebar QA. | Message-triggered background work. |

### 1.3 Sidebar — `extension/src/sidebar/sidebar.ts`

| Behaviour | File:Line | What it does | Policy relevance |
|-----------|-----------|--------------|------------------|
| Channel analysis flow | sidebar.ts:629 | Queries active tab; if on YouTube channel page, redirects to `/videos`, waits 3s, pings content script (`PING`), injects `content.js` if missing, retries `RESCRAPE_NOW` up to 6 times. | Automated page navigation + forced re-scrape. |
| `analyzeCompetitorChannel(url)` | sidebar.ts:278 | `chrome.tabs.update(tabId, { url })` to navigate current tab to competitor `/videos`, then runs channel analysis. | Cross-tab navigation driven by extension. |
| Gap scan (channel scrape) | sidebar.ts:1217 | Collects up to 3 channel URLs (current tab + inputs), POSTs to `/api/analyze` with session token. | Sends scraped channel context to server. |
| Gap scan (comment mine) | sidebar.ts:1119 | If on `/watch`, sends `SCRAPE_VIDEO_COMMENTS` to content script, then POSTs comments + keyword to `/api/gap-scanner`. | Sends DOM-extracted comments to server. |
| Multi-keyword cluster scan | sidebar.ts:1003 | Runs up to 3 `/api/analyze` calls in parallel, merges gaps, deduplicates by Jaccard title similarity >60%. | Aggregation across multiple analysis calls. |
| `saveIdeaToVault(gap, keyword)` | sidebar.ts:536 | POSTs to `/api/save-idea` with gap data + `signalSource: extension-gapscan:<keyword>`. | Persists extension-derived ideas to server DB. |
| `saveScanToServer(...)` | sidebar.ts:482 | POSTs to `/api/save-scan` with keyword, competitors, result, analytics, rawData. | Persists scan results to server DB. |
| History + tracked keywords | sidebar.ts:163-274 | Stores `analysisHistory` and `trackedKeywords` in `chrome.storage.local` (last 5 histories, last 20 keywords). | Local storage of analysis outputs. |
| Auth status polling | sidebar.ts:441 | `updateAuthStatus()` fetches `/api/credits/balance` with `X-Session-Token`; listens to `chrome.cookies.onChanged` for gaptuber.app domain. | Periodic auth/session verification. |

---

## 2. Data-Flow Diagram

```
┌─────────────────────────────────────────────────────────────────────────────┐
│                         USER BROWSER (YouTube.com)                          │
└─────────────────────────────────────────────────────────────────────────────┘
                                    │
      ┌─────────────────────────────┼─────────────────────────────┐
      │                             │                             │
      ▼                             ▼                             ▼
┌──────────────┐            ┌──────────────┐            ┌──────────────┐
│ Content Script│            │  Background  │            │   Sidebar    │
│  content.ts   │            │ background.ts│            │  sidebar.ts  │
└──────┬───────┘            └──────┬───────┘            └──────┬───────┘
       │                          │                          │
       │ DOM extraction:          │ Session cookie:          │ User action:
       │ • video metadata         │   __Secure-authjs.*      │ Click Analyze /
       │ • comments + authors     │   authjs.session-token   │ Gap Scan / SEO /
       │ • search results + subs  │   + chunked cookies      │ Tag Generator
       │ • tags, description      │                          │
       ▼                          ▼                          ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│                      EXTENSION MESSAGE PASSING (chrome.runtime)             │
└─────────────────────────────────────────────────────────────────────────────┘
                                    │
                                    ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│                      EXTENSION → HTTPS → gaptuber.app API                   │
│  Headers: X-Session-Token, credentials: include                             │
│  Endpoints:                                                                 │
│    POST /api/analyze              (gap scan + competitor videos)            │
│    POST /api/gap-scanner          (comment mining)                          │
│    POST /api/channel-analyze      (channel analysis)                        │
│    POST /api/seo-audit            (SEO audit)                               │
│    POST /api/tag-generator        (tag suggestions)                         │
│    POST /api/save-scan            (persist scan)                            │
│    POST /api/save-idea            (persist vault idea)                      │
│    POST /api/keyword-trend        (background trend polling, 6h)            │
│    GET  /api/credits/balance      (auth status dot)                         │
└─────────────────────────────────────────────────────────────────────────────┘
                                    │
        ┌───────────────────────────┼───────────────────────────┐
        │                           │                           │
        ▼                           ▼                           ▼
┌──────────────────┐    ┌──────────────────┐    ┌──────────────────┐
│ YouTube Data API │    │     Groq AI      │    │   Neon Postgres  │
│  v3 (server-side)│    │  (gpt-oss-*)     │    │  (drizzle-orm)   │
│  • search.list   │    │  Gap output JSON │    │  • users         │
│  • videos.list   │    │  Channel JSON    │    │  • channels      │
│  • commentThreads│    │  (interpretation)│    │  • scans         │
│  • channels.list │    └──────────────────┘    │  • ideaVault     │
│  • commentThreads│                             │  • outcome tables│
└──────────────────┘                             └──────────────────┘
```

### Provenance by source

| Source | Data | Path in code |
|--------|------|--------------|
| YouTube Data API v3 | video stats, search results, channel IDs, comments (server-side) | `app/src/lib/youtube-server.ts` |
| Browser DOM (content script) | video titles/views/dates, comments, search-result rows, current-video tags/description | `extension/src/content/content.ts` |
| Session cookie | next-auth JWT (user identity, channel link) | `extension/src/background/background.ts:57`, `extension/src/sidebar/sidebar.ts:407` |
| Groq AI | gap titles/hooks/reasoning, channel niche/summary/growth actions | `app/src/app/api/analyze/route.ts:228`, `app/src/app/api/channel-analyze/route.ts:201` |
| Exa (optional) | neural web search grounding | `app/src/lib/ai-grounding.ts:42` |
| Filmot (optional) | caption search | `.env.example` FILMOT_API_KEY |
| AI-generated (local deterministic) | velocity, saturation, frustration, engagement, trend, competition, revenue, tags | `app/src/lib/engine/scoring.ts` |

---

## 3. Comparison with YouTube API Services Terms of Service & Developer Policies

### 3.1 Behaviours requiring written approval / likely non-compliant as-is

| # | Behaviour | File reference | Policy concern | Required action |
|---|-----------|----------------|----------------|-----------------|
| 1 | DOM scraping of YouTube video pages, search pages, channel pages | `content.ts:105-307`, `content.ts:416-457` | Scraping YouTube pages is generally outside the API; use of scraped data for commercial derivative services requires explicit permission. YouTube API Services ToS prohibits circumventing technical measures and scraping where API alternatives exist. | Redesign: replace DOM scraping with YouTube Data API v3 calls (search.list, videos.list, commentThreads, channels.list) where possible. Obtain written approval for any residual DOM-derived data. |
| 2 | Automated scrolling to force lazy-loading of more videos/comments | `content.ts:444-457`, `content.ts:463-489` | Automated interaction with YouTube UI to extract data beyond initial render may violate "no automated access" / "no interference" clauses. | Redesign: remove auto-scroll; rely on API pagination (maxResults, pageToken) instead of DOM lazy-load forcing. |
| 3 | Injected UI ("Search Companion") on youtube.com search results | `content.ts:658-774`, `content.ts:801` | Injecting third-party UI into YouTube pages modifies the user experience; requires approval under YouTube embedding/branding policies. The deep-link to gaptuber.app is a commercial call-to-action on YouTube property. | Redesign: remove injected UI from YouTube pages; move to extension side panel only. Obtain written approval if any on-page UI is retained. |
| 4 | Background polling of `/api/keyword-trend` every 6 hours using harvested session cookies | `background.ts:31-131` | Uses session cookies (next-auth) for server-to-server authenticated calls from a background context; cookies are intended for the signed-in user's browser session, not background daemon polling. | Redesign: use OAuth access token (with refresh) via the extension's own auth flow, not cookie harvesting. |
| 5 | Reading `__Secure-authjs.session-token` and chunked cookies from gaptuber.app | `background.ts:57-69`, `sidebar.ts:407-432` | Cross-origin cookie access for session replay; session tokens are bearer credentials. Storing/reusing them in a background worker expands the trust boundary beyond the signed-in tab. | Redesign: use `chrome.identity` OAuth flow or pass the access token through the side-panel message channel only during active user interaction. |
| 6 | Cross-tab navigation to competitor channels (`chrome.tabs.update`) | `sidebar.ts:278-290` | Programmatic navigation of the user's active tab to third-party YouTube channels without explicit per-action consent. | Redesign: open competitor URLs in a new tab only after explicit user click; do not hijack the active tab. |
| 7 | Storing scraped YouTube data in `chrome.storage.local` (channelData, analysisHistory, trackedKeywords) | `content.ts:431`, `sidebar.ts:163-274` | Persistent local storage of YouTube user/video/comment data. Retention must be bounded and deletable; no current TTL enforcement beyond a 60-minute channel cache. | Redesign: add explicit TTL, deletion on uninstall, and user-visible data management. |
| 8 | Sending DOM-extracted comments + video data to external server for AI processing | `sidebar.ts:1153`, `sidebar.ts:1250`, `content.ts:353-371` | Comments are user-generated content; transmitting them to a third-party API (Groq) for derivative analysis requires disclosure and, under YouTube policy, may require consent. | Redesign: disclose in privacy policy; consider hashing/anonymising; obtain user consent before sending comments to AI. |

### 3.2 Behaviours likely acceptable with current permissions (subject to review)

| Behaviour | File reference | Basis |
|-----------|----------------|-------|
| YouTube Data API v3 calls from Next.js server (search, videos, comments, channels) | `youtube-server.ts` | Uses API keys; standard API use. Must respect quota, no sale of raw API data, no PII exposure. |
| Side panel UI confined to extension context | `manifest.json:35-37`, `background.ts:8-13` | MV3 side panel is extension-owned UI; not a YouTube page modification. |
| OAuth scopes `youtube.readonly`, `yt-analytics.readonly` via Google | `auth.ts:15-27` | Standard scoped OAuth with user consent. |
| Credential deductions + payment via Razorpay/Lemon Squeezy | `api/razorpay/`, `api/lemonsqueezy/` | Commercial payment flows; outside YouTube policy scope but require PCI/legal compliance. |

### 3.3 Behaviours requiring redesign before any Research Studio expansion

1. Remove all DOM scraping of youtube.com; replace with YouTube Data API v3.
2. Remove auto-scroll / lazy-load forcing.
3. Remove injected Search Companion UI from YouTube search pages.
4. Replace cookie-harvesting background polling with OAuth token-based authenticated calls.
5. Add retention TTL and deletion for `chrome.storage.local` data.
6. Add explicit user consent before transmitting comments to AI.

---

## 4. Conclusion

The extension currently mixes three data origins: (a) YouTube Data API v3 (server-side), (b) DOM scraping (client-side), and (c) AI generation (server-side). Under a strict reading of YouTube API Services Terms, (b) is the highest-risk layer and must be redesigned before Research Studio development. No behaviour is assumed compliant without written approval.
