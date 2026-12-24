# Research MCP — isolated staging setup checklist

Non-production only. **Production is untouched by every step here**: no
production DB, env vars, Inngest app, Redis, storage, OAuth client or
tokens are created, changed or reused. Do not create paid services
without owner approval — every item below has a free/sandbox tier or a
local alternative. Nothing here is deployed by this document; it is the
checklist for when the owner authorizes a staging environment.

Related: [RESEARCH_MCP.md](RESEARCH_MCP.md) ·
[RESEARCH_EVIDENCE_CAPTURE.md](RESEARCH_EVIDENCE_CAPTURE.md) ·
[RESEARCH_ACCEPTANCE_TEST.md](RESEARCH_ACCEPTANCE_TEST.md) ·
[RESEARCH_BROWSER.md](RESEARCH_BROWSER.md) (relay disabled/localhost-only)

Branch: `feat/research-mcp-foundation` (remote `7dbab28`, local `09a8a5b`
content). Migrations in scope: `0007_overconfident_darkhawk.sql`,
`0008_research_content_mode.sql`, `0009_rate_limit_buckets.sql`
(additive only; 0000–0009 validated on disposable Postgres).

## 1. Staging database

- [ ] Create a **separate** Postgres database/branch for staging (e.g. a
      Neon branch or local Postgres) — never point staging at production.
- [ ] Set staging `DATABASE_URL` to it (secret store only, never in repo).
- [ ] Apply migrations in order through `0009` (owner approval required
      before applying to the staging DB; none applied yet):
      `npm run db:migrate` (drizzle-kit, journal `drizzle/meta/_journal.json`).
- [ ] Verify: 9 research tables from 0007 (`research_runs`,
      `niche_candidates`, `evidence_sources`, `competitor_references`,
      `video_samples`, `analysis_results`, `video_plans`,
      `production_manifests`, `research_tokens`) plus 0008 columns
      (`research_runs.content_mode`, `clarification_needed`,
      `video_samples.format_class`, `duration_seconds`) plus 0009
      `rate_limit_buckets` table (Postgres rate limiter, §3).
- [ ] Verify `npx drizzle-kit check` passes and regenerating produces
      no changes.
- [ ] Rollback: additive-only, so rollback = drop the staging DB/branch
      and recreate; no down-migration exists or is needed. Never run
      rollback SQL against production.

## 2. Inngest (background jobs + retention cron)

- [ ] Create a **staging** Inngest app/environment (separate from any
      production app). Free tier is sufficient; owner approves creation.
- [ ] Set `INNGEST_EVENT_KEY` (sending) and `INNGEST_SIGNING_KEY`
      (delivery verification) in staging env only.
- [ ] Sync the app endpoint: Inngest dashboard → Apps → sync
      `https://<staging-host>/api/inngest`.
- [ ] Verify registered functions: `research-run-step`
      (event `research/run.step`), `research-retention-sweep`
      (cron `0 3 * * *`), alongside existing `trackBreakoutCandidate`.
- [ ] Verify behaviour: `research_start` enqueues and the run advances;
      pause stops chaining; resume re-enqueues; duplicate delivery is
      idempotent (step key); failure surfaces as `STEP_FAILED` /
      `DEAD_LETTER` blocker, never silent.
- [ ] Negative check: staging with `INNGEST_EVENT_KEY` removed in
      production mode records `ENQUEUE_FAILED` on the run and does not
      pretend to execute.

## 3. Rate limiter — Upstash pending, PostgreSQL staging option

Owner decision (24 Dec 2026): **do not create/modify Upstash yet** —
first confirm whether production already consumes the one free Upstash
database. Never share production Redis with staging; never add a
payment method (it can convert existing free resources to paid).

Two staging options, exactly one selected explicitly:

**Option A — PostgreSQL limiter on the isolated staging DB (ready).**
Fixed-window buckets in `rate_limit_buckets` (migration 0009), single
atomic upsert per check, DB clock for window boundaries, fail-closed
on DB error. Enable with BOTH:

- `RESEARCH_RATE_LIMITER=postgres`
- `RESEARCH_ENV=staging` (required because a staging deploy runs
  `NODE_ENV=production`; without this marker the flag is refused)

