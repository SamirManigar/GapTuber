# GapTuber Feature Permission Matrix

**Status:** Plan only. No code modified.
**Purpose:** Classify every GapTuber feature by compliance status, required approval, and the data classes it touches.
**Data classes (from docs/DATA_PROVENANCE_MAP.md):**
1. Official YouTube API data (server-side, API keys)
2. Independently licensed market data (Exa, Filmot)
3. Creator-owned Analytics (OAuth `yt-analytics.readonly`)
4. User-supplied research material (keywords, URLs, SEO text, chat)
5. AI-generated interpretation (Groq + deterministic scoring)

**Compliance statuses:**
- **APPROVED** — Operates within current verified permissions; no additional YouTube approval required.
- **APPROVAL_PENDING** — Code retained; must not be commercially exposed until written YouTube approval is obtained.
- **NON_COMPLIANT** — Must be redesigned before any release; current implementation violates policy or requires written approval not yet held.
- **REMOVED** — Removed per target architecture (see docs/EXTENSION_TARGET_ARCHITECTURE.md).

---

## Matrix

| # | Feature | Status | File(s) | Data classes | Approval required | Notes |
|---|---------|--------|---------|--------------|-------------------|-------|
| 1 | Google OAuth sign-in (`youtube.readonly`, `yt-analytics.readonly`) | APPROVED | `app/src/auth.ts:15-27` | 3 (Analytics consent) | No — standard scoped OAuth | Consent screen must be published/verified by Google |
| 2 | YouTube Data API v3 server calls (search, videos, channels, commentThreads) | APPROVED | `app/src/lib/youtube-server.ts` | 1 | No — standard API use | Quota-managed via 3 API keys + Upstash cache |
| 3 | Encrypted OAuth token storage (AES-256-GCM) | APPROVED | `app/src/lib/token-crypto.ts`, `app/src/db/queries.ts:120-151` | 1, 3 | No | `TOKEN_ENCRYPTION_KEY` must remain stable |
| 4 | Side panel UI (extension-owned) | APPROVED | `extension/src/sidebar/sidebar.ts`, `extension/manifest.json:35-37` | 4 | No | Not injected into YouTube pages |
| 5 | SEO audit (user text + AI) | APPROVED | `app/src/app/api/seo-audit/`, `sidebar.ts:1528` | 4, 5 | No | No YouTube page interaction |
| 6 | Tag generator (user keyword + API search) | APPROVED | `app/src/app/api/tag-generator/`, `sidebar.ts:1725` | 1, 4, 5 | No | No DOM scraping |
| 7 | Save idea to Vault | APPROVED | `app/src/app/api/save-idea/route.ts`, `sidebar.ts:536` | 4, 5 | No | User-supplied + AI output |
| 8 | AuraBot chat | APPROVED | `app/src/app/api/aurabot/`, `app/src/app/api/chat/`, `app/src/lib/engine/ai-grounding.ts` | 4, 5 | No | User messages + AI replies; grounding rules applied |
| 9 | Credit deduction + payment accounting | APPROVED | `app/src/db/queries.ts:81-100`, `app/src/app/api/razorpay/`, `app/src/app/api/lemonsqueezy/` | 4 | No | Payments outside YouTube policy scope |
| 10 | Rate limiting | APPROVED | `app/src/lib/rate-limit.ts` | — | No | Per-endpoint limits; tier support TODO |
| 11 | Cron snapshot endpoint | APPROVED | `app/src/app/api/cron/snapshots/`, `app/vercel.json` | — | No | Requires `CRON_SECRET` |
| 12 | Extension pairing authentication (one-time, short-lived credential) | APPROVED | New endpoints + `chrome.storage.session` | 4 | No | Replaces cookie harvesting and chrome.identity |
| 13 | Extension pairing web UI (`/auth/extension-pair`) | APPROVED | `app/src/app/auth/extension-pair/page.tsx` (new) | 4 | No | Signed-in web UI that generates pairing codes |
| 14 | Gap Scan (credits-gated, composite score) | APPROVAL_PENDING | `app/src/lib/engine/scoring.ts:786-1083`, `app/src/app/api/analyze/route.ts` | 1, 4, 5 | **Yes** — derived metrics commercialized via credits | Gate behind feature flag; do not charge until approval |
| 15 | Channel Analysis | APPROVAL_PENDING | `app/src/app/api/channel-analyze/route.ts`, `app/src/lib/engine/channel-prompts.ts` | 1, 4, 5 | **Yes** — custom channel health scores | Gate behind feature flag |
| 16 | Revenue estimates | APPROVAL_PENDING | `app/src/lib/engine/scoring.ts:728-763`, `channel-analyze/route.ts:368-392` | 1, 5 | **Yes** — financial projections from public views | Label illustrative only until approval |
| 17 | Watchtower / competitor monitors / outlier detection | APPROVAL_PENDING | `app/src/db/schema.ts:260-294`, `scoring.ts:818-838` | 1, 5 | **Yes** — cross-channel aggregation of third-party data | Gate behind feature flag |
| 18 | Outcome-learning recommendation adjustments | APPROVAL_PENDING | `app/src/lib/engine/outcome-learning.ts`, `schema.ts:338-342`, `schema.ts:378-392` | 1, 5 | **Yes** — derived-metrics loop on creator outcomes | Preserve ±15% cap; gate behind approval |
| 19 | Exa neural search grounding | APPROVED (optional) | `app/src/lib/ai-grounding.ts:42-84` | 2 | No — separate licence | Optional enrichment; clearly labelled |
| 20 | Filmot caption search | APPROVED (optional) | `.env.example: FILMOT_API_KEY` | 2 | No — separate licence | Optional; not yet wired |
| 21 | YouTube content script | REMOVED | `extension/src/content/content.ts`, `extension/manifest.json`, `extension/vite.config.ts` | 1 (scraped) | N/A | Removed entirely; no passive relay retained |
| 22 | DOM scraping of YouTube pages | REMOVED | `extension/src/content/content.ts:105-457` | — | N/A | Removed; replaced by server-side YouTube Data API v3 |
| 23 | Auto-scroll lazy-load forcing | REMOVED | `extension/src/content/content.ts:444-457` | — | N/A | Removed entirely |
| 24 | Injected Search Companion UI | REMOVED | `extension/src/content/content.ts:658-774, 801-810` | — | N/A | Removed; stats moved to side panel |
| 25 | Session-cookie background polling | REMOVED | `extension/src/background/background.ts:57-69, 31-131` | 4 (session) | N/A | Replaced by pairing + short-lived extension credential |
| 26 | Active-tab hijack to competitor URLs | REMOVED | `extension/src/sidebar/sidebar.ts:278-290` | — | N/A | Replaced by toolbar-action flow under `activeTab` in background.ts |
| 27 | Comment mining via DOM scraping | REMOVED | `extension/src/content/content.ts:243-274, 463-489`, `sidebar.ts:1119-1213` | 1 (scraped comments) | N/A | Removed; optional API-based `commentThreads.list` + consent + quota; transient for P0 |
| 28 | Comment persistence without retention policy | REMOVED (P0) | `app/src/app/api/gap-scanner/route.ts`, `app/src/db/schema.ts` | 4 | N/A | Comment processing transient for P0; persistence safeguards deferred to P1 |
| 29 | `chrome.runtime.onInstalled` uninstall handler | REMOVED | (not implemented) | — | N/A | Not implemented; Chrome clears storage.local on uninstall; explicit user clear button |

---

## Data-Class Touch Summary by Status

| Data class | APPROVED features | APPROVAL_PENDING features | REMOVED features |
|------------|-------------------|---------------------------|------------------|
| 1 — Official YouTube API data | #2, #3, #6, #10, #12 | #14, #15, #16, #17, #18 | #21, #22, #27 |
| 2 — Licensed market data | #19, #20 | — | — |
| 3 — Creator Analytics | #1 | — | — |
| 4 — User-supplied material | #4, #5, #6, #7, #8, #9, #12, #13 | #14, #15 | #25, #26 |
| 5 — AI-generated interpretation | #5, #6, #7, #8, #19 | #14, #15, #16, #17, #18 | #27 |

---

## Approval Gate Summary

Features marked APPROVAL_PENDING retain their existing code and algorithms but must be:
1. Feature-flagged off by default in production.
2. Not exposed for credit payment or commercial use until written YouTube approval is obtained.
3. Labelled as "pending approval" in any UI where visible.

Features marked REMOVED are eliminated from the target architecture per docs/EXTENSION_TARGET_ARCHITECTURE.md and docs/REMEDIATION_PLAN.md.
