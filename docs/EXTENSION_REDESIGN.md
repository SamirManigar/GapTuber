# GapTuber Extension Redesign — Compliance-Focused

**Status:** Proposal only. No extension code modified.
**Scope:** `extension/` — Manifest V3 side panel, content script, background service worker.
**Goal:** Remove DOM scraping and injected UI from YouTube pages; replace with YouTube Data API v3 calls and extension-confined UI.

---

## 1. Current Behaviours Requiring Change

| # | Behaviour | File:Line | Required redesign |
|---|-----------|-----------|-------------------|
| 1 | DOM scraping of video/search/channel pages | `content.ts:105-307`, `content.ts:416-457` | Replace with YouTube Data API v3 calls (search.list, videos.list, commentThreads, channels.list) made from the Next.js server, not the content script. |
| 2 | Auto-scroll lazy-load forcing | `content.ts:444-457` | Remove entirely. Use API `pageToken` pagination instead of forcing DOM renders. |
| 3 | `scrapeCurrentVideoData` (tags, description from meta) | `content.ts:311-349` | Replace with `videos.list(part=snippet, ...)` API call. |
| 4 | Injected Search Companion UI on youtube.com/search | `content.ts:658-774`, `content.ts:801` | Remove injection from YouTube pages. Move equivalent "search companion" stats into the extension side panel or web dashboard. |
| 5 | `yt-navigate-finish` re-injection | `content.ts:801-810` | Remove event listener. |
| 6 | Background harvesting of `__Secure-authjs.session-token` cookies | `background.ts:57-69`, `sidebar.ts:407-432` | Replace with `chrome.identity` OAuth flow or pass the access token through the side-panel message channel during active user interaction only. |
| 7 | Background polling `/api/keyword-trend` every 6h using session cookies | `background.ts:31-131` | Use OAuth access token (with refresh) via `chrome.identity.getAuthToken`. Keep the 6h alarm but authenticate as the user, not as a stolen session. |
| 8 | `chrome.tabs.update` hijacking active tab to competitor URL | `sidebar.ts:278-290` | Open competitor URL in a new tab only after explicit user click on an "Analyze" button. Never replace the user's active tab. |
| 9 | `RESCRAPE_NOW` retry loop up to 6× | `sidebar.ts:712-731` | Remove forced re-scrape; rely on API data already fetched server-side. |
| 10 | `chrome.storage.local` retention without TTL | `content.ts:431`, `sidebar.ts:163-274` | Add TTL (e.g. 24h for channelData, 30d for history) and a "Clear extension data" button; clear on `runtime.setUninstallURL` or `onUninstall` listener. |

---

## 2. Redesigned Component Map

### 2.1 Content script — reduced role

The content script should be reduced to a **passive data relay** only, activated by explicit user action inside the side panel:

| Message | New behaviour |
|---------|---------------|
| `PING` | Keep (liveness check within extension context). |
| `GET_VIDEO_DATA` | On `/watch` only: read `ytInitialPlayerResponse` or use `videos.list` via server; do not scrape DOM. Return videoId + basic metadata. |
| `SCRAPE_VIDEO_COMMENTS` | **Remove.** Comments must come from `commentThreads.list` API, not DOM scraping. |
| `GET_CACHED_CHANNEL` / `RESCRAPE_NOW` | **Remove.** Channel data comes from server API. |

**File:** `extension/src/content/content.ts` — strip all `scrapeVideoData`, `scrapeComments`, `scrapeSearchResults`, `scrapeCurrentVideoData`, `autoScrapeChannel`, `injectSearchCompanionUI`, `tryInjectSearchCompanion`, and scroll logic.

### 2.2 Background service worker

| Behaviour | New implementation |
|-----------|-------------------|
| Side panel open-on-click | Keep (`chrome.sidePanel.setPanelBehavior`). |
| Trend alarm (6h) | Keep alarm; authenticate via `chrome.identity.getAuthToken({ interactive: false })` and send `Authorization: Bearer <token>` to `/api/keyword-trend`. |
| `TRIGGER_TREND_CHECK` | Keep for QA, but require valid OAuth token. |
| Cookie harvesting | **Remove** `chrome.cookies.getAll` for session tokens. |
| Notification targets | Keep in `chrome.storage.local` with TTL. |

**File:** `extension/src/background/background.ts` — replace `getSessionToken()` with `getAuthToken()` using `chrome.identity`; remove cookie-based auth.

### 2.3 Sidebar

| Behaviour | New implementation |
|-----------|-------------------|
| Channel Analysis | User enters channel handle/URL in side panel → server calls `channels.list` + `search.list` / `videos.list` → returns analysis. No active-tab hijack. |
| Gap Scan | User enters keyword + up to 3 competitor channel IDs in side panel → server calls YouTube API → returns gaps. No DOM scraping. |
| Comment Mining | **Remove** (or reimplement via `commentThreads.list` for a videoId the user supplies). |
| SEO Audit / Tag Generator | Keep; these use user-supplied text + Groq, no YouTube page interaction. |
| Save Idea / Save Scan | Keep; persists to server via existing `/api/save-idea` and `/api/save-scan`. |
| History / Tracked Keywords | Keep in `chrome.storage.local` with TTL + clear-on-uninstall. |
| Auth status dot | Fetch `/api/credits/balance` with Bearer token from `chrome.identity`. |

