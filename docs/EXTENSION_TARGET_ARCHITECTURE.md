# GapTuber Extension Target Architecture

**Status:** Plan only. No extension code modified.
**Scope:** `extension/` — Manifest V3 Chrome extension.
**Goal:** Compliant replacement for the current DOM-scraping extension. Zero YouTube DOM access, zero injected UI on youtube.com, zero content script, zero session-cookie harvesting, no `chrome.identity` dependency.

---

## 1. Design Principles

| Principle | Application |
|-----------|-------------|
| No YouTube content script | Content script removed entirely from manifest and build; no passive relay retained |
| No YouTube DOM access | Extension never reads or modifies YouTube page DOM |
| No injected UI on youtube.com | All UI lives in the extension side panel (extension-owned context) |
| No session-cookie harvesting | Authentication via one-time pairing + short-lived extension credential |
| No `chrome.identity` | Not used; NextAuth remains the sole auth system on the backend |
| No automated UI interaction | No auto-scroll, no lazy-load forcing, no active-tab hijack |
| Credentials in `chrome.storage.session` | Short-lived extension credential stored in session storage; cleared on browser restart, extension reload, update, or disable; not accessible to content scripts or webpages |
| Active tab URL via toolbar-action invocation only | Captured in `background.ts` via `action.onClicked` when user clicks extension icon; passed to side panel via extension messaging. Side-panel button clicks do NOT grant `activeTab`. |
| User-controlled local data | Explicit "Clear Local Data" button; Chrome clears `storage.local` on uninstall |
| Explicit consent for comment data | User consent required before comment-data collection and AI processing; quota management for `commentThreads.list`; transient comment processing for P0 |

---

## 2. Component Map

### 2.1 Manifest (`extension/manifest.json`)

| Field | Target value | Rationale |
|-------|--------------|-----------|
| `manifest_version` | 3 | Keep |
| `host_permissions` | `["https://www.gaptuber.app/*"]` only | Canonical GapTuber API host only; remove all YouTube host permissions |
| `permissions` | `["activeTab", "storage", "alarms", "notifications", "clipboardWrite"]` | Remove `cookies`; no `identity`; `activeTab` only for toolbar-triggered tab capture; retain alarms/notifications/clipboard only where actual functionality requires |
| `content_scripts` | **Removed entirely** | No content script registered or injected |
| `background.service_worker` | `background.js` | Keep |
| `side_panel.default_path` | `sidebar.html` | Keep |
| `action` | `default_title`, `default_icon` (keep existing) | `action.onClicked` fires because no `default_popup` is configured (side panel is used instead) |
| `oauth2` | **Absent** | Not used; top-level oauth2 configuration must not be present |
| `content_security_policy.extension_pages` | `script-src 'self'; object-src 'none'` | Keep |

### 2.2 Build (`extension/vite.config.ts`)

| Change | Target |
|--------|--------|
| `rollupOptions.input` | Remove `content` entrypoint; keep `sidebar` and `background` only |
| Output | `content.js` no longer produced |

### 2.3 Validation (`extension/scripts/validate-build.mjs`)

| Change | Target |
|--------|--------|
| `requiredFiles` | Remove `content.js`; keep `manifest.json`, `sidebar.html`, `sidebar.js`, `background.js`, icons |

### 2.4 Background service worker (`extension/src/background/background.ts`)

**Responsibilities:**
- Side panel open-on-action-click (keep existing behavior via `setPanelBehavior({ openPanelOnActionClick: true })`)
- `action.onClicked` handler: when user clicks extension icon, capture active tab URL under `activeTab` permission; pass URL string to side panel via `chrome.runtime.sendMessage` or `chrome.sidePanel` state
- Trend alarm every 6 hours (keep interval)
- `checkTrendAlerts()` — reads extension credential from `chrome.storage.session`; sends `X-Extension-Token: <credential>` to `POST /api/keyword-trend`
- Credential expiry check — if credential missing or expired, prompt user to pair via side panel
- `TRIGGER_TREND_CHECK` message handler (keep for QA, requires valid credential)
- Extension credential validation against backend on each API call

