// Lemon Squeezy core logic (dependency-injected, unit-testable).
// Entitlement is granted ONLY from signature-verified webhooks whose
// store/variant/user validate against server configuration — never from
// a checkout redirect. Idempotency key hashes the raw body + event name,
// so exact redeliveries dedupe while distinct lifecycle events process.

import crypto from "crypto";
import {
    PLANS, isPlanKey, planFromLsVariant,
    type LemonSqueezyConfig, type PlanDefinition,
} from "./plans";
import {
    timingSafeHexEqual, type EntitlementStore, type PaymentEventRecord,
} from "./entitlements";
import type { CoreResult } from "./razorpay";

export interface LemonSqueezyDeps {
    store: EntitlementStore;
    config: LemonSqueezyConfig;
    env?: Record<string, string | undefined>;
    now?: () => Date;
}

interface LsEvent {
    meta?: { event_name?: string; custom_data?: Record<string, string> };
    data?: {
        id?: string | number;
        attributes?: Record<string, unknown> & {
            store_id?: number | string;
            variant_id?: number | string;
            customer_id?: number | string;
            status?: string;
            test_mode?: boolean;
            total?: number;
            subtotal?: number;
            currency?: string;
            ends_at?: string | null;
            first_order_item?: { variant_id?: number | string };
        };
    };
}

function eventKey(rawBody: string, eventName: string): string {
    const hash = crypto.createHash("sha256").update(rawBody).digest("hex");
    return `event:${eventName}:${hash}`;
}

