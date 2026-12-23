# GapTuber Remediation Plan — P0 and P1

**Status:** Plan only. No application code modified. No production settings changed. No data deleted.
**Scope:** `app/` (Next.js API + DB) and `extension/` (Manifest V3 Chrome extension).
**Prerequisite:** Review this plan and the exact file-level changes below before any implementation begins.

---

## 0. Guiding Constraints

| Constraint | Application |
|------------|-------------|
| Do not modify application code until this plan is reviewed | All changes below are proposed, not applied |
| Do not delete existing code, user data, or historical migrations | All existing tables, routes, and extension files remain intact |
| Do not change production OAuth permissions | `auth.ts` scopes remain `youtube.readonly` + `yt-analytics.readonly` |
| Do not change production payment settings, encryption keys, or production data | Preserved |
| Do not deploy | No build, migration, or release actions |
| Preserve scoring algorithms | `scoring.ts`, `outcome-learning.ts`, `channel-prompts.ts` unchanged |
| Preserve onboarding, Vault, AuraBot, Watchtower, payments, research history | All retained wherever compliant |
| Split implementation into P0-A / P0-B / P0-C / P0-D on one isolated feature branch | See Section 8 |
| Do not publish the extension until the complete migration passes | All phases must complete with passing tests |
| Comment processing transient for P0 | Do not persist newly fetched comments without retention/provenance/deletion policy |

---

## 1. Verification of Audit Documents Against Source Code

Each claim in the six audit docs was traced to the source below. No discrepancies found that change the risk classification.

| Audit claim | Source file:line | Verified |
|-------------|------------------|----------|
| Extension scrapes YouTube DOM (video, search, comments, current video) | `extension/src/content/content.ts:105-349` | Yes |
| Auto-scroll lazy-load forcing | `extension/src/content/content.ts:444-457` | Yes |
| Injected Search Companion UI on YouTube search pages | `extension/src/content/content.ts:658-774, 801-810` | Yes |
| Background session-cookie harvesting | `extension/src/background/background.ts:57-69` | Yes |
| Background 6h trend polling via session cookies | `extension/src/background/background.ts:31-131` | Yes |
| Active-tab hijack to competitor URLs | `extension/src/sidebar/sidebar.ts:278-290` | Yes |
| `chrome.storage.local` without TTL on history/keywords | `extension/src/sidebar/sidebar.ts:163-274` | Yes |
| OAuth scopes `youtube.readonly` + `yt-analytics.readonly` | `app/src/auth.ts:15-27` | Yes |
| Encrypted OAuth tokens (`TOKEN_ENCRYPTION_KEY`, AES-256-GCM) | `app/src/lib/token-crypto.ts`, `app/src/db/queries.ts:120-151` | Yes |
| No OAuth revocation webhook or token deletion on disconnect | `app/src/auth.ts` (no revocation logic) | Yes |
| No retention TTL on DB tables | `app/src/db/schema.ts` (no TTL columns or jobs) | Yes |
| Scoring algorithms: velocity, saturation, frustration, engagement, trend, competition, composite | `app/src/lib/engine/scoring.ts:170-612` | Yes |
| Outcome learning ±15% cap, geometric mean | `app/src/lib/engine/outcome-learning.ts:54-76` | Yes |
| Revenue estimate from views × niche CPM | `app/src/lib/engine/scoring.ts:728-763` | Yes |
| Payments: Razorpay + Lemon Squeezy | `app/package.json:49-50`, `app/.env.example:33-43`, `app/src/app/api/razorpay/` | Yes |
| Rate limiting: Upstash Redis + in-memory fallback | `app/src/lib/rate-limit.ts` | Yes |
| Cron snapshot endpoint | `app/vercel.json:3-7`, `app/src/app/api/cron/snapshots/` | Yes |
| Extension build entrypoints include content.ts | `extension/vite.config.ts:36` | Yes |
| validate-build.mjs requires content.js | `extension/scripts/validate-build.mjs:12` | Yes |
| `npm run check` = type-check + build + validate | `extension/package.json:11` | Yes |
| Settings page pattern for adding pairing UI | `app/src/app/dashboard/settings/page.tsx` | Yes |
| Sign-in page pattern for auth UI | `app/src/app/auth/signin/page.tsx` | Yes |

