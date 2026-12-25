# GapTuber Research MCP — final staging activation runbook

Status: **prepared, NOT executed** (25 Dec 2026). Nothing in this
runbook has been run. Every step is tagged:

- **[OWNER APPROVAL]** — do not proceed without Samir's explicit approval for that step
- **[OWNER ACTION]** — only Samir can do it (dashboard sign-in, secret entry, authorization)
- **[AGENT]** — Muse can execute once the gating approval above it is given

Related: [RESEARCH_STAGING.md](RESEARCH_STAGING.md) ·
[RESEARCH_STAGING_ENV_CHECKLIST.md](RESEARCH_STAGING_ENV_CHECKLIST.md) ·
[RESEARCH_ACCEPTANCE_TEST.md](RESEARCH_ACCEPTANCE_TEST.md) ·
[RESEARCH_EVIDENCE_CAPTURE.md](RESEARCH_EVIDENCE_CAPTURE.md)

Already in place (verified, no action): Neon staging project
`gaptuber-research-staging` (separate org, Free, Singapore, PG18,
empty, no migrations); Inngest org GapTuber + isolated `staging`
environment with its own event/signing keys; Google Cloud project
`gaptuber-research-staging` with Testing consent screen, scopes
`youtube.readonly` + `yt-analytics.readonly` only, staging OAuth
client whose ID/secret Samir saved securely (new secret created);
branch `feat/research-mcp-foundation` pushed, migrations 0000–0009
validated on disposable Postgres, 174/174 tests.

## Approval gates (all currently CLOSED)

| Gate | Covers | Steps |
|---|---|---|
| G1 | Staging URL decision (subdomain alias vs branch URL) | §1 |
| G2 | Create/change staging env vars in Vercel (Preview scope) | §3–4 |
| G3 | Apply migrations 0000–0009 to staging Neon DB | §5 |
| G4 | Deploy Preview build of the branch | §1, §6 |
| G5 | Sync Inngest staging app endpoint | §6 |
| G6 | YouTube channel authorization (owner personally) | §9 |
| G7 | Run acceptance test with real captured evidence | §10 |

Production is never a target: no production env vars, DB, Inngest
environment, OAuth client, Redis, merge, or deployment at any step.

## 1. Vercel staging deployment target and URL

- [OWNER APPROVAL G1+G4] Target: **Preview deployment** of branch
  `feat/research-mcp-foundation` in the existing gaptuber Vercel
  project. Never Production, never promote the preview.
- URL problem: per-deployment preview URLs
  (`gaptuber-<hash>-<team>.vercel.app`) change every deploy and break
  the fixed Google OAuth redirect URI. A **stable** URL is required.
  Options:
  - **Option A (recommended):** assign subdomain
    `staging.gaptuber.app` as a domain alias to the Preview branch
    (Vercel → Project → Settings → Domains → add domain, assign to
    Preview / branch `feat/research-mcp-foundation`; DNS CNAME at the
    registrar). Stable across deploys, matches the provisional OAuth
    redirect already registered.
  - **Option B:** use Vercel's stable branch preview URL
    (`gaptuber-git-feat-research-mcp-foundation-<team>.vercel.app`
    pattern — exact host shown in Vercel after first preview deploy).
    No DNS change, but URL is long, team-scoped, and changes if the
    branch/project is renamed; OAuth redirect must be updated to it.
- [OWNER APPROVAL G1] Samir picks A or B. Then:
  `NEXT_PUBLIC_APP_URL=https://staging.gaptuber.app` (A) or
  `https://<branch-preview-host>` (B), no trailing slash.
- Cron note: `vercel.json` defines `/api/cron/snapshots` (`0 5 * * *`).
  Vercel cron jobs run only against **Production** deployments, so the
  preview/staging deployment will not execute it — expected and desired
  (no staging snapshot collection). Research retention is an Inngest
  cron (`0 3 * * *`), unaffected. Verify in Vercel → Cron Jobs that
  only the production job is listed/active; do not add staging crons.
