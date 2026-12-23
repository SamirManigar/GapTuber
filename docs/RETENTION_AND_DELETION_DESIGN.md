# GapTuber Retention and Deletion Design

**Status:** Plan only. No database or code modified.
**Scope:** `app/` (Neon Postgres + Drizzle) and `extension/` (chrome.storage.session, chrome.storage.local).
**Purpose:** Define retention periods and deletion behavior for each data class, and specify how OAuth revocation and user deletion are handled.
**Constraint:** Additive schema changes only; no existing columns, tables, or migrations removed or altered. No blanket retention period applied to all data classes.

---

## 1. Data Classes and Retention Requirements

Retention periods below are **initial proposals subject to legal review**. The 36-month allowance applies **only** where the additional derived-metrics policy has been formally accepted and the specific data class qualifies under that policy.

| Data class | Examples | Source | Retention period | Deletion trigger |
|------------|----------|--------|------------------|------------------|
| **C1 — Authorized statistical API data** | Public video views, likes, comments, search results, channel stats for the user's own linked channel, fetched via API v3 with OAuth | `app/src/lib/youtube-server.ts`, `app/src/db/queries.ts:120-151` | Until user deletes channel or account; no fixed expiry unless user sets one | Channel deletion, user request, account deletion |
| **C2 — Non-authorized public statistics** | Third-party competitor channel/video stats aggregated for Watchtower/outlier detection (no OAuth authorization for those channels) | `app/src/db/schema.ts:260-294`, `scoring.ts:818-838` | Shorter retention (e.g., 30–90 days, subject to legal review); not indefinite | Competitor removal request, user request, TTL job |
| **C3 — YouTube metadata** | Video titles, descriptions, tags, upload dates, thumbnails from API v3 | `youtube-server.ts`, `scoring.ts` | Tied to parent scan retention | Scan deletion or user request |
| **C4 — YouTube comments** | Comment text, author, like count from `commentThreads.list` (API) | `youtube-server.ts:getTopComments`, `scoring.ts:294` | Short retention (e.g., 30 days) or immediate deletion after processing | User request, TTL job, video deletion |
| **C5 — Approved derived metrics** | Velocity, saturation, frustration, engagement, trend, competition, composite scores | `app/src/lib/engine/scoring.ts`, `scans.analytics` | Tied to parent scan; 36 months only where derived-metrics policy accepted and data class qualifies | Scan deletion, user request, or policy withdrawal |
| **C6 — Outcome-learning multipliers** | day-1/7/30 multipliers, baseline performance, performance snapshots | `app/src/lib/engine/outcome-learning.ts`, `schema.ts:338-342`, `schema.ts:378-392` | Tied to linked video; deleted when video untracked or user requests | Video untracked, user request, channel deletion |
| **C7 — User-provided content** | Keywords, channel URLs, SEO title/description/tags, chat messages, vault ideas | `ideaVault`, `botChats`, `botMessages`, scans keyword | Until user deletes | User delete endpoint, account deletion |
| **C8 — AI-generated interpretation** | Groq gap titles/hooks/reasoning, channel niche/summary, SEO improvements | `scans.result`, `scans.analytics`, `ideaVault.recommendationSignals` | Tied to parent scan | Scan deletion or user request |
| **C9 — Encrypted OAuth tokens** | YouTube access/refresh tokens (AES-256-GCM) | `channels.youtubeAccessToken`, `youtubeRefreshToken` | Until OAuth revocation or user disconnects | Revocation endpoint, sign-out disconnect, account deletion |
| **C10 — Extension credential** | Short-lived extension credential (signed JWT/opaque token) | `chrome.storage.session` | Until session end, expiry, or explicit revocation | Session end, token expiry, "Revoke extension access", NextAuth sign-out |
| **C11 — Extension local storage** | `analysisHistory`, `trackedKeywords`, `channelData` in `chrome.storage.local` | `extension/src/sidebar/sidebar.ts` | Until explicit user clear or Chrome removes on uninstall | User "Clear Local Data", extension uninstall |

---

## 2. Comment Processing — P0 Transient Rule

For P0, newly fetched comments (via `commentThreads.list`) are **processed transiently only**:
- Comments are sent to the scoring engine and returned in the API response.
- Comments are **not** persisted to any database table without a retention/provenance/deletion policy.
- No `scans.rawData` comment storage, no comment-specific retention job, no comment provenance tagging in P0.
- Comment persistence safeguards (retention, provenance, deletion) are deferred to P1.

