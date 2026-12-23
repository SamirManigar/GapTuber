// Paddle core logic (dependency-injected, unit-testable, no network in tests).
//
// Delivery contract (official Paddle docs): at-least-once delivery, same
// event_id on retries, no ordering guarantee. Grants dedupe on the
// transaction id, subscription state applies only from newer occurred_at,
// and every side effect is claimed transactionally in payment_events.

import crypto from "crypto";
import {
    PLANS, isPlanKey, planFromPriceId, paddleApiBase,
    type PaddleConfig, type PlanDefinition, type PlanKey,
} from "./plans";
import {
    timingSafeHexEqual,
    type EntitlementStore, type PaymentEventRecord, type UserPatch,
} from "./entitlements";
import type { GrantRecord, UserBilling } from "./store";

export interface PaddleDeps {
    store: EntitlementStore;
    config: PaddleConfig;
    getUserBilling: (userId: string) => Promise<UserBilling | null>;
    findUserByPaddleIds: (ids: {
        subscriptionId?: string | null;
        customerId?: string | null;
    }) => Promise<UserBilling | null>;
    findGrantByTransaction: (transactionId: string) => Promise<GrantRecord | null>;
    now?: () => number;
}

export interface CoreResult {
    status: number;
    body: Record<string, unknown>;
}

// ─── Signature verification ──────────────────────────────────────────────────

/** Official SDK default tolerance between ts and current time. */
export const SIGNATURE_TOLERANCE_SECONDS = 5;

export function verifyPaddleSignature(
    rawBody: string,
    signatureHeader: string | null,
    secret: string,
    nowMs: number = Date.now(),
): boolean {
    if (!signatureHeader || !secret) return false;
    let ts: string | null = null;
    const hashes: string[] = [];
    for (const part of signatureHeader.split(";")) {
        const [k, ...rest] = part.trim().split("=");
        const v = rest.join("=");
        if (k === "ts") ts = v;
        else if (k === "h1" && v) hashes.push(v);
    }
    if (!ts || hashes.length === 0) return false;
    const tsSeconds = Number(ts);
    if (!Number.isFinite(tsSeconds)) return false;
    if (Math.abs(nowMs / 1000 - tsSeconds) > SIGNATURE_TOLERANCE_SECONDS) return false;
    const expected = crypto
        .createHmac("sha256", secret)
        .update(`${ts}:${rawBody}`)
        .digest("hex");
    return hashes.some((h) => timingSafeHexEqual(expected, h));
}

// ─── Event shapes (subset of Paddle webhook payloads) ────────────────────────

interface PaddleItem {
    price?: { id?: string } | null;
    quantity?: number;
}

export interface PaddleEvent {
    event_id: string;
    event_type: string;
    occurred_at: string;
    data: Record<string, unknown> & {
        id?: string;
        status?: string;
        customer_id?: string | null;
        subscription_id?: string | null;
        transaction_id?: string | null;
        custom_data?: { user_id?: string; plan?: string } | null;
        items?: PaddleItem[];
        details?: { totals?: { total?: string; currency_code?: string } } | null;
        totals?: { total?: string; currency_code?: string } | null;
        currency_code?: string;
        action?: string;
        current_billing_period?: { starts_at?: string; ends_at?: string } | null;
        scheduled_change?: { action?: string; effective_at?: string } | null;
        canceled_at?: string | null;
    };
}

function str(v: unknown): string | null {
    return typeof v === "string" && v ? v : null;
}

function amountMinor(v: unknown): number | null {
    if (typeof v === "string" && /^\d+$/.test(v)) return Number(v);
    if (typeof v === "number" && Number.isFinite(v)) return Math.round(v);
    return null;
}

function eventRecord(
    deps: PaddleDeps, event: PaddleEvent,
    fields: Partial<PaymentEventRecord> & { status: string; eventKey?: string },
): PaymentEventRecord {
    return {
        provider: "paddle",
        eventKey: fields.eventKey ?? event.event_id,
        eventType: event.event_type,
        userId: fields.userId ?? null,
        plan: fields.plan ?? null,
        amount: fields.amount ?? null,
        currency: fields.currency ?? null,
        status: fields.status,
        testMode: deps.config.testMode,
        paddleTransactionId: fields.paddleTransactionId ?? null,
        occurredAt: event.occurred_at ?? null,
    };
}