**Correction from initial audit:** Sentiment analysis of comments obtained via YouTube Data API `commentThreads.list` (with user authorization where required) is a standard API use. The compliance issue is specifically **DOM scraping of comments** and transmitting them to a third-party AI without user consent, not sentiment analysis itself.

---

## 2. Function Separation: Approved / Approval-Pending / Non-Compliant / Removed

### 2.1 Approved — Can proceed within current permissions (subject to P1 hardening)

| Feature | File(s) | Basis |
|---------|---------|-------|
| YouTube Data API v3 server calls (search, videos, channels, commentThreads) | `app/src/lib/youtube-server.ts` | Standard API use with API keys |
| NextAuth Google sign-in with `youtube.readonly` + `yt-analytics.readonly` | `app/src/auth.ts:15-27` | Scoped OAuth with user consent |
| Encrypted OAuth token storage | `app/src/lib/token-crypto.ts`, `app/src/db/queries.ts:120-151` | AES-256-GCM at rest |
| Side panel UI (extension-owned, not injected into YouTube pages) | `extension/src/sidebar/sidebar.ts`, `extension/manifest.json:35-37` | Extension-confined UI |
| SEO audit (user-supplied text + AI) | `app/src/app/api/seo-audit/`, `extension/src/sidebar/sidebar.ts:1528` | No YouTube page interaction |
| Tag generator (user-supplied keyword + API) | `app/src/app/api/tag-generator/`, `extension/src/sidebar/sidebar.ts:1725` | No DOM scraping |
| Save idea to Vault | `app/src/app/api/save-idea/route.ts`, `extension/src/sidebar/sidebar.ts:536` | User-supplied + AI output |
| AuraBot chat | `app/src/app/api/aurabot/`, `app/src/app/api/chat/`, `app/src/lib/engine/ai-grounding.ts` | User messages + AI replies |
| Credit deduction + payment accounting | `app/src/db/queries.ts:81-100`, `app/src/app/api/razorpay/`, `app/src/app/api/lemonsqueezy/` | Usage accounting |
| Rate limiting | `app/src/lib/rate-limit.ts` | Per-endpoint limits |
| Cron snapshot endpoint | `app/src/app/api/cron/snapshots/`, `app/vercel.json` | Scheduled server task |
| Extension pairing authentication (one-time, short-lived credential) | New endpoints + `chrome.storage.session` | Replaces cookie harvesting and chrome.identity |

### 2.2 Approval-Pending — Retain code, gate behind written YouTube approval before commercial exposure

| Feature | File(s) | Why approval needed | Gate mechanism |
|---------|---------|---------------------|----------------|
| Composite gap score / velocity / saturation / competition scores (credits-gated) | `app/src/lib/engine/scoring.ts:786-1083`, `app/src/app/api/analyze/route.ts` | Derived metrics commercialized via credits | Feature flag; do not charge until approval |
| Revenue estimates | `app/src/lib/engine/scoring.ts:728-763`, `app/src/app/api/channel-analyze/route.ts:368-392` | Financial projections from public views | Feature flag; label as illustrative only |
| Watchtower / competitor monitors / outlier detection | `app/src/db/schema.ts:260-294`, `app/src/lib/engine/scoring.ts:818-838` | Cross-channel aggregation of third-party data | Feature flag; require written approval |
| Outcome-learning recommendation adjustments | `app/src/lib/engine/outcome-learning.ts`, `app/src/db/schema.ts:338-342` | Derived-metrics loop on creator outcomes | Feature flag; preserve ±15% cap |

### 2.3 Non-Compliant as-is — Must be redesigned before any release (P0)

