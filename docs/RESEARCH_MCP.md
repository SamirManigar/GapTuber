# GapTuber Research MCP

Compliant niche / competitor-evidence / 10-video planning workflow exposed as
a remote MCP server, plus a typed internal client so GapTuber agents and
external agents (Muse) run the exact same service code.

**Compliance boundary (non-negotiable):** no automated browsing, scraping,
playback or DOM/network extraction of YouTube; no vidIQ MCP/API/AI-Coach or
credit-consuming vidIQ calls; YouTube Data/Analytics APIs only for the
authenticated owner's own channel; vidIQ evidence enters only as
user-initiated manual screenshot/CSV imports and stays private to the
importing user; no cross-owner aggregation of YouTube API data; nothing is
labelled "watched" unless authorized content was actually supplied/reviewed.

## Endpoint

| | |
|---|---|
| URL | `POST /api/mcp/research` |
| Transport | MCP Streamable HTTP, **stateless**, JSON responses (no SSE stream, no MCP session) |
| SDK | `@modelcontextprotocol/sdk@1.32.3` (latest at build time, pinned exact) — `WebStandardStreamableHTTPServerTransport` with `sessionIdGenerator: undefined`, `enableJsonResponse: true`, fresh server+transport per request |
| Protocol | SDK-negotiated (2025-03-26 / 2025-06-18 / newer); `initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call` |
| GET / DELETE | `405` (no server-initiated stream; no session to terminate) |
| Body cap | 2 MiB (`413` above) |
| Rate limit | 120 requests/min per user (Upstash via `src/lib/rate-limit` when configured, in-memory fallback), `429` + `Retry-After: 60` |
| Server identity | `gaptuber-research` v1.0.0; tool descriptions are `v1:`-prefixed |

Stateless mode was chosen over a hand-rolled JSON-RPC implementation because
the SDK transport accepts a web-standard `Request` and returns a `Response`,
so it fits a Next.js route handler cleanly, handles protocol negotiation and
schema validation, and keeps zero in-memory session state (serverless-safe,
restart-safe). All durable state lives in Postgres via the research service.

## Auth & token lifecycle

Every request is authenticated **before** the MCP transport runs. Tenant
context (`userId`, scopes) comes only from the credential — never from tool
arguments.

1. **Bearer service token** (agents): `Authorization: Bearer gtr_…`
   - Minted via `POST /api/research/tokens` (session only, see below).
   - 32 random bytes, `gtr_` prefix; **only the SHA-256 hash is stored**
     (`research_tokens.token_hash`, unique index). Raw token is returned
     exactly once at mint and never logged.
   - Scopes: `research:read`, `research:write` (write implies read).
     Default mint scope is **read-only**; request write explicitly.
   - Expiry: default 90 days, max 365 days. Expired/revoked/unknown tokens
     all fail identically with `401` + `WWW-Authenticate: Bearer`.
   - `last_used_at` is updated on each successful verify (best-effort).
   - Revoke: `DELETE /api/research/tokens?id=<tokenId>` (own tokens only;
     unknown and other-tenant ids both return `404`).
2. **Session fallback** (internal use): a signed-in NextAuth session
   (`auth()` from `@/auth`) authenticates as that user with
   `research:read` + `research:write`. If a Bearer token is present it is
   authoritative — an invalid token does not fall through to the session.

Tool-level scopes are enforced in the MCP handler **and** again inside the
service. Read tools: `research_get_status`, `research_get_report`. All other
tools are mutating and require `research:write`. A read-only token calling a
mutating tool gets an `isError` result with code `forbidden`.

### Token management API (session auth only)

Bearer tokens can never mint/list/revoke tokens.

```http
POST /api/research/tokens
{ "label": "muse", "scopes": ["research:write"], "expiresInDays": 90 }
→ 201 { "token": "gtr_…(shown once)", "metadata": { id, name, scopes, expiresAt, … } }

GET /api/research/tokens
→ 200 { "tokens": [ metadata… ] }        # never hashes or raw tokens

DELETE /api/research/tokens?id=<tokenId>
→ 200 { "revoked": true } | 404
```

## Tools (v1)

All tools map 1:1 to `createResearchService` methods. Results return
`structuredContent` plus a JSON text fallback. Service `ResearchError`s map
to MCP `isError` results `{ error: { code, message } }` with codes
`forbidden | not_found | invalid_input | invalid_state | provider_disabled |
not_implemented`. `not_found` is identical for missing and other-tenant runs
(no existence leak). Unexpected errors return a generic `internal` code.