export async function handleLemonSqueezyWebhook(
    deps: LemonSqueezyDeps,
    args: { rawBody: string; signature: string | null },
): Promise<CoreResult> {
    const { config } = deps;
    if (!config.webhookSecret) {
        console.error("[LS_WEBHOOK] LEMONSQUEEZY_WEBHOOK_SECRET not configured");
        return { status: 500, body: { error: "webhook not configured" } };
    }
    if (!args.signature) return { status: 401, body: { error: "missing signature" } };
    const expected = crypto.createHmac("sha256", config.webhookSecret)
        .update(args.rawBody).digest("hex");
    if (!timingSafeHexEqual(expected, args.signature)) {
        return { status: 401, body: { error: "invalid signature" } };
    }

    let event: LsEvent;
    try {
        event = JSON.parse(args.rawBody) as LsEvent;
    } catch {
        return { status: 400, body: { error: "invalid JSON" } };
    }

    const eventName = event.meta?.event_name ?? "";
    const attrs = event.data?.attributes ?? {};
    const custom = event.meta?.custom_data ?? {};
    const userId = typeof custom.user_id === "string" && custom.user_id ? custom.user_id : null;
    const testMode = attrs.test_mode === true;

    // Store validation: events from any other store are rejected.
    if (attrs.store_id !== undefined && String(attrs.store_id) !== config.storeId) {
        return { status: 400, body: { error: "store mismatch" } };
    }
    // Mode validation when the operator pinned an expected mode.
    if (config.testModeExplicit && testMode !== config.testMode) {
        return { status: 400, body: { error: "test/live mode mismatch" } };
    }
    if (!userId) {
        // Signed event without our custom user (e.g. dashboard test ping):
        // acknowledge, grant nothing.
        return { status: 200, body: { ok: true, ignored: "no user" } };
    }

    const variantId = attrs.variant_id ?? attrs.first_order_item?.variant_id;
    const plan: PlanDefinition | null = planFromLsVariant(
        variantId !== undefined ? String(variantId) : null, deps.env,
    );
    // Cross-check client-influenced custom plan against variant-derived plan.
    if (custom.plan !== undefined) {
        if (!isPlanKey(custom.plan)) return { status: 400, body: { error: "unknown plan" } };
        if (plan && custom.plan !== plan.key) {
            return { status: 400, body: { error: "plan/variant mismatch" } };
        }
    }

    const record = (status: string, p: PlanDefinition | null = plan): PaymentEventRecord => ({
        provider: "lemonsqueezy",
        eventKey: eventKey(args.rawBody, eventName),
        eventType: eventName, userId,
        plan: p?.key ?? null,
        amount: typeof attrs.total === "number" ? attrs.total
            : typeof attrs.subtotal === "number" ? attrs.subtotal : null,
        currency: typeof attrs.currency === "string" ? attrs.currency : "USD",
        status, testMode,
    });
    const customerPatch = {
        ...(attrs.customer_id !== undefined
            ? { lsCustomerId: String(attrs.customer_id) } : {}),
    };

    try {
        switch (eventName) {
            case "order_created": {
                if (!plan) return { status: 400, body: { error: "unknown variant" } };
                // Preserve existing behaviour: one-time order grants lifetime
                // pack; subscription plans grant via subscription_created.
                if (plan.key !== "lifetime") {
                    const res = await deps.store.claimAndApply(
                        record("order_created_non_lifetime"), { kind: "recordOnly" });
                    return { status: 200, body: { ok: true, credited: false, duplicate: res.duplicate } };
                }
                const res = await deps.store.claimAndApply(record("order_created"), {
                    kind: "grant", userId, credits: plan.credits, tier: plan.tier,
                    action: `Purchased ${plan.label} (Lemon Squeezy)`,
                    userPatch: { ...customerPatch, lsOrderId: String(event.data?.id ?? "") },
                });
                return { status: 200, body: { ok: true, credited: res.applied, duplicate: res.duplicate } };
            }
            case "subscription_created": {
                if (!plan) return { status: 400, body: { error: "unknown variant" } };
                if (attrs.status !== "active") {
                    const res = await deps.store.claimAndApply(
                        record(`subscription_${attrs.status ?? "unknown"}`), { kind: "recordOnly" });
                    return { status: 200, body: { ok: true, credited: false, duplicate: res.duplicate } };
                }
                const res = await deps.store.claimAndApply(record("subscription_created"), {
                    kind: "grant", userId, credits: plan.credits, tier: plan.tier,
                    action: `Purchased ${plan.label} (Lemon Squeezy)`,
                    userPatch: { ...customerPatch, lsSubscriptionId: String(event.data?.id ?? "") },
                });
                return { status: 200, body: { ok: true, credited: res.applied, duplicate: res.duplicate } };
            }
            case "subscription_updated": {
                // Renewal / plan change: set tier from variant, never re-grant
                // credits. Non-active statuses are recorded only; expiry and
                // cancellation events own downgrades.
                if (attrs.status === "active" && plan) {
                    const res = await deps.store.claimAndApply(record("subscription_updated"), {
                        kind: "setTier", userId, tier: plan.tier,
                        userPatch: { ...customerPatch, lsSubscriptionId: String(event.data?.id ?? "") },
                    });
                    return { status: 200, body: { ok: true, credited: false, duplicate: res.duplicate } };
                }
                const res = await deps.store.claimAndApply(
                    record(`subscription_updated_${attrs.status ?? "unknown"}`), { kind: "recordOnly" });
                return { status: 200, body: { ok: true, credited: false, duplicate: res.duplicate } };
            }
            case "subscription_cancelled": {
                const endsAt = attrs.ends_at ? new Date(attrs.ends_at) : null;
                const now = deps.now ? deps.now() : new Date();
                if (endsAt && endsAt.getTime() > now.getTime()) {
                    // Paid period still running: keep entitlement until expiry.
                    const res = await deps.store.claimAndApply(
                        record("subscription_cancelled_pending_expiry"), { kind: "recordOnly" });
                    return { status: 200, body: { ok: true, downgraded: false, duplicate: res.duplicate } };
                }
                const res = await deps.store.claimAndApply(record("subscription_cancelled"), {
                    kind: "setTier", userId, tier: "free",
                });
                return { status: 200, body: { ok: true, downgraded: res.applied, duplicate: res.duplicate } };
            }
            case "subscription_expired": {
                const res = await deps.store.claimAndApply(record("subscription_expired"), {
                    kind: "setTier", userId, tier: "free",
                });
                return { status: 200, body: { ok: true, downgraded: res.applied, duplicate: res.duplicate } };
            }
            case "order_refunded":
            case "subscription_payment_refunded": {
                const refundPlan = plan
                    ?? (isPlanKey(custom.plan) ? PLANS[custom.plan] : null);
                if (!refundPlan) return { status: 400, body: { error: "unknown variant" } };
                const res = await deps.store.claimAndApply(record("refunded", refundPlan), {
                    kind: "revoke", userId, creditsToDeduct: refundPlan.credits,
                    action: `Refund revoked ${refundPlan.label} (Lemon Squeezy)`,
                });
                return { status: 200, body: { ok: true, revoked: res.applied, duplicate: res.duplicate } };
            }
            default: {
                const res = await deps.store.claimAndApply(
                    record("ignored"), { kind: "recordOnly" });
                return { status: 200, body: { ok: true, ignored: eventName, duplicate: res.duplicate } };
            }
        }
    } catch (err) {
        console.error("[LS_WEBHOOK] processing error", err);
        return { status: 500, body: { error: "processing failed" } };
    }
}