| Feature | File(s) | Defect | Required action |
|---------|---------|--------|-----------------|
| DOM scraping of YouTube pages | `extension/src/content/content.ts:105-457` | Scraping outside API; automated UI interaction | Remove content script entirely; server fetches via YouTube Data API v3 |
| Auto-scroll lazy-load forcing | `extension/src/content/content.ts:444-457` | Automated interaction with YouTube UI | Remove entirely |
| Injected Search Companion UI | `extension/src/content/content.ts:658-774, 801-810` | Third-party UI on YouTube pages | Remove injection; move stats to side panel |
| Session-cookie harvesting in background | `extension/src/background/background.ts:57-69`, `extension/src/sidebar/sidebar.ts:407-432` | Session reuse outside signed-in tab | Replace with one-time pairing + short-lived extension credential |
| Active-tab hijack to competitor URLs | `extension/src/sidebar/sidebar.ts:278-290` | Non-consensual tab navigation | Move capture to background.ts via toolbar action under `activeTab` |
| `chrome.storage.local` without TTL | `extension/src/sidebar/sidebar.ts:163-274` | Indefinite local storage | `chrome.storage.session` for credentials; explicit user clear for local data |
| Comment mining via DOM scraping | `extension/src/content/content.ts:243-274, 463-489`, `extension/src/sidebar/sidebar.ts:1119-1213` | Scraped comments sent to AI without consent | Remove DOM comment scraping; optional API-based `commentThreads.list` + explicit consent; transient processing for P0 |
| No OAuth revocation cleanup | `app/src/auth.ts` (no revocation) | Tokens persist after Google revocation | Add revocation endpoint + token deletion |
| Comment persistence without retention policy | `app/src/app/api/gap-scanner/route.ts`, `app/src/db/schema.ts` | Newly fetched comments stored without retention/provenance/deletion | Make comment processing transient for P0; do not persist |

### 2.4 Removed — Content script eliminated per target architecture

| Feature | File(s) | Disposition |
|---------|---------|-------------|
| YouTube content script registration | `extension/manifest.json` `content_scripts` | Removed |
| Content script runtime | `extension/src/content/content.ts` | Removed from build/injection path (file retained for reference) |
| PING / GET_VIDEO_DATA content-script workflows | `extension/src/content/content.ts`, `extension/src/sidebar/sidebar.ts` | Removed; replaced by backend API resolution |
| `chrome.cookies` permission | `extension/manifest.json` | Removed |
| `chrome.identity` / `oauth2` | (not implemented) | Not used |

---

## 3. Extension Authentication — One-Time Pairing Flow

The extension does **not** use `chrome.identity`. NextAuth remains the sole authentication system on the Next.js backend. The extension authenticates via a short-lived extension credential established through a one-time pairing flow between the authenticated GapTuber website and the extension.

### 3.1 Pairing flow

1. User signs in to `https://www.gaptuber.app` via NextAuth (Google OAuth with `youtube.readonly` + `yt-analytics.readonly`).
2. User navigates to the dashboard Settings page (`/dashboard/settings`) and finds the **Extension Pairing** section.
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

---

## 4. P0 Remediation — Split into Four Phases

### P0-A: Content-script and manifest removal

**Files changed:**
- `extension/vite.config.ts` — Remove `content` entrypoint from `rollupOptions.input`
- `extension/manifest.json` — Remove `content_scripts` array; remove `host_permissions: "*://*.youtube.com/*"` (keep only canonical GapTuber API host); remove `permissions: "cookies"`; do not add `identity` or top-level `oauth2`; permissions: `["activeTab", "storage", "alarms", "notifications", "clipboardWrite"]` (retain only where actual functionality requires)
- `extension/scripts/validate-build.mjs` — Remove `content.js` from `requiredFiles`
- `extension/src/content/content.ts` — Excluded from build (retained for reference, not deleted)

**What is removed:**
- All YouTube DOM scraping (`scrapeVideoData`, `scrapeComments`, `scrapeSearchResults`, `scrapeCurrentVideoData`, `autoScrapeChannel`, `scrapeTopComments`)
- Auto-scroll lazy-load forcing
- Search Companion UI injection
- `yt-navigate-finish` listener
- All content-script message handlers (`PING`, `GET_VIDEO_DATA`, `SCRAPE_VIDEO_COMMENTS`, `GET_CACHED_CHANNEL`, `RESCRAPE_NOW`)

### P0-B: Extension authentication (one-time pairing)