**Removed:**
- `getSessionToken()` cookie harvesting
- `chrome.cookies.getAll` usage
- `chrome.identity` usage

**`chrome.storage.session` lifecycle:**
- Clears on browser restart, extension reload, extension update, or extension disable
- Re-pairing after those events is acceptable (no secure renewal mechanism, to avoid cookie fallback)
- Credential never falls back to cookie/session-token harvesting

### 2.5 Sidebar (`extension/src/sidebar/sidebar.ts`)

**Tabs retained:** Channel Analysis, Gap Scan, History, Tracked Keywords, SEO Audit, Tag Generator, Settings (with Pair and Clear Local Data).

**Pairing flow (Settings tab):**
1. User clicks "Generate pairing code" in Settings → opens `https://www.gaptuber.app/auth/extension-pair` in a new tab (signed-in web UI).
2. Pairing page displays a single-use, time-bound code bound to the user's NextAuth session.
3. User enters the code in the extension Settings pairing input and clicks "Pair".
4. Extension POSTs `{ pairingCode }` to `POST /api/auth/extension-pair/confirm`.
5. Backend issues credential; extension stores it in `chrome.storage.session`.
6. User can revoke extension credentials via Settings → "Revoke extension access" → `POST /api/auth/extension-pair/revoke` (revokes only extension credentials, NOT YouTube OAuth tokens or Google grant).

**Channel Analysis flow (toolbar-action invocation):**
1. User is on a YouTube channel page.
2. User clicks the GapTuber toolbar action (extension icon).
3. `background.ts` `action.onClicked` fires (no `default_popup` configured, side panel used instead); captures active tab URL under `activeTab`; opens/updates side panel; passes URL string to side panel via extension messaging.
4. Side panel receives URL; user confirms or edits the channel URL.
5. Sidebar POSTs `{ channelUrl }` to `https://www.gaptuber.app/api/channel-analyze` with `X-Extension-Token` credential.
6. Server resolves channel ID via YouTube Data API v3, fetches videos, runs scoring, returns analysis.
7. Sidebar renders results. No content-script scraping. No active-tab navigation to competitor URLs.

**Important:** Clicking a button inside an already-open side panel does **not** grant `activeTab` access. The active tab URL is only captured when the side panel is opened via the toolbar action (extension icon click). If the side panel is already open, the user must click the extension icon again to refresh the active tab URL capture.

**Gap Scan flow (target):**
1. User enters keyword + up to 3 competitor channel IDs/handles in side panel.
2. Sidebar POSTs `{ keyword, competitors: [channelIds] }` to `https://www.gaptuber.app/api/analyze` with `X-Extension-Token` credential.
3. Server fetches competitor videos via YouTube Data API v3, runs scoring + Groq, returns gaps + analytics.
4. Sidebar renders gaps. Save-to-Vault via existing `/api/save-idea`.

**Comment Mining (optional, behind explicit consent):**
1. User on a YouTube video clicks "Mine Comments" (explicit user action, via toolbar-action flow to capture video URL).
2. Background captures active tab URL under `activeTab`; extracts `videoId` from URL string only; passes to side panel.
3. Sidebar shows explicit consent dialog: "Send comments from this video to GapTuber AI for gap analysis?" with clear statement that comments will be sent to AI for processing.
4. On consent, sidebar POSTs `{ keyword, videoId }` to `https://www.gaptuber.app/api/gap-scanner` with `X-Extension-Token` credential.
5. Server calls `commentThreads.list(videoId=...)` via YouTube Data API v3 with API quota tracking; runs scoring; returns gaps.
6. **P0 transient:** Comments are processed and returned but NOT persisted without a retention/provenance/deletion policy. Comment persistence safeguards are deferred to P1.
7. If no consent, comment mining unavailable; user can still run keyword-based Gap Scan.
8. API quota management applied to `commentThreads.list` calls (track quota usage, respect daily limits, handle pagination, empty/disabled comments, quota exhaustion).