/** Resolve the GapTuber user: custom_data first, then stored Paddle ids. */
async function resolveUser(
    deps: PaddleDeps, event: PaddleEvent,
): Promise<{ user: UserBilling | null; mismatch: boolean }> {
    const d = event.data;
    const customUserId = str(d.custom_data?.user_id);
    const byIds = await deps.findUserByPaddleIds({
        subscriptionId: str(d.subscription_id) ?? (event.event_type.startsWith("subscription.") ? str(d.id) : null),
        customerId: str(d.customer_id),
    });
    if (customUserId) {
        const user = await deps.getUserBilling(customUserId);
        if (!user) return { user: null, mismatch: false };
        // Customer association mismatch: this Paddle customer belongs to
        // a different GapTuber user, or the user is bound to another customer.
        if (byIds && byIds.id !== user.id) return { user: null, mismatch: true };
        if (
            user.paddleCustomerId && str(d.customer_id) &&
            user.paddleCustomerId !== str(d.customer_id)
        ) return { user: null, mismatch: true };
        return { user, mismatch: false };
    }
    return { user: byIds, mismatch: false };
}

function planFromItems(deps: PaddleDeps, event: PaddleEvent): PlanDefinition | null {
    const priceId = event.data.items?.[0]?.price?.id;
    return planFromPriceId(priceId, deps.config);
}

// ─── Handlers ────────────────────────────────────────────────────────────────

async function handleTransactionCompleted(
    deps: PaddleDeps, event: PaddleEvent,
): Promise<CoreResult> {
    const d = event.data;
    const transactionId = str(d.id);
    const plan = planFromItems(deps, event);
    const total = amountMinor(d.details?.totals?.total);
    const currency = str(d.details?.totals?.currency_code) ?? str(d.currency_code);

    if (!transactionId || !plan) {
        // Wrong/unknown price ID: record, never grant.
        await deps.store.claimAndApply(
            eventRecord(deps, event, {
                status: "rejected_unknown_price", amount: total, currency,
                paddleTransactionId: transactionId,
            }),
            { kind: "recordOnly" },
        );
        return { status: 200, body: { received: true, granted: false, reason: "unknown_price" } };
    }

    const { user, mismatch } = await resolveUser(deps, event);
    if (!user) {
        await deps.store.claimAndApply(
            eventRecord(deps, event, {
                status: mismatch ? "rejected_user_mismatch" : "rejected_unknown_user",
                plan: plan.key, amount: total, currency,
                paddleTransactionId: transactionId,
            }),
            { kind: "recordOnly" },
        );
        return { status: 200, body: { received: true, granted: false, reason: "unknown_user" } };
    }

    const patch: UserPatch = {};
    if (str(d.customer_id)) patch.paddleCustomerId = str(d.customer_id);
    if (str(d.subscription_id)) {
        patch.paddleSubscriptionId = str(d.subscription_id);
        patch.paddleSubscriptionStatus = "active";
        patch.paddleLastEventAt = new Date(event.occurred_at);
    }

    // Grant keyed by transaction id: first period and each renewal are
    // distinct transactions, so credits land exactly once per paid period
    // even if the same event is redelivered under a replay.
    const result = await deps.store.claimAndApply(
        eventRecord(deps, event, {
            eventKey: `txn:${transactionId}`,
            status: "grant", userId: user.id, plan: plan.key,
            amount: total, currency, paddleTransactionId: transactionId,
        }),
        {
            kind: "grant", userId: user.id, credits: plan.credits, tier: plan.tier,
            action: `Purchased ${plan.label} (Paddle)`,
            userPatch: patch,
        },
    );
    return {
        status: 200,
        body: { received: true, granted: result.applied, duplicate: result.duplicate },
    };
}