**File:** `extension/src/sidebar/sidebar.ts` — replace `runChannelAnalysis` and `runGapScan` to send channel IDs/keywords (not scraped video arrays) to the server. Remove `analyzeCompetitorChannel` active-tab navigation.

### 2.4 Manifest changes

| Field | Current | Proposed |
|-------|---------|----------|
| `host_permissions` | `*://*.youtube.com/*`, `https://*.gaptuber.app/*` | Keep `https://*.gaptuber.app/*`; **remove** `*://*.youtube.com/*` if no DOM scraping remains (or keep minimal for `chrome.tabs` on youtube.com only if needed for new-tab opens). |
| `content_scripts` | matches `*://*.youtube.com/*`, js `content.js`, run_at `document_idle` | Reduce to `run_at: "document_idle"` only on pages where the relay is needed; consider removing content script entirely if all data flows through server API. |
| `permissions` | `activeTab`, `scripting`, `storage`, `cookies`, `tabs`, `clipboardWrite`, `sidePanel`, `alarms`, `notifications` | Remove `cookies`; add `identity` for OAuth. Keep `alarms`, `notifications`, `sidePanel`, `storage`, `clipboardWrite`. |
| `content_security_policy` | `script-src 'self'; object-src 'none'` | Keep. |

**File:** `extension/manifest.json`.

---

## 3. Server-Side Changes Required to Support Redesign

| Change | File | Reason |
|--------|------|--------|
| Accept channel IDs/handles instead of scraped video arrays | `api/analyze/route.ts`, `api/channel-analyze/route.ts` | Extension no longer scrapes; server fetches via YouTube API. |
| Add `commentThreads.list` endpoint for comment mining (optional, with consent) | `api/gap-scanner/route.ts` | Replace DOM comment scraping with API. |
| Add OAuth token validation middleware for extension calls | `lib/resolve-user.ts` or new middleware | Replace `X-Session-Token` cookie parsing with Bearer token validation. |
| Add TTL-based cleanup for extension `chrome.storage.local` | extension + server | Data retention compliance. |

---

## 4. Data-Flow After Redesign

```
┌─────────────────────────────────────────────────────────────────┐
│                    EXTENSION SIDE PANEL (extension-owned UI)     │
│  User enters: keyword, competitor channel IDs/handles            │
└─────────────────────────────────────────────────────────────────┘
                                    │
                                    ▼ (chrome.identity Bearer token)
┌─────────────────────────────────────────────────────────────────┐
│              gaptuber.app API (Next.js, server-side)            │
│  POST /api/analyze   → YouTube Data API v3 → scoring → Groq    │
│  POST /api/channel-analyze → YouTube API → Groq                │
│  POST /api/gap-scanner → commentThreads.list API → Groq        │
└─────────────────────────────────────────────────────────────────┘
                                    │
                    ┌───────────────┴───────────────┐
                    ▼                               ▼
         ┌─────────────────┐             ┌─────────────────┐
         │ YouTube Data API│             │   Groq AI       │
         │ v3 (server-side)│             │   (interpretation)│
         └─────────────────┘             └─────────────────┘
```

**No content script touches the YouTube DOM.** No injected UI on youtube.com. No cookie harvesting.

---

## 5. Features: Keep / Redesign / Remove

| Feature | Verdict | Reason |
|---------|---------|--------|
| Side panel UI (tabs, forms, results) | **Keep** | Extension-owned UI; not a YouTube page modification. |
| Channel Analysis (API-driven) | **Keep** | Move data fetch to server YouTube API. |
| Gap Scan (API-driven) | **Keep** | Move competitor video fetch to server YouTube API. |
| Comment Mining | **Redesign** | Replace DOM scraping with `commentThreads.list` + user consent; or remove. |
| SEO Audit | **Keep** | User-supplied text; no YouTube page interaction. |
| Tag Generator | **Keep** | User-supplied keyword; no YouTube page interaction. |
| Search Companion (injected UI) | **Remove** | Injected UI on YouTube search pages; move stats to side panel. |
| Trend alert background polling | **Redesign** | Auth via `chrome.identity`, not session cookies. |
| Auto-scroll / lazy-load forcing | **Remove** | Automated UI interaction. |
| `chrome.tabs.update` hijack | **Remove** | Use new tab on explicit click. |
| `chrome.storage.local` history/tracking | **Keep with TTL** | Add expiration and clear-on-uninstall. |
| Saved ideas to Vault | **Keep** | Server persistence via existing API. |

---

## 6. Approval Boundary

After redesign, the following still require **written YouTube approval** before commercial launch:

1. Commercial access to derived gap/composite scores (credits-gated).
2. Cross-channel competitor aggregation (watchtower, outlier detection).
3. Revenue estimation presented to users.
4. Comment data processed by AI (if comment mining is retained via API).

All other features operate within standard YouTube Data API v3 usage plus extension-confined UI.
