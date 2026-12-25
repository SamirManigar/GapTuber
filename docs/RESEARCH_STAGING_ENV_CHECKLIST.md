# GapTuber Research MCP — staging-only environment-variable checklist

Status: prepared 25 Dec 2026. **Do not set any of these until staging
deployment is separately approved.** Values are entered by the owner
directly into the staging host's secret store (e.g. Vercel Preview/
staging environment variables) or a secret manager. Never paste secret
values into chat, GitHub, docs, or logs. This file lists names and
sources only.

Scope: staging deployment of `feat/research-mcp-foundation` only.
Production environment variables are not changed by this checklist.

## Required for staging research acceptance test

| Variable | Value source | Notes |
|---|---|---|
| `NEXT_PUBLIC_APP_URL` | Real staging URL once chosen | Must match OAuth redirect URI host |
| `AUTH_SECRET` | Generate fresh for staging (32+ random chars) | Never reuse production secret |
| `DATABASE_URL` | Neon project `gaptuber-research-staging` (pooled `-pooler` string) | Staging only; never production string. Migrations use direct string separately, owner-run |
| `AUTH_GOOGLE_ID` | Staging OAuth client ID (project `gaptuber-research-staging`) | Saved by owner 25 Dec 2026 |
| `AUTH_GOOGLE_SECRET` | Staging OAuth client secret (new secret created by owner) | Secret store only |
| `TOKEN_ENCRYPTION_KEY` | Generate fresh for staging (64 hex chars) | Encrypts stored YouTube tokens; changing later makes them unreadable |
| `RESEARCH_ENV` | Literal: `staging` | Enables staging-only limiter posture. **Never set in production** |
| `RESEARCH_RATE_LIMITER` | Literal: `postgres` | Uses isolated staging DB buckets (migration 0009). Refused in real production |
| `INNGEST_EVENT_KEY` | Inngest org GapTuber → staging environment → Manage → Keys → Event keys | Staging keys only, never production keys |
| `INNGEST_SIGNING_KEY` | Inngest staging environment → Manage → Signing key | Staging only |
| `CRON_SECRET` | Generate fresh for staging (32+ random chars) | Scheduled collector auth |

## Explicitly NOT set on staging (first acceptance test)

| Variable | Why omitted |
|---|---|
| `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN` | Postgres limiter used instead; production Redis never shared. Production behaviour unchanged: prod still requires Upstash or Research MCP 503s |
| `YOUTUBE_API_KEY*` | Research owner adapter uses OAuth only; API keys must not become a competitor-fetch path |
| `PADDLE_*` | Payments out of scope for research staging; checkout/webhook fail closed unconfigured |
| `GROQ_API_KEY*` / `GEMINI_API_KEY` / `OPENROUTER_API_KEY` | Only if generation routes are exercised; add staging-specific keys later if needed, never production keys by default |
| `FILMOT_API_KEY` / `EXA_API_KEY` | Optional grounding; omit for first acceptance test |
| `NEXT_PUBLIC_SENTRY_DSN` | Optional; staging project only if created |

## Where each value belongs

- Staging host environment variables (Preview/staging scope only,
  never Production scope): all required variables above.
- Owner secret manager/vault (backup copies): OAuth client secret,
  Neon connection string, Inngest staging keys, generated secrets.
- Nowhere else: not in repo, `.env` committed files, chat, docs, logs,
  screenshots, or agent context.

## Pre-deploy verification (after separate approval)

1. Confirm every required name exists in staging scope (names only,
   values masked) and none was added to Production scope.
2. Confirm `RESEARCH_ENV=staging` + `RESEARCH_RATE_LIMITER=postgres`
   pair present; confirm Upstash vars absent on staging.
3. Confirm OAuth redirect URI in Google console equals
   `<NEXT_PUBLIC_APP_URL>/api/auth/callback/google`.
4. Apply migrations 0000–0009 to staging DB (owner-approved step),
   verify research + rate_limit_buckets tables.
5. Sync Inngest staging app endpoint only; verify functions/cron in
   staging environment, production environment unchanged.
6. Owner performs YouTube channel authorization personally
   (Testing mode: 7-day refresh-token limit accepted for this test).
7. Mint staging research service token via signed-in staging session;
   store raw token in vault only.