Production posture is unchanged and cannot be weakened by this flag:
real production (`NODE_ENV=production`, no `RESEARCH_ENV=staging`)
refuses `postgres` and fails closed `503` — production still requires
Upstash. Unrecognised selector values also fail closed. Fixed window
permits a boundary burst up to 2×120/min across a minute edge
(Upstash sliding window does not); acceptable for staging only.
Neon scale-to-zero adds no extra wake (the MCP request already needs
the DB). Expired buckets: `cleanupExpiredRateLimitBuckets()` piggybacks
the retention sweep.

- [ ] Set both env vars in staging only; verify 120 req/min/user then
      `429`; verify removing `RESEARCH_ENV` → `503` (refused), and
      DB unreachable → `503`, never fail-open.

**Option B — separate staging Upstash database** (only after prod-usage
confirmation + owner approval; free tier has 1 database total, so if
production consumes it this needs a separate free account — safest $0
alternative — or Option A).

- [ ] Set `UPSTASH_REDIS_REST_URL` + `UPSTASH_REDIS_REST_TOKEN`
      (staging DB only, never production keys).
- [ ] Verify: MCP allows 120 req/min/user, then `429` + `Retry-After: 60`.
- [ ] Fail-closed check (by design): production mode **without** Upstash
      env and without the staging Postgres opt-in → MCP route `503`;
      in-memory limiter is never consulted in production. Upstash
      unreachable → `503` as well. Dev/test fallback is in-memory.

## 4. Upload / object storage — DEFERRED (owner decision 24 Dec 2026)

Supabase and persistent object storage are deferred. The first
acceptance test uses **CSV + structured evidence imports only**;
screenshot-file upload testing is a later requirement (see
RESEARCH_ACCEPTANCE_TEST.md, "Later requirement"). No Vercel Hobby
Blob (commercial SaaS), no R2 (payment-card/billing risk).

- [ ] For the first acceptance run: no storage setup needed. Screenshot
      *observations* are entered as structured fields via
      `research_import_vidiq_evidence` (manually read scorecard values,
      page type, observed-at) without uploading the image file.
- [ ] Later, when storage is approved: inject an object-storage
      implementation at the abstraction in `src/lib/research/uploads.ts`
      (fileRef scheme `research-upload://<userId>/<runId>/<uuid>.<ext>`
      and ownership validation stay the same), keep uploads private,
      enforce user/tenant ownership, then run the deferred upload
      checks (PNG/JPEG/WebP ≤5 MiB magic-byte sniffed, other-tenant
      runId → `404`, foreign fileRef rejected). Local-disk default
      (`RESEARCH_UPLOAD_DIR`) is single-instance only, not durable.

## 5. YouTube OAuth reconnect + owner-channel verification

- [ ] Use a staging Google OAuth client (or the existing client with a
      staging redirect URI added by the owner in Google Cloud Console —
      owner action, credentials never enter chat/repo).
      Env: `AUTH_GOOGLE_ID`, `AUTH_GOOGLE_SECRET`, `AUTH_SECRET`,
      `TOKEN_ENCRYPTION_KEY`, `NEXT_PUBLIC_APP_URL` (staging origin).
- [ ] Scopes in code: `youtube.readonly` + `yt-analytics.readonly`
      (see `src/auth.ts`, `src/lib/research/adapters.ts`). No write scopes.
- [ ] Sign in to staging, connect/reconnect the owner's channel.
- [ ] Verify `research_sync_owner_channel`: fetches **own** channel only
      (`channels?mine=true`, Analytics `channel==MINE`, 28-day window),
      foreign rows dropped, wrong-channel credential refused with a
      reconnect error, token never returned/logged, evidence carries
      30-day expiry metadata. No competitor data via API, ever.
- [ ] `YOUTUBE_API_KEY*` are legacy app keys, not used by the research
      owner adapter; do not add competitor-fetch helpers around them.

## 6. Research service tokens

- [ ] Mint via `POST /api/research/tokens` (**session auth only**) while
      signed in to staging. Raw `gtr_…` token shown **once**; only its
      SHA-256 hash is stored. Default scope read-only; request
      `research:write` explicitly. Default expiry 90 days, max 365.