- [AGENT, after G2+G3] Trigger preview deploy by pushing to the branch
  (or Vercel redeploy of the branch); confirm deployment environment
  shows Preview and the alias resolves to it.

## 2. Google OAuth callback URI

- [OWNER ACTION] In Google Cloud Console → project
  `gaptuber-research-staging` → APIs & Services → Credentials →
  staging web client → Authorized redirect URIs, set exactly:
  - `https://staging.gaptuber.app/api/auth/callback/google` (Option A)
    or `https://<branch-preview-host>/api/auth/callback/google` (B)
  - `http://localhost:3000/api/auth/callback/google` (local dev only;
    remove if not used)
  Delete any other provisional URI. No JavaScript origins needed.
- [AGENT] Verify (read-only, owner screenshot or console view): consent
  screen still Testing, scopes exactly the two read-only scopes,
  Samir listed as test user, redirect URI matches
  `<NEXT_PUBLIC_APP_URL>/api/auth/callback/google` character-for-character.
- Stop condition: any scope beyond the two read-only scopes, or consent
  screen published — halt and report before authorization (§9).

## 3. Staging environment-variable mapping

[OWNER APPROVAL G2] Set in Vercel → Project → Settings →
Environment Variables, scope **Preview only** (never Production;
tick "Preview" and, if offered, limit to branch
`feat/research-mcp-foundation`). Names/sources per
RESEARCH_STAGING_ENV_CHECKLIST.md:

| Variable | Source | Who supplies |
|---|---|---|
| `NEXT_PUBLIC_APP_URL` | §1 decision | [OWNER ACTION] types URL |
| `AUTH_SECRET` | generated fresh | §4 |
| `DATABASE_URL` | Neon staging pooled (`-pooler`) connection string | [OWNER ACTION] copy from Neon console |
| `AUTH_GOOGLE_ID` | staging OAuth client ID (saved) | [OWNER ACTION] |
| `AUTH_GOOGLE_SECRET` | staging OAuth client secret (saved, new secret) | [OWNER ACTION] |
| `TOKEN_ENCRYPTION_KEY` | generated fresh, 64 hex | §4 |
| `RESEARCH_ENV` | literal `staging` | [OWNER ACTION] |
| `RESEARCH_RATE_LIMITER` | literal `postgres` | [OWNER ACTION] |
| `INNGEST_EVENT_KEY` | Inngest staging env → Manage → Keys | [OWNER ACTION] copy from Inngest |
| `INNGEST_SIGNING_KEY` | Inngest staging env → Manage → Signing key | [OWNER ACTION] copy from Inngest |
| `CRON_SECRET` | generated fresh | §4 |

Explicitly absent on staging: `UPSTASH_*` (Postgres limiter instead;
production Redis never shared), `YOUTUBE_API_KEY*`, `PADDLE_*`,
AI-provider keys, `FILMOT_API_KEY`, `EXA_API_KEY`,
`NEXT_PUBLIC_SENTRY_DSN` — checkout/webhooks fail closed unconfigured,
which is intended for research staging.

- [AGENT] After entry, verify names/scopes only (masked values):
  every required name present in Preview scope, none added to
  Production scope, Upstash pair absent, limiter pair present.

## 4. Who generates/retrieves what

Owner retrieves (dashboards only Samir can access) **[OWNER ACTION]**:
Neon staging `DATABASE_URL` (pooled for app; direct string separately
for §5 migrations), Google client ID/secret (already saved), Inngest
staging event + signing keys. Paste directly into Vercel/vault —
never into chat, repo, docs, or logs.

