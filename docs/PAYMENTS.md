# GapTuber Payments Runbook — Paddle only

Paddle Billing is the sole payment provider for all customers and regions.
Razorpay and Lemon Squeezy were removed from the active application on
`feat/paddle-only-billing` (historical columns/records retained, see
"Legacy customer transition"). This branch is **not deployed**; production
still runs the previous code until the owner approves merge + deploy.

## Architecture

- `POST /api/paddle/checkout` (auth, rate-limited): client sends a plan key
  only. Server creates a **checkout intent** — a cryptographically random
  single-use token stored as SHA-256 hash against the authenticated user,
  server-defined plan, expected Paddle Price ID and 30-minute expiry —
  and returns the Price ID, client token, environment, customer email/id
  and `customData {intent}`. No `user_id`/`plan` ownership claim ever
  travels through the browser; any such fields in webhook `custom_data`
  are ignored entirely.
- PricingModal opens Paddle.js overlay checkout (`@paddle/paddle-js`) for
  every region. Checkout completion grants nothing; the webhook confirms.
- `POST /api/paddle/webhook`: exact raw body, `Paddle-Signature`
  HMAC-SHA256 over `ts:rawBody`, 5-second timestamp tolerance (official SDK
  default), timing-safe compare, multiple `h1` values supported.
  - Ownership: first purchases resolve user/plan/price from the stored
    intent, verify the transaction item price and customer association,
    and consume the intent atomically with the grant. Expired, reused,
    unknown or mismatched intents are recorded (`rejected_intent_*`),
    acked, and never grant. Renewals (no intent) resolve only via the
    stored Paddle subscription/customer binding.
  - Idempotency: `payment_events` unique `(provider, event_key)` claimed in
    the same transaction as the mutation. Grants key on
    `txn:<transaction_id>` (exactly once per paid billing period);
    other events key on Paddle `event_id`.
  - Entitlements are purchase-specific (`entitlements` table, one row per
    subscription or one-time purchase). `users.tier` is a cache of the
    recomputed effective tier across active entitlements, so refunding
    one purchase never revokes unrelated subscription/lifetime access.
  - Legacy preservation: a pre-Paddle non-free `users.tier` is snapshotted
    as an explicit `source='legacy'` entitlement (active, 0 credits, no
    Paddle ids) inside the transaction that creates the user's first
    Paddle entitlement. It participates in tier recompute, is never
    mutated by Paddle events (cancel/refund/chargeback), and stays until
    an owner-approved customer transition policy removes it. Partial
    unique index guarantees at most one legacy row per user.
  - Ordering: `occurred_at` guards every entitlement-affecting update
    (transaction, subscription, adjustment). A stale
    `transaction.completed` still credits its paid period exactly once
    but cannot overwrite newer subscription status/tier/period state.
  - `transaction.payment_failed` records only. `subscription.*` syncs
    entitlement status (cancel keeps tier until period end, then expiry
    downgrades; past_due keeps tier during recovery; paused downgrades).
  - Unknown subscription statuses never grant or corrupt access: the
    event is recorded as `manual_review_unknown_status`, acked, and
    nothing changes. Only active/trialing/past_due/paused/canceled (plus
    scheduled changes) sync state.
  - `adjustment.*` refunds/chargebacks revoke only the original
    transaction's credits, resolved deterministically via the grant
    event's `entitlement_id` linkage (exact transaction-id match is the
    only fallback for pre-linkage rows). If the original purchase cannot
    be uniquely resolved — never by user+plan search, which is ambiguous
    with multiple same-plan subscriptions — the adjustment is parked in
    `pending_adjustments` as `manual_review` and nothing is deducted.
    Amounts are proportional and cumulative-capped in the
    same transaction (duplicate/concurrent adjustments deduct once).
    An adjustment arriving before its grant is recorded is parked in
    `pending_adjustments` (acked, not rejected) and applied exactly once
    when the grant lands.
  - Chargeback reversals: Paddle creates a new adjustment with
    `action: chargeback_reverse` on the same transaction and marks the
    original chargeback adjustment `reversed`. Both signals are handled
    and deduped; restore is limited to the affected purchase's deducted
    credits/entitlement. A reversal with no recorded original chargeback
    goes to `pending_adjustments` with status `manual_review` for owner
    review — check that queue after any dispute activity.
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

Migrations are additive only (no drops): `0003` `payment_events`,
`0004` `users.paddle_*` sync columns + `payment_events` transaction/
occurred_at, `0005` `checkout_intents`, `entitlements` and
`pending_adjustments` tables. Apply migrations 0003-0005 before deploying
this code, or grants fail safely (webhook 500 → Paddle retries).
Operational queues: `pending_adjustments` rows stuck in `pending` mean a
grant never arrived; `manual_review` rows need owner action.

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