- [ ] Store the raw token in the owner's secret manager / Muse
      connector vault — never in repo, chat, logs or docs.
- [ ] List: `GET /api/research/tokens`. Revoke:
      `DELETE /api/research/tokens?id=<tokenId>` (own tokens only;
      unknown/other-tenant → `404`).
- [ ] Rotation: mint new → update client → revoke old. Verify revoked/
      expired token → `401` with no session fallthrough.
- [ ] One token per agent/purpose, least scope, shortest practical TTL.

## 7. MCP connection — Muse and internal agents

Endpoint: `POST https://<staging-host>/api/mcp/research`
(Streamable HTTP, stateless, JSON responses; GET/DELETE → `405`;
2 MiB body cap). Header: `Authorization: Bearer gtr_…`.

Example client config (generic MCP-over-HTTP shape; adapt to the
client's schema, token via its secret store, never inline in a repo):

```json
{
  "mcpServers": {
    "gaptuber-research": {
      "type": "http",
      "url": "https://<staging-host>/api/mcp/research",
      "headers": { "Authorization": "Bearer ${GAPTUBER_RESEARCH_TOKEN}" }
    }
  }
}
```

- [ ] `initialize` → server `gaptuber-research` v1.0.0; `tools/list`
      shows 17 `research_*` tools (`v1:`-prefixed descriptions).
- [ ] Read-only token: `research_get_status`/`research_get_report`
      work; mutating tool → `forbidden` error.
- [ ] Internal GapTuber agents: use the typed client
      `src/lib/research/client.ts` (in-process mode, same service
      functions; construct with `enqueueStep` so start/resume wake the
      worker) or HTTP mode with a token. Same code path either way.
- [ ] Token handling rules: never paste into chat/issues/docs, never
      give to subagents beyond the one task that needs it, revoke on
      suspicion, staging tokens never reused in production.

## Environment variable table (names + source only, no values)

| Variable | Comes from | Needed for |
|---|---|---|
| `DATABASE_URL` | staging DB provider | all persistence |
| `INNGEST_EVENT_KEY` | staging Inngest app | enqueue run steps |
| `INNGEST_SIGNING_KEY` | staging Inngest app | verify deliveries |
| `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN` | staging Upstash DB (Option B only) | shared rate limit (prod fail-closed without) |
| `RESEARCH_RATE_LIMITER` | `postgres` (staging opt-in) or unset/`upstash` | rate-limiter selection, §3 |
| `RESEARCH_ENV` | `staging` on staging deploy only | gates the Postgres limiter; never set in production |
| `RESEARCH_UPLOAD_DIR` | staging host path (optional) | local-disk uploads |
| `AUTH_GOOGLE_ID` / `AUTH_GOOGLE_SECRET` | Google Cloud OAuth client | sign-in + YouTube connect |
| `AUTH_SECRET` | generated per environment | NextAuth session |
| `TOKEN_ENCRYPTION_KEY` | generated per environment | OAuth token encryption at rest |
| `NEXT_PUBLIC_APP_URL` | staging origin | OAuth redirects/links |
| `NODE_ENV` | host (`production` on staging deploy) | fail-closed behaviours |

Paddle/legacy vars in `.env.example` are unrelated to research staging;
do not copy production payment credentials into staging.

## Final staging verification

- [ ] Migrations 0007–0009 applied + verified; production DB untouched
- [ ] Inngest functions + cron synced; start/pause/resume/retry proven
- [ ] Rate limit + fail-closed 503 proven
- [ ] Rate limiter option proven (Postgres staging opt-in or Upstash);
      production fail-closed posture re-verified
- [ ] Upload ownership + type/size caps — DEFERRED with storage (§4)
- [ ] Owner-channel sync returns own data only; wrong channel refused
- [ ] Token mint/use/revoke/rotate proven; raw token nowhere in repo/logs
- [ ] MCP initialize/list/call from Muse + internal client
- [ ] Acceptance test (RESEARCH_ACCEPTANCE_TEST.md) passes on staging
