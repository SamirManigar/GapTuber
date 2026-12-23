# GapTuber Extension Migration Test Plan

**Status:** Plan only. No extension code modified.
**Scope:** Migration from content-script-based extension to compliant backend-API-based extension (`extension/`).
**Purpose:** Define test cases to verify the migration preserves compliant functionality while removing non-compliant YouTube DOM access.
**Constraint:** Do not modify application source, database schema, production configuration, or user data during test planning.

---

## 1. Test Categories

| Category | ID prefix | Description |
|----------|-----------|-------------|
| Manifest & permissions | MAN- | Verify manifest has no content script, no YouTube host permissions, no cookies, no identity, no oauth2 |
| Content script removal | CSR- | Verify content script not bundled/injected; no YouTube DOM scraping or page injection |
| Authentication & pairing | AUTH- | Verify Next.js-issued extension credential pairing flow; storage.session; no cookie harvesting; no chrome.identity |
| Sidebar active tab URL | TAB- | Verify active tab URL obtained only via toolbar-action flow under `activeTab` on explicit user action (background.ts, not sidebar.ts) |
| API resolution | API- | Verify server-side YouTube Data API v3 resolves channel/video resources; comment consent + quota |
| Local data | LCL- | Verify explicit user-controlled local data clearing; Chrome storage.session for credentials |
| Build & validation | BLD- | Verify extension builds, type-checks, and passes validation using existing `npm run check` |
| Root-app validation | ROOT- | Verify root-app typecheck, tests, lint, production build |
| Regression | REG- | Verify compliant feature behavior (SEO, tags, Vault, side panel) — behavior, not internal files |

---

## 2. Test Cases

### MAN — Manifest & Permissions

**MAN-01: No content_scripts in manifest**
- Steps: Read `extension/manifest.json`; assert no `content_scripts` key exists.
- Expected: `content_scripts` is absent.
- Pass/fail: Pass if absent; fail if present.

**MAN-02: No YouTube host permissions**
- Steps: Read `extension/manifest.json` `host_permissions`; assert no pattern matches `*://*.youtube.com/*` or `*://youtube.com/*`.
- Expected: Only `https://www.gaptuber.app/*` (canonical host from `NEXT_PUBLIC_APP_URL`) present.
- Pass/fail: Pass if no YouTube patterns; fail otherwise.

**MAN-03: No cookies permission**
- Steps: Read `extension/manifest.json` `permissions`; assert `cookies` is absent.
- Expected: `cookies` not in permissions list.
- Pass/fail: Pass if absent; fail if present.

**MAN-04: No identity permission**
- Steps: Read `extension/manifest.json` `permissions`; assert `identity` is absent.
- Expected: `identity` not in permissions list.
- Pass/fail: Pass if absent; fail if present.

**MAN-05: No top-level oauth2 configuration**
- Steps: Read `extension/manifest.json`; assert top-level `oauth2` key is absent.
- Expected: `oauth2` not present at top level.
- Pass/fail: Pass if absent; fail if present.

**MAN-06: Required permissions present**
- Steps: Assert `activeTab`, `storage`, `alarms`, `notifications`, `clipboardWrite` present (or minimal subset).
- Expected: Minimum required permissions for side panel + active tab URL capture.
- Pass/fail: Pass if required subset present; fail if missing.

---

### CSR — Content Script Removal

**CSR-01: Content script not in build entrypoints**
- Steps: Inspect `extension/vite.config.ts` build configuration; assert `extension/src/content/content.ts` is not an entrypoint or bundled into the extension runtime.
- Expected: Content script not part of build output.
- Pass/fail: Pass if not bundled; fail if bundled.

**CSR-02: No content.js in dist**
- Steps: After `npm run build`, list `extension/dist/`; assert no `content.js` or content-script asset exists.
- Expected: No content script file in build output.
- Pass/fail: Pass if absent; fail if present.

**CSR-03: No YouTube scraping logic in extension source**
- Steps: Grep `extension/src/` for YouTube DOM selectors (`ytd-video-renderer`, `ytd-comment-renderer`, `#content-text`, `#video-title`, `ytd-search`), scraping logic, and page injection into YouTube containers (`#secondary-inner`, `#secondary`).
- Expected: Zero matches for YouTube-targeted scraping/injection.
- Note: Ordinary `document.querySelector` / `createElement` / DOM rendering for GapTuber's own extension interface (sidebar) is permitted and excluded from this check.
- Pass/fail: Pass if zero YouTube-targeted matches; fail if any match.