Agent-generatable **[AGENT, after G2]**: `AUTH_SECRET` (≥32 random
chars), `TOKEN_ENCRYPTION_KEY` (exactly 64 hex chars =
`openssl rand -hex 32`), `CRON_SECRET` (≥32 random chars).
Generation method: CSPRNG (`openssl rand` / Node `crypto.randomBytes`)
on the VM, value written only into the owner's secret store via the
secure vault entry flow — never printed in chat, logs, shell history
files, or this repo; Samir pastes from vault into Vercel Preview vars.
If vault delivery is unavailable, Samir generates locally instead
(`openssl rand -hex 32`) — same rule: value never transits chat.
`TOKEN_ENCRYPTION_KEY` is permanent for staging: changing it later
makes stored YouTube tokens unreadable (reconnect required).

## 5. Migrations 0000–0009 on the empty staging database

[OWNER APPROVAL G3] Pre-checks **[AGENT + OWNER ACTION]**:
1. Confirm target is staging: Neon console project
   `gaptuber-research-staging` (`raspy-dawn-26615137`), region
   ap-southeast-1; connection host contains that project endpoint and
   is NOT the production/AuraIQ host. If host identity is ambiguous,
   stop.
2. Confirm empty: `select count(*) from information_schema.tables
   where table_schema='public';` → 0 (or only Neon defaults).
3. Use the **direct** (non-pooler) connection string for migrations,
   supplied via vault/env file outside the repo, deleted after use.

Apply **[AGENT, after G3]**: from repo at branch HEAD,
`DATABASE_URL=<staging-direct> npm run db:migrate`
(drizzle-kit applies journal order 0000→0009 in one run:
0000 base, 0001 outcome learning, 0002, 0003 payment_events,
0004–0006 Paddle, 0007 research tables, 0008 content_mode,
0009 rate_limit_buckets). No other SQL, no seed data.

Validation **[AGENT]**:
- `select count(*) from information_schema.tables where
  table_schema='public';` → 29 tables (28 through 0008 +
  `rate_limit_buckets`).
- Research tables present: `research_runs`, `niche_candidates`,
  `evidence_sources`, `competitor_references`, `video_samples`,
  `analysis_results`, `video_plans`, `production_manifests`,
  `research_tokens`, `rate_limit_buckets`.
- Columns: `research_runs.content_mode`, `clarification_needed`;
  `video_samples.format_class`, `duration_seconds`.
- Drizzle journal table shows 10 applied migrations (0000–0009);
  `npm run db:check` passes; re-running migrate is a no-op.
- Row counts in research tables = 0.

Rollback: staging DB is empty/disposable — rollback is delete and
recreate the staging database (or Neon branch restore to pre-migration
point) and re-run; no down-migrations exist, none needed, zero
production impact. Stop conditions: any prompt for payment, any
statement touching non-staging host, migration error mid-sequence
(report verbatim, do not hand-edit journal, recreate DB and retry).

## 6. Inngest staging sync and event verification

[OWNER APPROVAL G5, after G4 deploy] **[OWNER ACTION or AGENT with
owner signed in]**: Inngest dashboard → org GapTuber → environment
**staging** → Apps → Sync new app →
`https://<staging-host>/api/inngest`. Never sync in Production
environment; production app/functions unchanged.
Verify **[AGENT]**: staging env lists functions `research-run-step`
(event `research/run.step`), `research-retention-sweep`
(cron `0 3 * * *`), `trackBreakoutCandidate`; production env still
0 apps/functions/runs. Send no manual test event to production.
Isolation check: staging event history shows only staging events;
a research run started in §8 appears only in staging runs.

## 7. PostgreSQL rate limiter + fail-closed verification

[AGENT, after G2+G3+G4] Against `POST https://<staging-host>/api/mcp/research`
with a valid staging token (§8):
1. 120 requests/min/user succeed; request 121 → `429` +
   `Retry-After: 60`; `rate_limit_buckets` row count increments
   atomically; next minute window resets.
2. Fail-closed matrix (scratch preview/env change only, each
   [OWNER APPROVAL] if it requires env edit + redeploy):
   `RESEARCH_RATE_LIMITER=postgres` without `RESEARCH_ENV=staging`
   → `503` refused; staging DB unreachable → `503`, never allow;
   unrecognised limiter value → `503`.