**SEO Audit / Tag Generator:** Unchanged (user-supplied text, no YouTube page interaction). Include `X-Extension-Token` on authenticated requests.

**History / Tracked Keywords:** Unchanged logic; explicit user-controlled clear in Settings.

**Auth status dot:** Fetch `/api/credits/balance` with `X-Extension-Token` credential from `chrome.storage.session`. If invalid/expired, prompt sign-in/pairing via side panel.

**Clear Local Data (Settings):**
- User clicks "Clear Local Data" → clears `chrome.storage.local` entries: `analysisHistory`, `trackedKeywords`, `channelData`, `trendAlertHistory`, `trendNotificationTargets`.
- Extension credential in `chrome.storage.session` is cleared on session end or via "Revoke extension access".
- No `chrome.runtime.onInstalled` uninstall handler; Chrome automatically clears `storage.local` on extension uninstall.

### 2.6 Content script — removed

`extension/src/content/content.ts` is removed from the build and runtime injection path. No content script is registered in `manifest.json`. The file may be retained in the repository for reference but is not bundled or injected.

---

## 3. Authentication Architecture — One-Time Pairing

The extension does **not** use `chrome.identity` to replace NextAuth. NextAuth remains the sole authentication system on the Next.js backend. The extension uses a short-lived, scoped credential issued by the backend after a one-time pairing flow between the authenticated GapTuber website and the extension.

### 3.1 Pairing flow steps

1. User signs in to `gaptuber.app` via NextAuth (Google OAuth with `youtube.readonly` + `yt-analytics.readonly`).
2. User opens dashboard Settings (`/dashboard/settings`) and finds the **Extension Pairing** section.
3. User clicks **Generate pairing code**, which calls `POST /api/auth/extension-pair/init`.
4. Backend validates the NextAuth session, generates a single-use, time-bound pairing code, binds it to the user's session server-side, stores the **hash** of the code at rest, and displays the plaintext code to the user once.
5. User copies the code into the extension side panel Settings pairing input and clicks **Pair**.
6. Extension POSTs `{ pairingCode }` to `POST /api/auth/extension-pair/confirm` (no `X-Extension-Token` needed; this is the pre-auth pairing endpoint).
7. Backend validates the code (single-use, unexpired, bound to user, hash match), issues a short-lived extension credential (signed JWT or opaque token) containing `userId`, `exp`, `scope`, `aud`.
8. Extension stores the credential in `chrome.storage.session`.
9. Extension sends `X-Extension-Token: <credential>` on authenticated API requests to `gaptuber.app`.

### 3.2 Credential and pairing-code properties

| Property | Requirement |
|----------|-------------|
| Pairing code TTL | Short-lived (e.g., 10 minutes) |
| Pairing code usage | Single-use; consumed on first successful confirm |
| Pairing code storage | Hashed at rest (server-side); plaintext shown to user once |
| Pairing code binding | User-bound; only the generating user can confirm |
| Pairing rate limiting | Per IP and per user on `/init` and `/confirm` |
| Pairing replay resistance | Single-use code + hash + expiration prevents replay |
| Extension credential TTL | Short-lived (e.g., 1 hour) |
| Credential rotation | User re-pairs via the website to obtain a new credential on expiry |
| User ownership | Credential contains `userId`; backend maps credential to user and enforces ownership |
| Credential revocation | Short expiry; server-side revocation list checked on validation; on NextAuth sign-out, all credentials for that user invalidated |
| Credential audience | `gap-tuber-extension` |
| Credential scopes | `read:analysis`, `write:scan` |
| Secure local storage | Stored in `chrome.storage.session`; cleared on session end; not accessible to content scripts or webpages |
| No cookie fallback | Never fall back to cookie/session-token harvesting |

### 3.3 YouTube OAuth tokens