This means `POST /api/gap-scanner` for P0 accepts `{ keyword, videoId }` with explicit consent, calls `commentThreads.list`, runs scoring, returns results, and discards comments after the response.

---

## 3. Schema Additions (Additive Only)

No existing columns or tables are modified. New columns and tables are additive.

### 3.1 `users` table — add columns

```sql
-- Additive; existing columns untouched
ALTER TABLE users ADD COLUMN IF NOT EXISTS data_retention_until TIMESTAMP WITH TIME ZONE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS oauth_revoked_at TIMESTAMP WITH TIME ZONE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS deletion_requested_at TIMESTAMP WITH TIME ZONE;
```

### 3.2 `scans` table — add provenance column

```sql
-- Additive; extends existing ScanAnalytics.provenance pattern to row level
ALTER TABLE scans ADD COLUMN IF NOT EXISTS provenance JSONB;
```

### 3.3 `ideaVault` table — add data class tags

```sql
-- Additive
ALTER TABLE idea_vault ADD COLUMN IF NOT EXISTS data_class_tags JSONB;
```

### 3.4 New table: `data_deletion_requests` (audit trail)

```sql
CREATE TABLE IF NOT EXISTS data_deletion_requests (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    data_classes TEXT[] NOT NULL, -- e.g. ARRAY['C1','C4','C7']
    requested_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    completed_at TIMESTAMP WITH TIME ZONE,
    status TEXT NOT NULL DEFAULT 'pending', -- pending, completed, failed
    reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_deletion_requests_user ON data_deletion_requests(user_id);
```

---

## 4. Deletion Behavior by Trigger

### 4.1 User-initiated data deletion (right to erasure)

Endpoint: `POST /api/user/data-delete` (new)

1. Validate user session.
2. Create `data_deletion_requests` row with `status = 'pending'`.
3. Delete or anonymize C7 user data (ideas, chats, keyword history) — hard delete or pseudonymize.
4. Delete C1/C2/C3/C4/C5/C8 data tied to the user's scans and channels immediately on request (do not wait for TTL).
5. Set `users.deletion_requested_at` and `data_retention_until`.
6. Mark `data_deletion_requests.status = 'completed'`.

### 4.2 OAuth revocation (user removes GapTuber from Google account)

Endpoint: `POST /api/auth/revoke` (new)

1. Validate user session.
2. Call `https://oauth2.googleapis.com/revoke` with the stored refresh token.
3. On success:
   - Set `channels.youtubeAccessToken = NULL`, `youtubeRefreshToken = NULL`, `youtubeTokenExpiresAt = NULL` for all user channels.
   - Set `users.oauth_revoked_at = NOW()`.
   - C9 tokens are unusable after revocation; nulling them is sufficient deletion.
4. On failure, log and retry; do not delete tokens (revocation may be transient).

### 4.3 Extension credential revocation (separate from Google OAuth revocation)

Endpoint: `POST /api/auth/extension-pair/revoke` (new)

1. Validate user session.
2. Invalidate all extension credentials for the user (add to revocation list or mark expired server-side).
3. Extension clears credential from `chrome.storage.session` on next API call failure or via "Revoke extension access" UI.
4. **Does NOT** clear YouTube OAuth tokens or revoke the Google grant. Google disconnection is a separate, explicitly confirmed account-level action.

### 4.4 Channel deletion (user removes a channel from GapTuber)

Existing `deleteChannel(id, userId)` in `app/src/db/queries.ts:46-50` cascades to scans, ideaVault, etc. via `onDelete: "cascade"`.

Additional:
- Delete C1/C2/C3/C4/C5/C6/C8 data tied to that channel immediately.
- Delete C6 outcome snapshots for linked videos.

### 4.5 Account deletion

Cascade deletes all user-owned data (C7). C1/C2/C3/C4/C5/C6/C8 tied to user's channels/scans deleted via cascade. C9 tokens deleted after revocation attempt. C10 extension credential invalidated server-side.

### 4.6 Extension local data — explicit user control

**No `chrome.runtime.onInstalled` uninstall handler is implemented.** Chrome automatically clears `chrome.storage.local` when the extension is uninstalled. `chrome.storage.session` is cleared on browser restart, extension reload, update, or disable.