3. Production posture unchanged: code path for real production still
   requires Upstash or `503`; postgres flag refused without staging
   marker (covered by unit tests; no production request needed).

## 8. Smoke tests (auth, isolation, token, jobs)

[AGENT + OWNER ACTION for sign-ins, after G4+G5]
1. Auth: Samir signs in on staging via Google (staging client);
   session persists; sign-out works. Second staging user (test
   account) signs in separately.
2. Tenant isolation: user A creates a research run; user B's token/
   session gets `not_found` for A's run/report/imports (no existence
   leak), cannot mutate or delete them.
3. Research token: mint via `POST /api/research/tokens` (session
   only, `research:write`, short TTL for test); raw `gtr_…` shown
   once → vault only. MCP `initialize` + `tools/list` = 17
   `research_*` tools; read-only token mutation → `forbidden`;
   revoke → `401`, no session fallthrough.
4. Background job: `research_start` → run advances via Inngest
   worker without manual poking (`research_get_status` phase/
   progress); pause stops chaining; resume re-enqueues; cancel on
   throwaway run terminal; duplicate event delivery idempotent.
   Enqueue-failure visibility: covered by acceptance failure modes,
   not by breaking staging config.

## 9. YouTube OAuth authorization (owner personally)

[OWNER APPROVAL G6 + OWNER ACTION] Only after §2 callback verified
and §8 sign-in works:
1. Samir signs in to staging, connects own channel; consent screen
   must show app "GapTuber Research Staging" and only
   `youtube.readonly` + `yt-analytics.readonly` — if any broader
   scope appears, abort.
2. Accept Testing-mode limits: Samir must be a listed test user;
   refresh token expires after **7 days** (reconnect weekly during
   the acceptance window; accepted for this temporary test only).
3. Verify **[AGENT]**: `research_sync_owner_channel` returns own
   channel/uploads/28-day analytics only, foreign rows dropped,
   wrong-channel credential refused, token never in output/logs,
   evidence expiry metadata = 30 days. No competitor API data.

## 10. Acceptance test — five competitor channels

[OWNER APPROVAL G7] Exact procedure per RESEARCH_ACCEPTANCE_TEST.md;
summary: brief `/research both AI tools that help small YouTube
creators edit faster, English, global audience`; 5 competitor
channels (mixed sizes) × free vidIQ CSV ≤10 latest videos each
(≤50 rows) + structured screenshot observations (no file upload —
storage deferred), captured by Samir per RESEARCH_EVIDENCE_CAPTURE.md
(no paid vidIQ features/credits, no automated browsing).
Steps: start+format (incl. clarification variant) → worker
execution pause/resume/cancel → niche tree → import evidence
(provenance, dedupe, truncation warnings) → classify/sample
(target-vs-actual by format, 61–180s = `unknown`) → owner sync
(§9) → separate-cohort analysis → evidence-weighted 10-video plan
→ report + production proposal → isolation/recovery. Deliberate
failure modes: ambiguous format, >10-row/malformed CSV, revoked
token `401`, limiter `429`/`503` matrix (§7).
Pass = all 10 steps expected outputs, counts match imported
evidence, no credits spent, no cross-tenant access. Fail = record
step/output/blocker verbatim, fix before scaling to 20–30 channels.
Cleanup: delete test runs/evidence or drop staging DB, revoke test
token, keep report export only if Samir wants it.

## Execution order once approved

G1 URL decision → §2 callback → G2 env vars (§3–4) → G3 migrations
(§5) → G4 preview deploy (§1) → G5 Inngest sync (§6) → §7 limiter →
§8 smoke → G6 YouTube auth (§9) → G7 acceptance (§10).
Each gate needs its own explicit approval; approving one does not
approve the next. Merge, production deployment, production env/DB/
Inngest/OAuth changes, paid services, and publishing remain out of
scope entirely.