**Files changed (new):**
- `app/src/app/api/auth/extension-pair/init/route.ts` (new) — Generate pairing code bound to NextAuth session; rate-limited; hash code at rest
- `app/src/app/api/auth/extension-pair/confirm/route.ts` (new) — Validate single-use pairing code; issue extension credential
- `app/src/app/api/auth/extension-pair/revoke/route.ts` (new) — Revoke only extension credentials (NOT YouTube OAuth tokens)
- `app/src/app/auth/extension-pair/page.tsx` (new) — Signed-in web UI page that calls `/api/auth/extension-pair/init` and displays pairing code

**Files changed (existing):**
- `app/src/app/dashboard/settings/page.tsx` — Add Extension Pairing section linking to `/auth/extension-pair`
- `extension/src/background/background.ts` — Replace `getSessionToken()` with credential read from `chrome.storage.session`; send `X-Extension-Token` header; handle expiry; capture active tab URL on `action.onClicked` toolbar invocation
- `extension/src/sidebar/sidebar.ts` — Pairing code-entry UI; `getAuthStatus()` using `X-Extension-Token`; remove all `chrome.cookies.getAll` and `X-Session-Token` usage; remove active-tab capture from sidebar (moved to background)

### P0-C: API-first functionality

**Files changed:**
- `extension/src/background/background.ts` — `action.onClicked` handler: capture active tab URL under `activeTab`, pass to side panel via extension messaging/runtime state
- `extension/src/sidebar/sidebar.ts` — Channel Analysis: receive active tab URL from background; user confirms/edits URL; POST `/api/channel-analyze` with `channelUrl`. Gap Scan: POST `/api/analyze`. Comment Mining (optional, behind explicit consent): POST `/api/gap-scanner` with `keyword` + `videoId`; transient processing for P0 (no comment persistence without retention policy). All authenticated API calls include `X-Extension-Token`; public endpoints exclude it. Remove `analyzeCompetitorChannel` active-tab hijack.
- `app/src/app/api/channel-analyze/route.ts` — Accept `channelUrl` only; server fetches videos via YouTube Data API v3
- `app/src/app/api/gap-scanner/route.ts` — Accept `{ keyword, videoId }`; server calls `commentThreads.list` with user consent and quota tracking; transient response (no comment persistence for P0)
- `app/src/app/api/keyword-trend/route.ts` — Accept `X-Extension-Token` header; validate credential

### P0-D: Regression and release validation

**Files changed:** None (validation only)
- Run `npm run check` in `extension/` (type-check + build + validate)
- Run root-app `npm run typecheck`, `npm test`, `npm run lint`, `npm run build`
- Automated coverage: pairing-code expiry, reuse, wrong-user access, credential expiry/revocation, Comment Mining consent/pagination/empty/disabled comments/quota exhaustion
- Do not publish until all tests pass

---

## 5. P1 Remediation — File-by-File Changes (Exact)

### 5.1 `app/src/db/schema.ts`

**Add (additive only; no existing columns removed):**
- `scans.provenance` JSONB — records which data classes contributed each field
- `ideaVault.data_class_tags` JSONB — tags each idea with source class
- `users.data_retention_until` timestamp — optional user-requested deletion deadline
- `users.oauth_revoked_at` timestamp — records when Google access was revoked

### 5.2 `app/src/lib/rate-limit.ts`

**Change:**
- Add per-tier limit support (free vs pro) — implement by reading `users.tier` and adjusting `max`

### 5.3 `app/src/app/api/auth/revoke/route.ts` (new file)

**Add:**
- POST handler: validate session, call Google OAuth revocation, clear stored tokens, set `oauth_revoked_at` (Google account disconnection only)

### 5.4 Extension `chrome.storage` usage

**Change:**
- Extension credential stored in `chrome.storage.session` (cleared on browser restart, extension reload, update, or disable)
- User data (history, tracked keywords) in `chrome.storage.local` with explicit user-controlled clear
- No `chrome.runtime.onInstalled` uninstall handler; Chrome clears `storage.local` on uninstall
- Settings page includes "Clear Local Data" button
- Re-pairing after session-clearing events is acceptable (no secure renewal mechanism to avoid cookie fallback)

---

## 6. Preservation Guarantee