**CSR-04: No content-script message handlers**
- Steps: Grep `extension/src/` for `chrome.tabs.sendMessage`, `chrome.runtime.onMessage` handling `PING`, `GET_VIDEO_DATA`, `SCRAPE_VIDEO_COMMENTS`, `RESCRAPE_NOW`, `GET_CACHED_CHANNEL`.
- Expected: Zero matches.
- Pass/fail: Pass if zero matches; fail if any match.

---

### AUTH — Extension Credential Authentication

**AUTH-01: Pairing init page exists**
- Steps: Open `https://www.gaptuber.app/auth/extension-pair` while signed in; assert the page renders and has a "Generate pairing code" button.
- Expected: Pairing page present and accessible only when signed in.
- Pass/fail: Pass if page renders; fail if missing or accessible unsigned.

**AUTH-02: Pairing init endpoint issues code**
- Steps: Call `POST /api/auth/extension-pair/init` with valid NextAuth session; assert response contains a pairing code bound to the session.
- Expected: Valid pairing code returned; code is single-use and time-bound.
- Pass/fail: Pass if pairing code present; fail otherwise.

**AUTH-03: Pairing confirm endpoint issues credential**
- Steps: Call `POST /api/auth/extension-pair/confirm` with valid pairing code; assert response contains short-lived credential with `userId`, `exp`, `scope`, `aud`.
- Expected: Valid credential returned; `aud` = `gap-tuber-extension`; `exp` in future.
- Pass/fail: Pass if credential with all fields present; fail otherwise.

**AUTH-04: Pairing code is single-use**
- Steps: Use the same pairing code twice; second call should fail.
- Expected: Second call rejected.
- Pass/fail: Pass if rejected; fail if allowed.

**AUTH-05: Pairing code is user-bound**
- Steps: User A generates code; User B attempts to confirm with User A's code; assert rejection.
- Expected: Wrong-user access rejected.
- Pass/fail: Pass if rejected; fail if allowed.

**AUTH-06: Pairing code is time-bound**
- Steps: Use an expired pairing code; assert rejection.
- Expected: Expired code rejected.
- Pass/fail: Pass if rejected; fail if allowed.

**AUTH-07: Pairing code hashed at rest**
- Steps: Inspect server-side storage of pairing codes; assert codes are stored as hashes, not plaintext.
- Expected: Hashed at rest.
- Pass/fail: Pass if hashed; fail if plaintext.

**AUTH-08: Pairing endpoints rate-limited**
- Steps: Inspect `POST /api/auth/extension-pair/init` and `/confirm` for rate limiting per IP and per user.
- Expected: Rate limiting present.
- Pass/fail: Pass if rate-limited; fail if not.

**AUTH-09: Expired credential rejected**
- Steps: Call API with expired credential; assert 401/403.
- Expected: Request rejected.
- Pass/fail: Pass if rejected; fail if allowed.

**AUTH-10: Credential revocation (extension only)**
- Steps: Call `POST /api/auth/extension-pair/revoke`; assert extension credentials invalidated but YouTube OAuth tokens NOT cleared and Google grant NOT revoked.
- Expected: Extension credentials revoked; YouTube tokens intact.
- Pass/fail: Pass if extension revoked only; fail if YouTube tokens cleared.

**AUTH-11: Credential stored in chrome.storage.session**
- Steps: Inspect extension code; assert extension credential is written to `chrome.storage.session`, not `chrome.storage.local`.
- Expected: Session storage used for credential.
- Pass/fail: Pass if session storage; fail if local storage.

**AUTH-12: No session-cookie harvesting in background**
- Steps: Grep `extension/src/background/` for `chrome.cookies.getAll`, `__Secure-authjs.session-token`, `authjs.session-token`.
- Expected: Zero matches.
- Pass/fail: Pass if zero matches; fail if any match.

**AUTH-13: No chrome.identity usage**
- Steps: Grep `extension/src/` for `chrome.identity`.
- Expected: Zero matches.
- Pass/fail: Pass if zero matches; fail if any match.

**AUTH-14: X-Extension-Token on authenticated API calls**
- Steps: Inspect sidebar API call code; assert `X-Extension-Token` header read from `chrome.storage.session` is included on authenticated endpoints (`/api/analyze`, `/api/channel-analyze`, `/api/gap-scanner`, `/api/save-idea`, `/api/keyword-trend`, `/api/credits/balance`).
- Expected: Header present on authenticated calls.
- Pass/fail: Pass if present; fail if absent.

**AUTH-15: Public endpoints exclude X-Extension-Token**
- Steps: Inspect public endpoint calls; assert `X-Extension-Token` is not required or sent where authentication is not needed.
- Expected: Public endpoints work without credential.
- Pass/fail: Pass if excluded; fail if required.