Remain server-side only, encrypted with AES-256-GCM (`TOKEN_ENCRYPTION_KEY`). Never transmitted to the extension. Extension credential is separate from YouTube OAuth tokens.

### 3.4 Extension disconnect vs Google OAuth disconnection (separate)

| Action | Endpoint | Effect |
|--------|----------|--------|
| Disconnect extension | `POST /api/auth/extension-pair/revoke` | Revokes only extension credentials; does **not** touch YouTube OAuth tokens or Google grant |
| Disconnect Google account | Separate account-level endpoint | Revokes Google OAuth, clears stored YouTube tokens, signs out |

### 3.5 Authenticated API requests

| Endpoint type | `X-Extension-Token` required |
|---------------|------------------------------|
| `/api/analyze` | Yes |
| `/api/channel-analyze` | Yes |
| `/api/gap-scanner` | Yes |
| `/api/save-idea` | Yes |
| `/api/keyword-trend` | Yes |
| `/api/credits/balance` | Yes |
| `/api/seo-audit` | Yes (if user-authenticated) |
| `/api/tag-generator` | Yes (if user-authenticated) |
| Public/health endpoints | No |

---

## 4. Server-Side Support for Target Architecture

| Endpoint | Change | File |
|----------|--------|------|
| `POST /api/auth/extension-pair/init` (new) | Generate pairing code bound to NextAuth session; rate-limited; hash code at rest | `app/src/app/api/auth/extension-pair/init/route.ts` (new) |
| `POST /api/auth/extension-pair/confirm` (new) | Validate pairing code, issue extension credential | `app/src/app/api/auth/extension-pair/confirm/route.ts` (new) |
| `POST /api/auth/extension-pair/revoke` (new) | Revoke only extension credentials for user (NOT YouTube OAuth tokens) | `app/src/app/api/auth/extension-pair/revoke/route.ts` (new) |
| `GET /auth/extension-pair` (new) | Signed-in web UI page that calls `/api/auth/extension-pair/init` and displays pairing code | `app/src/app/auth/extension-pair/page.tsx` (new) |
| `POST /api/channel-analyze` | Accept `channelUrl` only; server fetches videos via YouTube Data API v3 | `app/src/app/api/channel-analyze/route.ts` |
| `POST /api/analyze` | Accept `competitors` as channel IDs/handles; server fetches videos via API | `app/src/app/api/analyze/route.ts` |
| `POST /api/gap-scanner` | Accept `{ keyword, videoId }`; server calls `commentThreads.list` with consent + quota; transient response (no comment persistence for P0) | `app/src/app/api/gap-scanner/route.ts` |
| `POST /api/keyword-trend` | Accept `X-Extension-Token` header; validate credential | `app/src/app/api/keyword-trend/route.ts` |

---

## 5. Data Flow (Target)