async function handleSubscriptionEvent(
    deps: PaddleDeps, event: PaddleEvent,
): Promise<CoreResult> {
    const d = event.data;
    const plan = planFromItems(deps, event);
    const { user, mismatch } = await resolveUser(deps, event);
    if (!user) {
        await deps.store.claimAndApply(
            eventRecord(deps, event, {
                status: mismatch ? "rejected_user_mismatch" : "recorded_unknown_user",
                plan: plan?.key ?? null,
            }),
            { kind: "recordOnly" },
        );
        return { status: 200, body: { received: true, applied: false } };
    }

    const status = str(d.status) ?? "unknown";
    const periodEnds = str(d.current_billing_period?.ends_at);
    const scheduledCancel = d.scheduled_change?.action === "cancel"
        ? str(d.scheduled_change?.effective_at)
        : null;

    // Tier decision. Credits are granted only by transaction.completed;
    // subscription events sync tier/status. Cancellation keeps the tier
    // until the period ends (status stays active with a scheduled change,
    // or canceled with a future effective date); expiry downgrades.
    let tier = user.tier as PlanKey | "free";
    if (status === "active" || status === "trialing") {
        if (plan) tier = plan.tier;
    } else if (status === "canceled") {
        const effective = scheduledCancel ?? str(d.canceled_at) ?? periodEnds;
        const stillEntitled = effective
            ? new Date(effective).getTime() > new Date(event.occurred_at).getTime()
            : false;
        if (!stillEntitled && tier !== "lifetime") tier = "free";
        else if (plan && tier !== "lifetime") tier = plan.tier;
    } else if (status === "paused") {
        if (tier !== "lifetime") tier = "free";
    }
    // past_due: keep tier during dunning/recovery; expiry arrives as canceled.

    const patch: UserPatch = {
        paddleSubscriptionId: str(d.id) ?? user.paddleSubscriptionId,
        paddleSubscriptionStatus: status,
        paddleLastEventAt: new Date(event.occurred_at),
    };
    if (str(d.customer_id)) patch.paddleCustomerId = str(d.customer_id);
    if (periodEnds) patch.paddleCurrentPeriodEndsAt = new Date(periodEnds);

    const result = await deps.store.claimAndApply(
        eventRecord(deps, event, {
            status: `subscription_${status}`, userId: user.id, plan: plan?.key ?? null,
        }),
        {
            kind: "setTier", userId: user.id, tier,
            userPatch: patch,
            onlyIfLastEventBefore: event.occurred_at,
        },
    );
    return {
        status: 200,
        body: {
            received: true, applied: result.applied,
            duplicate: result.duplicate, stale: result.stale ?? false,
        },
    };
}

async function handleAdjustment(
    deps: PaddleDeps, event: PaddleEvent,
): Promise<CoreResult> {
    const d = event.data;
    const action = str(d.action); // refund | chargeback | credit | chargeback_warning...
    const status = str(d.status);
    const transactionId = str(d.transaction_id);
    const total = amountMinor(d.totals?.total);
    const currency = str(d.totals?.currency_code) ?? str(d.currency_code);

    if ((action !== "refund" && action !== "chargeback") || status !== "approved" || !transactionId) {
        await deps.store.claimAndApply(
            eventRecord(deps, event, {
                status: `adjustment_${action ?? "unknown"}_${status ?? "unknown"}`,
                amount: total, currency, paddleTransactionId: transactionId,
            }),
            { kind: "recordOnly" },
        );
        return { status: 200, body: { received: true, applied: false } };
    }

    const grant = await deps.findGrantByTransaction(transactionId);
    if (!grant || !isPlanKey(grant.plan)) {
        await deps.store.claimAndApply(
            eventRecord(deps, event, {
                status: "rejected_no_original_grant",
                amount: total, currency, paddleTransactionId: transactionId,
            }),
            { kind: "recordOnly" },
        );
        return { status: 200, body: { received: true, applied: false, reason: "no_grant" } };
    }

    // Purchase-specific, proportional, cumulative-capped deduction.
    const grantAmount = grant.amount && grant.amount > 0 ? grant.amount : null;
    const refundedNow = action === "chargeback"
        ? (grantAmount ?? total ?? 0)
        : (total ?? 0);
    const cumulative = Math.min(
        grantAmount ?? refundedNow,
        grant.amountAlreadyRefunded + refundedNow,
    );
    const targetDeducted = grantAmount
        ? Math.round((grant.creditsGranted * cumulative) / grantAmount)
        : grant.creditsGranted;
    const alreadyDeducted = grantAmount
        ? Math.round((grant.creditsGranted * Math.min(grant.amountAlreadyRefunded, grantAmount)) / grantAmount)
        : 0;
    const creditsToDeduct = Math.max(0, Math.min(grant.creditsGranted, targetDeducted - alreadyDeducted));
    const fullRefund = grantAmount !== null && cumulative >= grantAmount;

    const result = await deps.store.claimAndApply(
        eventRecord(deps, event, {
            status: action, userId: grant.userId, plan: grant.plan,
            amount: refundedNow, currency, paddleTransactionId: transactionId,
        }),
        {
            kind: "revoke", userId: grant.userId, creditsToDeduct,
            downgradeTier: fullRefund,
            action: `${action === "chargeback" ? "Chargeback" : "Refund"}: ${PLANS[grant.plan].label} (Paddle)`,
        },
    );
    return {
        status: 200,
        body: { received: true, applied: result.applied, duplicate: result.duplicate, creditsToDeduct },
    };
}