---

### TAB — Active Tab URL Capture (Toolbar-Action Flow)

**TAB-01: Active tab URL only via toolbar-action invocation**
- Steps: Inspect `extension/src/background/background.ts`; assert `chrome.tabs.query({ active: true, ... })` is called only in `action.onClicked` handler (toolbar action), not in sidebar.ts button click handlers, not on initialization, not on background polling.
- Expected: URL capture gated behind toolbar-action invocation under `activeTab`.
- Pass/fail: Pass if gated; fail if called on side-panel button click, init, or poll.

**TAB-02: Only URL string captured, no DOM access**
- Steps: Assert the active tab handler reads only `tab.url` string; no `chrome.tabs.executeScript` or DOM injection into YouTube pages.
- Expected: Only URL string obtained.
- Pass/fail: Pass if URL only; fail if DOM access present.

**TAB-03: URL passed to side panel via extension messaging**
- Steps: Assert background sends tab URL to side panel via `chrome.runtime.sendMessage` or controlled state; side panel receives and displays it for user confirmation.
- Expected: URL passed via extension messaging.
- Pass/fail: Pass if messaging present; fail if sidebar accesses tab directly.

**TAB-04: activeTab permission used**
- Steps: Assert `activeTab` is in `extension/manifest.json` `permissions`.
- Expected: Present.
- Pass/fail: Pass if present; fail if absent.

---

### API — Server-Side YouTube Data API Resolution

**API-01: Channel Analysis resolves via YouTube API v3**
- Steps: Call `POST /api/channel-analyze` with `{ channelUrl }`; assert server calls YouTube Data API v3 (`channels.list`, `search.list`, `videos.list`) and does not require scraped video array.
- Expected: Server-side resolution succeeds; no DOM-scraped input required.
- Pass/fail: Pass if resolved via API; fail if scraped data required.

**API-02: Gap Scan resolves competitors via YouTube API v3**
- Steps: Call `POST /api/analyze` with `{ keyword, competitors: [channelIds] }`; assert server fetches competitor videos via API v3.
- Expected: Competitor videos fetched server-side.
- Pass/fail: Pass if API-based; fail if DOM-dependent.

**API-03: Comment Mining requires explicit consent**
- Steps: Call `POST /api/gap-scanner` with `{ keyword, videoId }` without prior consent marker; assert request is rejected or consent required.
- Expected: Consent enforced before comment processing.
- Pass/fail: Pass if consent required; fail if comments processed without consent.

**API-04: Comment Mining via commentThreads.list API with quota management**
- Steps: With consent, call `POST /api/gap-scanner`; assert server calls `commentThreads.list` (not DOM scraping) and tracks API quota usage; handles pagination, empty/disabled comments, quota exhaustion.
- Expected: API-based comment fetch with quota tracking and edge-case handling.
- Pass/fail: Pass if API-based + quota + edge cases; fail if DOM-scraped or no quota.

**API-05: Comment processing transient for P0**
- Steps: Call `POST /api/gap-scanner` with consent; assert comments are processed and returned but NOT persisted to any database table (no `scans.rawData` comment storage).
- Expected: Transient processing only.
- Pass/fail: Pass if not persisted; fail if persisted.

**API-06: Keyword trend via extension credential**
- Steps: Call `POST /api/keyword-trend` with `X-Extension-Token`; assert validation succeeds for valid credential, fails for invalid/missing.
- Expected: Credential validated.
- Pass/fail: Pass if validation works; fail otherwise.

---

### LCL — Local Data Control

**LCL-01: Clear Local Data button exists**
- Steps: Open sidebar Settings; assert "Clear Local Data" button present.
- Expected: Button present.
- Pass/fail: Pass if present; fail if absent.

**LCL-02: Clear Local Data clears storage.local**
- Steps: Click "Clear Local Data"; assert `chrome.storage.local` keys (`analysisHistory`, `trackedKeywords`, `channelData`, `trendAlertHistory`, `trendNotificationTargets`) are cleared.
- Expected: All local data removed.
- Pass/fail: Pass if cleared; fail if any key remains.

**LCL-03: Extension credential in storage.session cleared on session end or revoke**
- Steps: Inspect code; assert credential is cleared from `chrome.storage.session` on session end or via "Revoke extension access".
- Expected: Credential cleared.
- Pass/fail: Pass if cleared; fail if retained.