The following are explicitly **not** touched by P0/P1:
- `app/src/lib/engine/scoring.ts` — all algorithms preserved
- `app/src/lib/engine/outcome-learning.ts` — ±15% cap, geometric mean preserved
- `app/src/lib/engine/channel-prompts.ts`, `channel-schemas.ts` — preserved
- `app/src/lib/engine/ai-grounding.ts` — preserved
- `app/src/db/migrations/` — historical migrations untouched
- `app/src/app/api/razorpay/`, `app/src/app/api/lemonsqueezy/` — payments preserved
- `app/src/app/api/save-idea/`, `app/src/app/api/vault/` — Vault preserved
- `app/src/app/api/aurabot/`, `app/src/app/api/chat/` — AuraBot preserved
- `app/src/app/api/watchtower/`, `app/src/app/api/competitors/` — Watchtower code preserved (gated behind approval flag)
- `app/src/app/api/onboarding/` — onboarding preserved
- `app/src/app/api/scans/`, `app/src/app/api/dashboard/` — research history preserved
- Production OAuth scopes, payment settings, encryption keys, production data — unchanged

---

## 7. Acceptance Criteria for P0

**P0-A:**
1. `extension/manifest.json` has no `content_scripts` key.
2. `host_permissions` contains only the canonical GapTuber API host (no YouTube patterns).
3. `permissions` excludes `cookies`, `identity`, and top-level `oauth2` is absent.
4. `extension/vite.config.ts` `rollupOptions.input` has no `content` key.
5. `extension/scripts/validate-build.mjs` `requiredFiles` excludes `content.js`.

**P0-B:**
6. Pairing init page exists at `/auth/extension-pair` (signed-in web UI) and calls `/api/auth/extension-pair/init`.
7. Pairing confirm endpoint validates the code and issues a short-lived credential with `userId`, `exp`, `scope`, `aud`.
8. Pairing codes are single-use, time-bound, hashed at rest, user-bound, rate-limited.
9. Credential is stored in `chrome.storage.session` by the extension.
10. Extension background worker sends `X-Extension-Token` instead of session cookies.
11. No `chrome.cookies.getAll` or `chrome.identity` usage remains.
12. `/api/auth/extension-pair/revoke` revokes only extension credentials; does NOT clear YouTube OAuth tokens or Google grant.
13. Credential expiration handled; expired credentials prompt re-pairing.

**P0-C:**
14. Active tab URL captured in `background.ts` via `action.onClicked` toolbar invocation under `activeTab`; passed to side panel via extension messaging.
15. Side panel button click alone does NOT capture active tab URL.
16. Server-side YouTube Data API v3 resolves channel/video resources.
17. Comment mining requires explicit user consent before `commentThreads.list` call.
18. Comment processing transient for P0 (no comment persistence without retention/provenance/deletion policy).
19. API quota management applied to `commentThreads.list` calls (pagination, empty/disabled comments, quota exhaustion).
20. Authenticated API requests include `X-Extension-Token`; public endpoints exclude it.

**P0-D:**
21. `npm run check` in `extension/` passes (type-check + build + validate).
22. Root-app `npm run typecheck`, `npm test`, `npm run lint`, `npm run build` all pass.
23. Automated coverage: pairing-code expiry, reuse, wrong-user access, credential expiry/revocation, Comment Mining consent/pagination/empty/disabled comments/quota exhaustion.
24. No extension published until complete migration passes.

---

## 8. Branch and Commit Strategy

- Create isolated feature branch (e.g., `feat/extension-compliance-migration`).
- Intermediate commits per phase:
  - `P0-A: Remove content script and YouTube host permissions`
  - `P0-B: Add extension pairing authentication`
  - `P0-C: API-first sidebar functionality`
  - `P0-D: Regression validation and release readiness`
- Each commit must have passing tests before the next phase begins.
- Do not merge to main or publish until P0-D complete.

---

## 9. Next Step

Review this plan and `docs/FEATURE_PERMISSION_MATRIX.md`, `docs/EXTENSION_TARGET_ARCHITECTURE.md`, `docs/RETENTION_AND_DELETION_DESIGN.md`, and `docs/EXTENSION_MIGRATION_TEST_PLAN.md`. Once approved, implementation begins with P0-A.
