# GapTuber Payments Runbook

Region-split checkout: India (timezone/locale) → Razorpay (INR ₹299/₹799/₹4,999);
elsewhere → Lemon Squeezy (USD $5/$15/$99). Plans are server-defined in
`src/lib/payments/plans.ts` (lite 100 credits, pro 500, lifetime 5000).
Entitlement is granted only by signature-verified server flows through the
central entitlement service (`src/lib/payments/`), claimed idempotently in
the `payment_events` table. A checkout redirect never grants anything.

**Neither provider is production-ready until test-mode verification below
passes end-to-end. Do not claim live readiness without that evidence.**

## Environment variables

### Razorpay (all three required, same mode/account)
| Variable | Purpose |
|---|---|
| `NEXT_PUBLIC_RAZORPAY_KEY_ID` | Publishable key id. Prefix decides mode: `rzp_test_…` = test, `rzp_live_…` = live. |
| `RAZORPAY_KEY_SECRET` | Server secret for order creation + payment signature verification. |
| `RAZORPAY_WEBHOOK_SECRET` | Webhook signing secret from the dashboard webhook. |

Missing/invalid values → order, verify and webhook endpoints fail closed (500).

### Lemon Squeezy (all required)
| Variable | Purpose |
|---|---|
| `LEMONSQUEEZY_API_KEY` | API key (test-mode key for test verification). |
| `LEMONSQUEEZY_STORE_ID` | Store id; webhook events from any other store are rejected. |
| `LEMONSQUEEZY_WEBHOOK_SECRET` | Signing secret; must match the dashboard webhook exactly. |
| `LEMONSQUEEZY_LITE_VARIANT_ID` / `_PRO_` / `_LIFETIME_` | Variant id per plan; plan is derived from variant, never from client input. |
| `LEMONSQUEEZY_TEST_MODE` | `true` = test checkouts, live webhook events rejected. `false` = live. Set explicitly in every environment. |

Missing values → checkout and webhook fail closed (500). Run
`npm run production:check` with the deployment env loaded: it reports
partial configuration as an error and prints each provider's mode from safe
indicators only (never secret values).

## Dashboard setup (manual, owner)

### Razorpay
1. Test mode first: Dashboard → Settings → API Keys → generate **test** keys.
2. Webhooks → Add: URL `https://www.gaptuber.app/api/razorpay/webhook`,
   secret = value you put in `RAZORPAY_WEBHOOK_SECRET`, events:
   `order.paid`, `payment.captured`, `payment.failed`, `refund.created`,
   `refund.processed` (and subscription events if subscriptions are enabled).
3. Set the three env vars in Vercel (Preview/Development for test keys;
   Production only when switching to live keys), redeploy.
4. Live switch: complete KYC/activation, generate live keys, create a
   **separate live webhook** with its own secret, replace all three vars
   together. Never mix test/live values.

### Lemon Squeezy
1. Enable test mode in the dashboard; create products/variants for
   Lite/Pro (subscriptions) and Lifetime (one-time) in test mode; note IDs.
2. Settings → Webhooks → Add: URL
   `https://www.gaptuber.app/api/lemonsqueezy/webhook`, signing secret =
   `LEMONSQUEEZY_WEBHOOK_SECRET`, events: `order_created`, `order_refunded`,
   `subscription_created`, `subscription_updated`, `subscription_cancelled`,
   `subscription_expired`, `subscription_payment_refunded`.
   Create the webhook **in the same mode** (test/live) as the checkouts.
3. Set all seven env vars (`LEMONSQUEEZY_TEST_MODE=true` for verification),
   redeploy. Known production gap at remediation time: webhook secret was
   missing in production — this must be set before any LS fulfilment works.
4. Live switch: activate store, recreate products/variants + webhook in
   live mode, replace all values, set `LEMONSQUEEZY_TEST_MODE=false`.

## Database
Apply migrations before enabling checkout: `npm run db:migrate`
(adds `payment_events`; audit + idempotency). Never run against production
without separate approval and a backup/branch test first.

## Test-mode verification checklist (both providers, test credentials only)
- [ ] Razorpay test checkout (success card `4111 1111 1111 1111`) grants exact plan credits/tier once; `payment_events` row recorded with `test_mode=true`.
- [ ] Razorpay failed payment grants nothing; refund (dashboard) revokes tier + credits.
- [ ] Replaying verify/webhook (dashboard resend) grants no duplicate credits.
- [ ] Lemon Squeezy test checkout: subscription grants once; cancel keeps tier until period end; expiry downgrades; refund revokes.
- [ ] Webhook deliveries show 200 in both dashboards; invalid-signature probes return 400/401.
- [ ] `npm run production:check` passes and reports the intended mode per provider.