| Tool | Scope | Inputs (required in **bold**) | Returns |
|---|---|---|---|
| `research_start` | write | **goal**, **language**, regions[], **audience**, **format**, channelId? (own channel only) | `{ runId, run }` |
| `research_get_status` | read | **runId** | phase, status, progress, blockers, counts, nextRequiredEvidence |
| `research_niche_tree` | write | **runId**, seed? | broad→sub→hyper candidates (observation vs interpretation) |
| `research_import_vidiq_evidence` | write | **runId**, **kind** (`csv`\|`screenshot`), **pageType** (`search`\|`video`\|`channel`), csvText?, fileRef?, observedAt?, fields? | evidenceId, rowsImported, warnings, createdCompetitors/Samples |
| `research_add_competitor` | write | **runId**, **reference**, **sourceType** (`vidiq_manual_import`\|`external_web`\|`user_supplied`\|`licensed_provider`), notes? | `{ competitor, deduplicated }` |
| `research_sample_plan` | write | **runId** | stratified plan (target 20–30 channels / 100 deep-reviewed), actual counts, missingEvidence |
| `research_add_video_evidence` | write | **runId**, competitorId?, **reference**, transcript?, notes?, thumbnailRef? | evidenceId, sample, reviewLevel |
| `research_analyze_sample` | write | **runId** | analysis (patterns, evidenceStrength, limitations), version |
| `research_build_10_video_plan` | write | **runId** | 10 concepts + warnings, versioned |
| `research_get_report` | read | **runId** | full report: niche, evidence+provenance, sample plan, analysis, plan, limitations, next actions |
| `research_prepare_production` | write | **runId**, **style** | proposal-only manifest (installs/creates/publishes nothing); completes the run |
| `research_pause` / `research_resume` / `research_cancel` | write | **runId** | `{ runId, status }` (idempotent) |

Full JSON schemas are served by `tools/list`; the catalogue with
descriptions lives in `src/lib/research/mcp.ts` (`RESEARCH_MCP_TOOLS`).

Notes:

- `research_add_competitor` with `sourceType: "licensed_provider"` currently
  returns `provider_disabled` — no provider is enabled (see below).
  `youtube_owner` is rejected for competitors by design.
- vidIQ CSV import parses the user's manual export (free plan ≤10 rows,
  matrix checked 2026-12-23; limits are plan-dependent). Screenshot import
  takes a `fileRef` and/or manually read `fields`. Imported text is
  sanitized as untrusted input (instruction-like text is redacted) and is
  never executed as agent instructions.
- Sample/review honesty: samples carry `reviewLevel`
  (`metadata_only | screenshot_only | notes_only | transcript_supplied`);
  counts report what was actually recorded, never an assumed 100.

## Internal client

`src/lib/research/client.ts` — one typed surface, two transports:

```ts
import { createInProcessResearchClient, createHttpResearchClient }
  from "@/lib/research/client";

// Internal GapTuber agent (no HTTP):
const client = createInProcessResearchClient(service, { userId, scopes });

// External agent (MCP over HTTP with a service token):
const client = createHttpResearchClient({
  endpoint: "https://<host>/api/mcp/research",
  token: process.env.RESEARCH_TOKEN!, // gtr_… — keep in a secret store
});

const { runId } = await client.start({ goal, language, regions, audience, format });
```

HTTP mode performs `initialize` + `notifications/initialized` once, then
`tools/call` per method; accepts JSON or SSE responses; rethrows tool
errors as `ResearchError` with the service's code, so both modes handle
errors identically.

## Worker model

MCP calls start/check/pause/resume/cancel runs; they never run a 100-video
analysis inside one HTTP request. Durable job state is the persisted run row
(phase/status/progress/blockers/retry_count/report_version), so pause/resume
and worker restarts recover by re-reading the run.

- Runner: `createResearchRunner(service).processNextStep(ctx, runId)` in
  `src/lib/research/jobs.ts` — idempotent steps; steps needing user evidence
  report `blocked` with the missing-evidence list instead of fabricating.
- Inngest event contract: **`research/run.step`** (`RESEARCH_STEP_EVENT`),
  payload `{ userId, runId }`. Wiring is a thin function (documented in
  `jobs.ts`); it is intentionally not registered in `src/inngest/functions.ts`
  yet — that registration is a separate reviewed change.
- Retention sweep: `deleteExpiredEvidence(store)` deletes evidence past its
  `expiresAt`; run it from cron/Inngest on a schedule.

## Provenance & retention

Every evidence row records `sourceType`, `pageType`, `reference`,
`provenance` (method, importer, timestamps, warnings), `observedAt`,
`fetchedAt`, `expiresAt`, `confidence`, `isPrivate`, and sanitized fields.

| Source | How it enters | Retention |
|---|---|---|
| `youtube_owner` | Official OAuth/Data/Analytics API, owner's own channel only, within granted scopes | `expiresAt = fetchedAt + 30 days`; revalidate/refresh per API policy; deleted by the sweep |
| `vidiq_manual_import` | User-initiated screenshot/CSV upload only; provenance records `vidIqAiCreditsUsed: false`, `vidIqMcpOrApiCalled: false` | User-private, no policy expiry; never shared cross-tenant or redistributed |
| `external_web` | Recorded URL evidence with attribution (no crawler) | No policy expiry |
| `video_content` / `user_supplied` | Transcripts/notes/files the user owns or is authorized to supply | No policy expiry; raw competitor video/audio is never persisted |
| `licensed_provider` | **Disabled** — adapter interface only | n/a until a provider passes evaluation + owner approval |

