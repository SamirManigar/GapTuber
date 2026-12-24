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
`0008_research_content_mode.sql` (additive only; 0000–0008 validated on
disposable Postgres, 161/161 tests).

## 1. Staging database

- [ ] Create a **separate** Postgres database/branch for staging (e.g. a
      Neon branch or local Postgres) — never point staging at production.
- [ ] Set staging `DATABASE_URL` to it (secret store only, never in repo).
- [ ] Apply migrations in order through `0008`:
      `npm run db:migrate` (drizzle-kit, journal `drizzle/meta/_journal.json`).
- [ ] Verify: 9 research tables from 0007 (`research_runs`,
      `niche_candidates`, `evidence_sources`, `competitor_references`,
      `video_samples`, `analysis_results`, `video_plans`,
      `production_manifests`, `research_tokens`) plus 0008 columns
      (`research_runs.content_mode`, `clarification_needed`,
      `video_samples.format_class`, `duration_seconds`).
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

## 3. Upstash Redis (shared rate limiter)

- [ ] Create a **staging** Upstash Redis database (free tier; owner
      approves creation) or reuse a non-production one.
- [ ] Set `UPSTASH_REDIS_REST_URL` + `UPSTASH_REDIS_REST_TOKEN`.
- [ ] Verify: MCP allows 120 req/min/user, then `429` + `Retry-After: 60`.
- [ ] Fail-closed check (by design): production mode **without** Upstash
      env → MCP route `503`; in-memory limiter is never consulted in
      production. Upstash unreachable → `503` as well. Dev/test fallback
      is in-memory and documented as such.

## 4. Upload / object storage

- [ ] Default: local disk under `RESEARCH_UPLOAD_DIR` or
      `<cwd>/.data/research-uploads`. Fine for single-instance staging;
      **not** durable across serverless instances/redeploys.
- [ ] For durable staging, inject an object-storage implementation at
      the storage abstraction in `src/lib/research/uploads.ts`
      (fileRef scheme `research-upload://<userId>/<runId>/<uuid>.<ext>`
      stays the same; ownership validation is above the storage layer).
      Provider choice + any paid tier needs owner approval first.
- [ ] Verify: `POST /api/research/uploads` accepts PNG/JPEG/WebP ≤5 MiB
      (magic-byte sniffed), rejects other types/oversize, other-tenant
      runId → `404`, and `research_import_vidiq_evidence` rejects
      fileRefs belonging to another user/run.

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
| `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN` | staging Upstash DB | shared rate limit (prod fail-closed without) |
| `RESEARCH_UPLOAD_DIR` | staging host path (optional) | local-disk uploads |
| `AUTH_GOOGLE_ID` / `AUTH_GOOGLE_SECRET` | Google Cloud OAuth client | sign-in + YouTube connect |
| `AUTH_SECRET` | generated per environment | NextAuth session |
| `TOKEN_ENCRYPTION_KEY` | generated per environment | OAuth token encryption at rest |
| `NEXT_PUBLIC_APP_URL` | staging origin | OAuth redirects/links |
| `NODE_ENV` | host (`production` on staging deploy) | fail-closed behaviours |

Paddle/legacy vars in `.env.example` are unrelated to research staging;
do not copy production payment credentials into staging.

## Final staging verification

- [ ] Migrations 0007–0008 applied + verified; production DB untouched
- [ ] Inngest functions + cron synced; start/pause/resume/retry proven
- [ ] Rate limit + fail-closed 503 proven
- [ ] Upload ownership + type/size caps proven
- [ ] Owner-channel sync returns own data only; wrong channel refused
- [ ] Token mint/use/revoke/rotate proven; raw token nowhere in repo/logs
- [ ] MCP initialize/list/call from Muse + internal client
- [ ] Acceptance test (RESEARCH_ACCEPTANCE_TEST.md) passes on staging