```
┌─────────────────────────────────────────────────────────────────┐
│              EXTENSION SIDE PANEL (extension-owned UI)           │
│  User clicks toolbar action → captures active tab URL           │
│  User enters keyword/competitor IDs / pairing code               │
│  User clicks Analyze / Gap Scan / SEO / Tags                     │
└─────────────────────────────────────────────────────────────────┘
                                    │
              ┌─────────────────────┴─────────────────────┐
              │                                           │
              ▼ (extension messaging: active tab URL)     ▼ (X-Extension-Token from storage.session)
┌─────────────────────────────────────────────────────────────────┐
│              EXTENSION BACKGROUND (background.ts)                │
│  action.onClicked → chrome.tabs.query(activeTab) → tab.url       │
│  Passes URL to side panel via chrome.runtime.sendMessage         │
│  Trend alarm every 6h → /api/keyword-trend with X-Extension-Token│
└─────────────────────────────────────────────────────────────────┘
                                    │
              ┌─────────────────────┴─────────────────────┐
              │                                           │
              ▼ (Pairing: website ↔ extension)            ▼ (no YouTube DOM access)
┌─────────────────────────────────────────────────────────────────┐
│              Pairing: gaptuber.app ↔ extension (one-time)        │
│  User signs in on gaptuber.app → pairing code → extension        │
│  Extension confirms code → backend issues short-lived credential │
└─────────────────────────────────────────────────────────────────┘
                                    │
              ┌─────────────────────┴─────────────────────┐
              │                                           │
              ▼                                           ▼
┌─────────────────────────────────────────────────────────────────┐
│              gaptuber.app API (Next.js, server-side)             │
│  Validates extension credential → maps to user                   │
│  POST /api/channel-analyze → YouTube Data API v3 → scoring       │
│  POST /api/analyze          → YouTube Data API v3 → scoring → Groq│
│  POST /api/gap-scanner      → commentThreads.list API → scoring  │
│  POST /api/seo-audit        → user text → Groq                   │
│  POST /api/tag-generator    → user keyword → API → Groq          │
└─────────────────────────────────────────────────────────────────┘
                    │                   │
                    ▼                   ▼
         ┌─────────────────┐   ┌─────────────────┐
         │ YouTube Data API│   │   Groq AI       │
         │ v3 (server only)│   │   (interpretation)│
         └─────────────────┘   └─────────────────┘
```

**No content script touches the YouTube DOM.** No injected UI. No cookie harvesting. No `chrome.identity`.

---

## 6. Feature Disposition

| Feature | Verdict | Target implementation |
|---------|---------|-----------------------|
| Side panel UI (tabs, forms, results) | Keep | Unchanged; extension-owned |
| Channel Analysis | Redesign | Toolbar-action flow captures active tab URL; server fetches via API |
| Gap Scan | Redesign | User enters keyword + competitor channel IDs; server fetches via API |
| Comment Mining | Redesign or Remove | API-based `commentThreads.list` + explicit user consent + quota management; transient processing for P0 |
| SEO Audit | Keep | Unchanged; includes `X-Extension-Token` |
| Tag Generator | Keep | Unchanged; includes `X-Extension-Token` |
| Search Companion (injected UI) | Remove | Stats moved to side panel |
| Trend alert background polling | Redesign | Extension credential from `storage.session`; 6h alarm kept |
| Auto-scroll / lazy-load | Remove | Not replaced |
| `chrome.tabs.update` hijack | Remove | Active tab URL obtained only via toolbar-action flow under `activeTab` |
| `chrome.storage.local` history/tracking | Keep with explicit user clear | Chrome clears on uninstall; "Clear Local Data" button in Settings |
| Extension credential | New | `chrome.storage.session`; one-time pairing flow |
| Save idea to Vault | Keep | Unchanged server API |
| YouTube content script | Remove | Removed entirely from manifest and build |

---

## 7. Manifest Test Clarifications

| Check | What to verify | Where |
|-------|---------------|-------|
| `permissions` excludes `identity` | `chrome.identity` is not used; `identity` must not appear in `permissions` array | `extension/manifest.json` |
| Top-level `oauth2` absent | `oauth2` key must not exist at top level of manifest | `extension/manifest.json` |
| These are different checks | `permissions` is an array; `oauth2` is a top-level object key | Both verified independently |
| Canonical host only | `host_permissions` contains only `https://www.gaptuber.app/*` (verify www vs apex from `NEXT_PUBLIC_APP_URL`) | `extension/manifest.json` |

---

## 8. Source Scoping for Compliance Scans

| Permitted | Rejected |
|-----------|----------|
| Ordinary `document.querySelector` / `createElement` / DOM rendering for GapTuber's own extension interface (sidebar.html, sidebar.ts) | YouTube DOM selectors (`ytd-video-renderer`, `ytd-comment-renderer`, `#content-text`, `#video-title`, `ytd-search`) |
| Extension-owned UI rendering | Content-script registration in `manifest.json` |
| Side panel internal DOM manipulation | Scraping logic targeting YouTube pages |
| | Page injection into youtube.com (`insertBefore` into YouTube containers) |