**Explicit user-controlled clearing:**
- Settings page in side panel includes a "Clear Local Data" button.
- On click: clears `chrome.storage.local` keys: `analysisHistory`, `trackedKeywords`, `channelData`, `trendAlertHistory`, `trendNotificationTargets`.
- "Revoke extension access" clears `chrome.storage.session` credential.
- No automatic TTL purge on read; user controls retention of local data.
- Re-pairing after session-clearing events is acceptable (no secure renewal mechanism, to avoid cookie fallback).

---

## 5. Retention Enforcement (TTL Jobs)

No TTL job exists today. Proposed (additive, not part of P0/P1; P2 retention hardening):

| Job | Schedule | Action | File |
|-----|----------|--------|------|
| C2 non-authorized public statistics cleanup | Periodic (e.g., weekly) | Delete competitor stats older than retention window (30–90 days) | New server cron route or existing `/api/cron/snapshots` |
| C4 comment cleanup | Periodic | Delete comment-derived data in `scans.rawData` older than retention window | Same cron |
| C6 untracked video cleanup | Periodic | Delete `videoMetricSnapshots` for `trackedVideos` with `status != 'active'` | Same cron |
| C5 derived metrics — policy-gated | Only if derived-metrics policy accepted | Apply 36-month retention for qualifying data classes | Same cron |

These jobs are **not** part of P0/P1. The current code has no TTL, which is itself a finding in docs/COMPLIANCE_AUDIT.md.

---

## 6. Current State vs. Target State

| Aspect | Current state (no change yet) | Target state (after P1/P2) |
|--------|------------------------------|---------------------------|
| DB retention TTL | None — all tables indefinite | Per-data-class rules; C1/C7 until user deletion; C2/C4 shorter; C5 36-month only where policy accepted |
| User deletion endpoint | None | `POST /api/user/data-delete` |
| OAuth revocation | None — tokens persist after Google revocation | `POST /api/auth/revoke` + token nulling |
| Extension credential revocation | None | `POST /api/auth/extension-pair/revoke` + credential invalidation (separate from Google OAuth) |
| Extension local data clearing | None explicit | "Clear Local Data" button; Chrome clears `storage.local` on uninstall; credential in `storage.session` cleared on session end |
| `onInstalled` uninstall handler | None (not implemented) | None (not implemented; Chrome-managed removal) |
| Deletion audit trail | None | `data_deletion_requests` table |
| Provenance tagging | Partial (`ScanAnalytics.provenance` exists but not consistently applied) | Full `provenance` JSONB on `scans` + `data_class_tags` on `ideaVault` |
| 36-month retention | Not applied | Only where derived-metrics policy accepted and data class qualifies |
| Comment persistence | Existing comment storage | P0: transient only; P1: retention/provenance/deletion safeguards |

---

## 7. What Is Preserved

- All existing tables, columns, migrations in `app/src/db/schema.ts` and `app/migrations/` — untouched.
- All existing data in production databases — untouched.
- No `DROP TABLE`, `ALTER TABLE ... DROP COLUMN`, or data deletion scripts are part of this plan.
- Retention enforcement is additive (new columns, new tables, new endpoints, optional TTL jobs).

---

## 8. Acceptance Criteria for Retention Design (P1)

1. `users` table has `data_retention_until`, `oauth_revoked_at`, `deletion_requested_at` columns (additive).
2. `scans` table has `provenance` JSONB column (additive).
3. `ideaVault` table has `data_class_tags` JSONB column (additive).
4. `data_deletion_requests` table exists with audit fields.
5. `POST /api/auth/revoke` endpoint exists and clears stored OAuth tokens on successful Google revocation.
6. `POST /api/auth/extension-pair/revoke` endpoint exists and revokes only extension credentials (NOT YouTube OAuth tokens).
7. `POST /api/user/data-delete` endpoint exists and marks user data for deletion.
8. Extension sidebar has explicit "Clear Local Data" button that clears `chrome.storage.local` entries.
9. Extension credential stored in `chrome.storage.session`, not `chrome.storage.local`.
10. No `chrome.runtime.onInstalled` uninstall handler is implemented.
11. No blanket 90-day retention applied to all data classes; retention is per-data-class per the table in Section 1.
12. 36-month retention is not applied unless the derived-metrics policy has been formally accepted and the data class qualifies.
13. Comment processing is transient for P0 (no comment persistence without retention/provenance/deletion policy).
14. No existing data is deleted by any migration or schema change in this plan.
