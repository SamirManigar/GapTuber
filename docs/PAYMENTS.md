# GapTuber Payments Runbook — Paddle only

Paddle Billing is the sole payment provider for all customers and regions.
Razorpay and Lemon Squeezy were removed from the active application on
`feat/paddle-only-billing` (historical columns/records retained, see
"Legacy customer transition"). This branch is **not deployed**; production
still runs the previous code until the owner approves merge + deploy.

## Architecture

- `POST /api/paddle/checkout` (auth, rate-limited): client sends a plan key
  only. Server returns the authoritative Paddle Price ID, client token,
  environment, customer email/id and `customData {user_id, plan}`.
- PricingModal opens Paddle.js overlay checkout (`@paddle/paddle-js`) for
  every region. Checkout completion grants nothing; the webhook confirms.
- `POST /api/paddle/webhook`: exact raw body, `Paddle-Signature`
  HMAC-SHA256 over `ts:rawBody`, 5-second timestamp tolerance (official SDK
  default), timing-safe compare, multiple `h1` values supported.
  - Idempotency: `payment_events` unique `(provider, event_key)` claimed in
    the same transaction as the entitlement mutation. Grants key on
    `txn:<transaction_id>` (exactly once per paid billing period);
    other events key on Paddle `event_id`.
  - Ordering: subscription state applies only when `occurred_at` is newer
    than `users.paddle_last_event_at` (guarded in the UPDATE itself).
  - `transaction.completed` grants credits/tier after validating the item
    Price ID against server config and the user/customer association.
  - `transaction.payment_failed` records only. `subscription.*` syncs
    tier/status (cancel keeps tier until period end, then expiry
    downgrades; past_due keeps tier during recovery; paused downgrades).
  - `adjustment.*` refunds/chargebacks revoke only the original
    transaction's credits, proportionally and cumulative-capped; full
    refund/chargeback downgrades tier.
- `POST /api/paddle/portal` (auth): mints a fresh customer portal session
  server-side from the stored `paddle_customer_id`. IDs never come from
  client input.
- Core logic: `src/lib/payments/{plans,paddle,entitlements,store}.ts`,
  dependency-injected and unit-tested with mocks (no network).

## Environment variables

| Variable | Sandbox | Live |
| --- | --- | --- |
| `PADDLE_ENV` | `sandbox` (default) | `live` (explicit only) |
| `NEXT_PUBLIC_PADDLE_CLIENT_TOKEN` | `test_...` | `live_...` |
| `PADDLE_API_KEY` | `pdl_sdbx_...` | `pdl_live_...` |
| `PADDLE_WEBHOOK_SECRET` | destination secret key | destination secret key |
| `PADDLE_PRICE_LITE` | `pri_...` (Sandbox) | `pri_...` (Live) |
| `PADDLE_PRICE_PRO` | `pri_...` (Sandbox) | `pri_...` (Live) |
| `PADDLE_PRICE_LIFETIME` | `pri_...` (Sandbox) | `pri_...` (Live) |

Fail-closed: missing values, wrong prefixes for the environment, or
non-`pri_` price IDs make checkout/webhook/portal return 500.
`scripts/check-production.mjs` enforces the same rules. Never mix Sandbox
and Live values; price IDs and tokens are environment-scoped.

## Proposed Paddle catalog (NOT created — owner approval required)

Sandbox catalog is currently empty. Create in Sandbox first, verify, then
mirror in Live at go-live. Tax category: SaaS (standard digital services —
confirm exact category in dashboard at creation).

| Product | Price | Cadence | Credits |
| --- | --- | --- | --- |
| Creator Lite | $5.00 USD | monthly recurring | 100/mo |
| Creator Pro | $15.00 USD | monthly recurring | 500/mo |
| Pro Credit Pack (Lifetime) | $99.00 USD | one-time | 5,000 |

Optional INR price overrides to preserve previous India pricing:
₹299/mo, ₹799/mo, ₹4,999 one-time. Paddle localized pricing can also
convert automatically; decide overrides vs automatic conversion before
creation. After creation, put the three `pri_...` IDs in env.

Creation plan (after approval): create 3 products + 3 prices via Sandbox
MCP/dashboard, create client-side token, create notification destination
for `https://www.gaptuber.app/api/paddle/webhook` subscribed to
`transaction.completed`, `transaction.payment_failed`,
`subscription.created/activated/updated/canceled/paused/resumed/past_due/
trialing`, `adjustment.created/updated`; copy destination secret to
`PADDLE_WEBHOOK_SECRET`. Test with Sandbox checkout + webhook simulator
before any Live step.

## Database

Migration `drizzle/0004_mature_exodus.sql` (additive only, no drops):
`users.paddle_customer_id`, `paddle_subscription_id`,
`paddle_subscription_status`, `paddle_current_period_ends_at`,
`paddle_last_event_at`; `payment_events.paddle_transaction_id`,
`occurred_at` + index. Apply migrations 0003+0004 before deploying this
code, or grants fail safely (webhook 500 → Paddle retries).

## Legacy customer transition (Razorpay / Lemon Squeezy)

Historical data is preserved: `users.ls_*`, `users.razorpay_*` columns,
`credit_history` and `payment_events` rows are untouched, and existing
tiers/credits carry over as-is. Risks requiring owner decisions before
deploy:

- Any live legacy subscriptions keep billing at the old providers until
  cancelled there; this code no longer receives their renewal/cancel
  webhooks, so tier/credits will not sync from them.
- Before deploy: inventory users with `ls_subscription_id` /
  `razorpay_subscription_id` and non-free tiers (production DB read by
  owner), cancel or migrate those subscriptions, and decide whether
  affected customers re-subscribe via Paddle or keep grandfathered tier.
- Lemon Squeezy fulfilment was already broken in production (missing
  webhook secret), so LS-paid-but-uncredited customers may exist; check
  the LS dashboard against `credit_history` before launch.
- Keep old provider accounts open until refunds/chargebacks windows pass;
  handle those manually in the old dashboards.

## Test-mode verification checklist

1. Sandbox catalog + env set, migrations applied to a test database.
2. Sandbox checkout for each plan → webhook grants credits/tier once.
3. Replay the same webhook → duplicate, no double grant.
4. Renewal simulation → second grant; cancellation → tier until period
   end; expiry → free; refund → proportional revoke; portal opens.
5. Only then consider Live catalog, `PADDLE_ENV=live`, merge and deploy —
   each on separate owner approval.