**LCL-04: No onInstalled uninstall handler**
- Steps: Grep `extension/src/background/` for `chrome.runtime.onInstalled` with reason `uninstall`.
- Expected: Zero matches.
- Pass/fail: Pass if zero matches; fail if present.

---

### BLD — Build & Validation

**BLD-01: Extension build succeeds**
- Steps: Run `npm run build` in `extension/`.
- Expected: Build completes without errors.
- Pass/fail: Pass if exit code 0; fail otherwise.

**BLD-02: Extension type-check passes**
- Steps: Run `npm run type-check` in `extension/`.
- Expected: Type-check completes without errors.
- Pass/fail: Pass if exit code 0; fail otherwise.

**BLD-03: Extension validate passes**
- Steps: Run `npm run validate` in `extension/`.
- Expected: `validate-build.mjs` passes (required files present, no legacy Vercel hostname, no localhost endpoints, no remote scripts/stylesheets, no missing assets, no version drift). Note: `content.js` is no longer a required file.
- Pass/fail: Pass if all pass; fail if any fail.

**BLD-04: Full check passes**
- Steps: Run `npm run check` in `extension/` (type-check + build + validate).
- Expected: All checks pass.
- Pass/fail: Pass if exit code 0; fail otherwise.

---

### ROOT — Root-App Validation

**ROOT-01: Root-app typecheck passes**
- Steps: Run `npm run typecheck` in `app/`.
- Expected: TypeScript compiles without errors.
- Pass/fail: Pass if exit code 0; fail otherwise.

**ROOT-02: Root-app tests pass**
- Steps: Run `npm test` in `app/`.
- Expected: Vitest test suite passes.
- Pass/fail: Pass if exit code 0; fail otherwise.

**ROOT-03: Root-app lint passes**
- Steps: Run `npm run lint` in `app/`.
- Expected: ESLint passes.
- Pass/fail: Pass if exit code 0; fail otherwise.

**ROOT-04: Root-app production build passes**
- Steps: Run `npm run build` in `app/`.
- Expected: Next.js production build completes without errors.
- Pass/fail: Pass if exit code 0; fail otherwise.

---

### REG — Regression (Feature Behavior)

**REG-01: SEO Audit behaves correctly**
- Steps: Open sidebar SEO Audit tab; enter title and keyword; submit; assert API call to `/api/seo-audit` is made and results are rendered in the side panel.
- Expected: SEO audit functions as before (behavior preserved).
- Pass/fail: Pass if results render; fail if broken.

**REG-02: Tag Generator behaves correctly**
- Steps: Open sidebar Tag Generator tab; enter keyword/niche; submit; assert API call to `/api/tag-generator` is made and tags are rendered.
- Expected: Tag generator functions as before.
- Pass/fail: Pass if tags render; fail if broken.

**REG-03: Save to Vault behaves correctly**
- Steps: From Gap Scan results, click "Save Idea to Vault"; assert POST to `/api/save-idea` succeeds and confirmation appears.
- Expected: Idea saved to Vault.
- Pass/fail: Pass if saved; fail if failed.

**REG-04: Side panel tabs render correctly**
- Steps: Open sidebar; assert tabs (Channel Analysis, Gap Scan, History, Tracked Keywords, SEO Audit, Tag Generator, Settings) are present and switchable.
- Expected: UI structure intact.
- Pass/fail: Pass if tabs present; fail if missing.

**REG-05: Vault and AuraBot features behave correctly**
- Steps: Assert Vault idea listing and AuraBot chat features are accessible and functional via their existing routes/UI.
- Expected: Features behave as before.
- Pass/fail: Pass if functional; fail if broken.

**REG-06: No YouTube DOM access at runtime**
- Steps: Load the extension in a test browser, navigate to a YouTube page, open the side panel, and assert no modification to the YouTube page DOM occurs (no injected elements, no scraped data sent from content script).
- Expected: YouTube page unmodified by extension.
- Pass/fail: Pass if unmodified; fail if extension modifies YouTube DOM.

---

## 3. Test Execution Order

1. MAN-01 through MAN-06 (manifest baseline)
2. CSR-01 through CSR-04 (content script removal)
3. AUTH-01 through AUTH-15 (credential auth + pairing)
4. TAB-01 through TAB-04 (active tab URL)
5. API-01 through API-06 (server-side API resolution)
6. LCL-01 through LCL-04 (local data control)
7. BLD-01 through BLD-04 (build & validation)
8. ROOT-01 through ROOT-04 (root-app validation)
9. REG-01 through REG-06 (regression)

All tests must pass before the migration is considered complete. No test requires modifying production settings or user data. The extension must not be published until the complete migration passes all phases.