Tenant isolation: every store query is scoped by `userId` in addition to
`runId`, the service re-verifies run ownership, and token/session context is
the only source of `userId`. No public share links are created.

## Owner setup

1. Apply the research migration (`drizzle/0007_*`, additive tables incl.
   `research_tokens`) to the target database — owner-reviewed step, not done
   by this branch.
2. Sign in to GapTuber, then mint a token (browser session cookie required):

   ```bash
   curl -X POST https://<host>/api/research/tokens \
     -H 'content-type: application/json' -b '<session cookie>' \
     -d '{"label":"muse","scopes":["research:write"],"expiresInDays":90}'
   ```

   Copy the `gtr_…` token immediately — it is shown once. Store it in the
   agent's secret vault, never in the repo or chat.
3. Connect an MCP client (example: Muse / generic Streamable HTTP):

   ```json
   {
     "mcpServers": {
       "gaptuber-research": {
         "type": "http",
         "url": "https://<host>/api/mcp/research",
         "headers": { "Authorization": "Bearer gtr_…" }
       }
     }
   }
   ```

4. Smoke test: `tools/list` should return the 14 `research_*` tools;
   `research_start` → `research_get_status` round-trips a run.
5. Rotate by minting a new token and revoking the old id; revoke immediately
   if a token leaks (hash-only storage limits blast radius to that token's
   scopes/expiry).

### Environment variables

No new env vars. The endpoint uses existing config only: `DATABASE_URL`,
`AUTH_SECRET` (+ Google OAuth vars for sessions), and optionally
`UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN` for distributed rate
limiting (in-memory fallback otherwise). `.env.example` is unchanged.

## Unsupported automation (by design)

- No YouTube page navigation/search/playback automation, DOM or network
  extraction, or reading the vidIQ overlay programmatically.
- No vidIQ MCP, API, AI Coach, AI summarization, or any credit-consuming
  vidIQ feature — ever, from this MCP.
- No downloading competitor videos/captions via unofficial means; no
  transcript/scene analysis without authorized source rights.
- No cross-owner competitor cohort metrics from YouTube API data; no
  inferring 30-day views from lifetime views.
- No arbitrary-URL navigation endpoint and no browser CDP command endpoint.
- No channel creation, video upload/publish, software installs, or paid
  account creation (`research_prepare_production` is proposal-only).
- No public share links; no cross-tenant sharing of imports or reports.

A user-operated remote capture workspace (manual vidIQ screenshots/CSV) is a
separate optional surface — see `docs/RESEARCH_BROWSER.md`. The MCP is
independent of it and consumes validated evidence records only.

## Licensed-provider evaluation (disabled)

`licensed_provider` is an interface with `enabled: false`; calls fail with
`provider_disabled`. Candidate categories from public knowledge —
**unverified, not recommendations, and none is integrated**: established
YouTube analytics vendors (e.g. vidIQ/vidIQ-API, TubeBuddy, Social Blade,
Playboard, Nexlev, 1of10) and generic licensed data providers. Public
availability of a product does **not** establish that its terms permit
collection, storage, analysis, or commercial display of competitor metrics
inside GapTuber.

Before enabling any provider, verify against
`LICENSED_PROVIDER_EVALUATION_CRITERIA` (`src/lib/research/adapters.ts`):

1. Written license/terms explicitly permitting collection, analysis,
   storage and commercial display of competitor channel/video metrics.
2. Documented data provenance (official API or licensed feed, not scraping
   of YouTube/Google applications).
3. Retention/deletion terms compatible with the 30-day YouTube API data
   rule where API data is involved.
4. Per-tenant isolation — provider data must not leak one user's imports to
   another tenant.
5. Quota, pricing and rate limits reviewed; no credit-consuming calls
   without explicit owner approval.
6. Owner approval recorded before enabling; adapter stays disabled by
   default.

## Code map

| File | Role |
|---|---|
| `src/lib/research/service.ts` / `types.ts` / `store-*.ts` | Service contract, tenant-scoped store (drizzle + memory) |
| `src/lib/research/auth.ts` | Scoped service tokens (mint/verify/revoke/list), memory + drizzle token stores, token-management handlers |
| `src/lib/research/mcp.ts` | `createResearchMcpHandler({service, verifyToken, getSessionUser, rateLimit?})`, tool catalogue |
| `src/lib/research/client.ts` | Typed client: in-process + HTTP/MCP modes |
| `src/app/api/mcp/research/route.ts` | Endpoint wiring (service + token auth + session + rate limit) |
| `src/app/api/research/tokens/route.ts` | Token management wiring (session only) |
| `src/lib/research/mcp.test.ts` | Protocol/auth/isolation/scope/client tests (memory store) |