/** POST /api/paddle/webhook core. Raw body must be exact. */
export async function processPaddleWebhook(
    deps: PaddleDeps,
    rawBody: string,
    signatureHeader: string | null,
): Promise<CoreResult> {
    if (!deps.config.webhookSecret) {
        return { status: 500, body: { error: "webhook not configured" } };
    }
    if (!rawBody || !signatureHeader) {
        return { status: 400, body: { error: "missing signature or body" } };
    }
    const now = deps.now ? deps.now() : Date.now();
    if (!verifyPaddleSignature(rawBody, signatureHeader, deps.config.webhookSecret, now)) {
        // Non-2xx: Paddle retries, so a rotated secret recovers; forged
        // requests simply never verify.
        return { status: 401, body: { error: "invalid signature" } };
    }

    let event: PaddleEvent;
    try {
        event = JSON.parse(rawBody) as PaddleEvent;
    } catch {
        return { status: 400, body: { error: "invalid payload" } };
    }
    if (!event.event_id || !event.event_type || !event.data) {
        return { status: 400, body: { error: "invalid payload" } };
    }

    switch (event.event_type) {
        case "transaction.completed":
            return handleTransactionCompleted(deps, event);
        case "transaction.payment_failed": {
            const { user } = await resolveUser(deps, event);
            await deps.store.claimAndApply(
                eventRecord(deps, event, {
                    status: "payment_failed", userId: user?.id ?? null,
                    plan: planFromItems(deps, event)?.key ?? null,
                    amount: amountMinor(event.data.details?.totals?.total),
                    currency: str(event.data.details?.totals?.currency_code),
                    paddleTransactionId: str(event.data.id),
                }),
                { kind: "recordOnly" },
            );
            return { status: 200, body: { received: true, granted: false } };
        }
        case "subscription.created":
        case "subscription.activated":
        case "subscription.updated":
        case "subscription.canceled":
        case "subscription.paused":
        case "subscription.resumed":
        case "subscription.past_due":
        case "subscription.trialing":
            return handleSubscriptionEvent(deps, event);
        case "adjustment.created":
        case "adjustment.updated":
            return handleAdjustment(deps, event);
        default:
            await deps.store.claimAndApply(
                eventRecord(deps, event, { status: "recorded" }),
                { kind: "recordOnly" },
            );
            return { status: 200, body: { received: true, applied: false } };
    }
}

// ─── Checkout + portal ───────────────────────────────────────────────────────

export interface CheckoutPayload {
    environment: "sandbox" | "production";
    clientToken: string;
    priceId: string;
    plan: PlanKey;
    customer: { email: string; id?: string };
    customData: { user_id: string; plan: PlanKey };
}

/** Server-authoritative checkout payload. Client sends plan key only. */
export function buildCheckoutPayload(
    config: PaddleConfig,
    user: { id: string; email: string; paddleCustomerId?: string | null },
    planKey: unknown,
): CheckoutPayload | null {
    if (!isPlanKey(planKey)) return null;
    return {
        environment: config.environment === "sandbox" ? "sandbox" : "production",
        clientToken: config.clientToken,
        priceId: config.priceIds[planKey],
        plan: planKey,
        customer: {
            email: user.email,
            ...(user.paddleCustomerId ? { id: user.paddleCustomerId } : {}),
        },
        customData: { user_id: user.id, plan: planKey },
    };
}

/** Create a customer portal session via the Paddle API (server-side). */
export async function createPortalSession(
    config: PaddleConfig,
    customerId: string,
    subscriptionIds: string[],
    fetchFn: typeof fetch = fetch,
): Promise<string | null> {
    if (!config.apiKey || !customerId) return null;
    const res = await fetchFn(
        `${paddleApiBase(config.environment)}/customers/${encodeURIComponent(customerId)}/portal-sessions`,
        {
            method: "POST",
            headers: {
                Authorization: `Bearer ${config.apiKey}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({ subscription_ids: subscriptionIds.slice(0, 25) }),
        },
    );
    if (!res.ok) return null;
    const json = (await res.json()) as {
        data?: { urls?: { general?: { overview?: string } } };
    };
    return json.data?.urls?.general?.overview ?? null;
}
