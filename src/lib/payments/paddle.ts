// Paddle core logic (dependency-injected, unit-testable, no network in tests).
//
// Delivery contract (official Paddle docs): at-least-once delivery, same
// event_id on retries, no ordering guarantee. Ownership comes only from
// a server-issued single-use checkout intent or a stored Paddle
// subscription/customer binding — browser custom_data user_id/plan are
// ignored entirely. Grants dedupe on transaction id, entitlement state
// is purchase-specific, occurred_at guards every sync update, and
// adjustments arriving before their grant are parked and applied once.

import crypto from "crypto";
import {
    PLANS, isPlanKey, planFromPriceId, paddleApiBase,
    type PaddleConfig, type PlanDefinition, type PlanKey,
} from "./plans";
import {
    CHECKOUT_INTENT_TTL_MS, hashCheckoutIntentToken, newCheckoutIntentToken,
    timingSafeHexEqual,
    type EntitlementStatus, type PaymentEventRecord, type PaymentStore,
} from "./entitlements";
import type { UserBilling } from "./store";

export interface PaddleDeps {
    store: PaymentStore;
    config: PaddleConfig;
    getUserBilling: (userId: string) => Promise<UserBilling | null>;
    findUserByPaddleIds: (ids: {
        subscriptionId?: string | null;
        customerId?: string | null;
    }) => Promise<UserBilling | null>;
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

// ─── Event shapes ────────────────────────────────────────────────────────────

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
        // Only `intent` is read. user_id/plan in custom_data are
        // browser-supplied and deliberately ignored.
        custom_data?: { intent?: string; user_id?: string; plan?: string } | null;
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

function planFromItems(deps: PaddleDeps, event: PaddleEvent): PlanDefinition | null {
    return planFromPriceId(event.data.items?.[0]?.price?.id, deps.config);
}

function intentToken(event: PaddleEvent): string | null {
    return str(event.data.custom_data?.intent);
}

/**
 * Resolve user for subscription/payment-failed events: stored Paddle
 * binding first, then a peeked (not consumed) checkout intent.
 * custom_data.user_id is never consulted.
 */
async function resolveBoundUser(
    deps: PaddleDeps, event: PaddleEvent,
): Promise<UserBilling | null> {
    const d = event.data;
    const byIds = await deps.findUserByPaddleIds({
        subscriptionId: str(d.subscription_id) ??
            (event.event_type.startsWith("subscription.") ? str(d.id) : null),
        customerId: str(d.customer_id),
    });
    if (byIds) return byIds;
    const token = intentToken(event);
    if (token) {
        const intent = await deps.store.getCheckoutIntent(
            hashCheckoutIntentToken(token),
        );
        if (intent) return deps.getUserBilling(intent.userId);
    }
    return null;
}

// ─── Handlers ────────────────────────────────────────────────────────────────

async function handleTransactionCompleted(
    deps: PaddleDeps, event: PaddleEvent,
): Promise<CoreResult> {
    const d = event.data;
    const transactionId = str(d.id);
    const priceId = str(d.items?.[0]?.price?.id);
    const plan = planFromItems(deps, event);
    const total = amountMinor(d.details?.totals?.total);
    const currency = str(d.details?.totals?.currency_code) ?? str(d.currency_code);
    const token = intentToken(event);

    if (!transactionId || !plan) {
        await deps.store.recordEvent(eventRecord(deps, event, {
            status: "rejected_unknown_price", amount: total, currency,
            paddleTransactionId: transactionId,
        }));
        return { status: 200, body: { received: true, granted: false, reason: "unknown_price" } };
    }

    let userId: string | null = null;
    let intentTokenHash: string | null = null;
    let intentPriceId: string | null = null;

    if (token) {
        // Intent path: user/plan/price come from the stored intent only.
        intentTokenHash = hashCheckoutIntentToken(token);
        const intent = await deps.store.getCheckoutIntent(intentTokenHash);
        if (!intent) {
            await deps.store.recordEvent(eventRecord(deps, event, {
                eventKey: `txn:${transactionId}`,
                status: "rejected_intent_unknown", plan: plan.key,
                amount: total, currency, paddleTransactionId: transactionId,
            }));
            return { status: 200, body: { received: true, granted: false, reason: "intent_unknown" } };
        }
        if (intent.plan !== plan.key || intent.priceId !== priceId) {
            await deps.store.recordEvent(eventRecord(deps, event, {
                eventKey: `txn:${transactionId}`,
                status: "rejected_intent_mismatch", userId: intent.userId,
                plan: plan.key, amount: total, currency,
                paddleTransactionId: transactionId,
            }));
            return { status: 200, body: { received: true, granted: false, reason: "intent_mismatch" } };
        }
        // Customer association: a Paddle customer already bound to a
        // different user can never grant into the intent owner's account.
        const bound = await deps.findUserByPaddleIds({
            subscriptionId: str(d.subscription_id),
            customerId: str(d.customer_id),
        });
        if (bound && bound.id !== intent.userId) {
            await deps.store.recordEvent(eventRecord(deps, event, {
                eventKey: `txn:${transactionId}`,
                status: "rejected_user_mismatch", userId: intent.userId,
                plan: plan.key, amount: total, currency,
                paddleTransactionId: transactionId,
            }));
            return { status: 200, body: { received: true, granted: false, reason: "user_mismatch" } };
        }
        userId = intent.userId;
        intentPriceId = intent.priceId;
    } else {
        // Renewal / no-intent path: stored subscription/customer binding
        // only. A first purchase without an intent never grants, and a
        // tampered custom_data.user_id is ignored.
        const bound = await deps.findUserByPaddleIds({
            subscriptionId: str(d.subscription_id),
            customerId: str(d.customer_id),
        });
        if (!bound || !str(d.subscription_id)) {
            await deps.store.recordEvent(eventRecord(deps, event, {
                eventKey: `txn:${transactionId}`,
                status: "rejected_no_intent_or_binding", plan: plan.key,
                amount: total, currency, paddleTransactionId: transactionId,
            }));
            return { status: 200, body: { received: true, granted: false, reason: "no_intent_or_binding" } };
        }
        userId = bound.id;
    }

    const result = await deps.store.grantTransaction({
        event: eventRecord(deps, event, {
            eventKey: `txn:${transactionId}`,
            status: "grant", userId, plan: plan.key,
            amount: total, currency, paddleTransactionId: transactionId,
        }),
        userId, plan: plan.key, credits: plan.credits,
        amount: total, currency, transactionId,
        subscriptionId: str(d.subscription_id),
        customerId: str(d.customer_id),
        intentTokenHash, intentPriceId,
        occurredAt: event.occurred_at,
        periodEndsAt: str(d.current_billing_period?.ends_at),
        action: `Purchased ${plan.label} (Paddle)`,
    });
    return {
        status: 200,
        body: {
            received: true, granted: result.applied,
            duplicate: result.duplicate,
            ...(result.intentRejection ? { reason: result.intentRejection } : {}),
            pendingAdjustmentsApplied: result.pendingAdjustmentsApplied,
        },
    };
}

async function handleSubscriptionEvent(
    deps: PaddleDeps, event: PaddleEvent,
): Promise<CoreResult> {
    const d = event.data;
    const plan = planFromItems(deps, event);
    const user = await resolveBoundUser(deps, event);
    const subscriptionId = str(d.id);
    if (!user || !subscriptionId) {
        await deps.store.recordEvent(eventRecord(deps, event, {
            status: "recorded_unknown_user", plan: plan?.key ?? null,
        }));
        return { status: 200, body: { received: true, applied: false } };
    }

    const rawStatus = str(d.status) ?? "unknown";
    const periodEnds = str(d.current_billing_period?.ends_at);
    const scheduledCancel = d.scheduled_change?.action === "cancel"
        ? str(d.scheduled_change?.effective_at)
        : null;

    // Unknown statuses must never grant or corrupt access: record for
    // manual review, ack, change nothing. No default-to-active fallback.
    const KNOWN = ["active", "trialing", "past_due", "paused", "canceled"];
    if (!KNOWN.includes(rawStatus)) {
        await deps.store.recordEvent(eventRecord(deps, event, {
            status: "manual_review_unknown_status", userId: user.id,
            plan: plan?.key ?? null,
        }));
        return {
            status: 200,
            body: { received: true, applied: false, manualReview: true },
        };
    }

    let status: EntitlementStatus;
    if (rawStatus === "active" || rawStatus === "trialing") {
        status = scheduledCancel ? "canceled_pending" : "active";
    } else if (rawStatus === "canceled") {
        const effective = scheduledCancel ?? str(d.canceled_at) ?? periodEnds;
        const stillEntitled = effective
            ? new Date(effective).getTime() > new Date(event.occurred_at).getTime()
            : false;
        status = stillEntitled ? "canceled_pending" : "expired";
    } else if (rawStatus === "paused") status = "paused";
    else status = "past_due"; // only remaining known status

    const result = await deps.store.syncSubscription({
        event: eventRecord(deps, event, {
            status: `subscription_${rawStatus}`, userId: user.id,
            plan: plan?.key ?? null,
        }),
        userId: user.id, plan: plan?.key ?? null, subscriptionId,
        customerId: str(d.customer_id), status,
        periodEndsAt: scheduledCancel ?? periodEnds,
        occurredAt: event.occurred_at,
    });
    return {
        status: 200,
        body: {
            received: true, applied: result.applied,
            duplicate: result.duplicate, stale: result.stale,
        },
    };
}

async function handleAdjustment(
    deps: PaddleDeps, event: PaddleEvent,
): Promise<CoreResult> {
    const d = event.data;
    const action = str(d.action);
    const status = str(d.status);
    const adjustmentId = str(d.id);
    const transactionId = str(d.transaction_id);
    const total = amountMinor(d.totals?.total);
    const currency = str(d.totals?.currency_code) ?? str(d.currency_code);

    // Verified Paddle semantics: reversals are NEW adjustments with
    // action chargeback_reverse on the same transaction; the original
    // chargeback adjustment's status becomes "reversed" (adjustment.updated).
    const isReversal =
        (action === "chargeback_reverse" && status === "approved") ||
        (action === "chargeback" && status === "reversed");
    const isRevoke =
        (action === "refund" || action === "chargeback") && status === "approved";

    if ((!isRevoke && !isReversal) || !transactionId || !adjustmentId) {
        await deps.store.recordEvent(eventRecord(deps, event, {
            status: `adjustment_${action ?? "unknown"}_${status ?? "unknown"}`,
            amount: total, currency, paddleTransactionId: transactionId,
        }));
        return { status: 200, body: { received: true, applied: false } };
    }

    const effectiveAction = isReversal
        ? "chargeback_reverse" as const
        : action as "refund" | "chargeback";
    const result = await deps.store.applyAdjustment({
        event: eventRecord(deps, event, {
            // adjustment.updated(reversed) and chargeback_reverse(created)
            // describe the same reversal: key both to the adjustment id
            // for reversals so restore happens once. Revokes key by
            // event_id (created+updated approved dedupe via money cap).
            eventKey: isReversal
                ? `adj-reversal:${transactionId}:${adjustmentId}`
                : event.event_id,
            status: effectiveAction,
            amount: total, currency, paddleTransactionId: transactionId,
        }),
        adjustmentId, action: effectiveAction, transactionId,
        amount: total, currency, occurredAt: event.occurred_at,
    });
    return {
        status: 200,
        body: {
            received: true, applied: result.applied,
            duplicate: result.duplicate, pending: result.pending,
            manualReview: result.manualReview,
            creditsDelta: result.creditsDelta,
        },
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
            const user = await resolveBoundUser(deps, event);
            await deps.store.recordEvent(eventRecord(deps, event, {
                status: "payment_failed", userId: user?.id ?? null,
                plan: planFromItems(deps, event)?.key ?? null,
                amount: amountMinor(event.data.details?.totals?.total),
                currency: str(event.data.details?.totals?.currency_code),
                paddleTransactionId: str(event.data.id),
            }));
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
            await deps.store.recordEvent(eventRecord(deps, event, { status: "recorded" }));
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
    /** Opaque single-use intent only — no user_id/plan ownership claim. */
    customData: { intent: string };
}

/**
 * Create a server-side checkout intent and return the Paddle.js payload.
 * The intent binds authenticated user + server plan + expected Price ID;
 * only its opaque token travels through the browser.
 */
export async function buildCheckoutPayload(
    deps: { store: PaymentStore; config: PaddleConfig; now?: () => number },
    user: { id: string; email: string; paddleCustomerId?: string | null },
    planKey: unknown,
): Promise<CheckoutPayload | null> {
    if (!isPlanKey(planKey)) return null;
    const token = newCheckoutIntentToken();
    const now = deps.now ? deps.now() : Date.now();
    await deps.store.createCheckoutIntent({
        tokenHash: hashCheckoutIntentToken(token),
        userId: user.id, plan: planKey,
        priceId: deps.config.priceIds[planKey],
        expiresAt: new Date(now + CHECKOUT_INTENT_TTL_MS),
    });
    return {
        environment: deps.config.environment === "sandbox" ? "sandbox" : "production",
        clientToken: deps.config.clientToken,
        priceId: deps.config.priceIds[planKey],
        plan: planKey,
        customer: {
            email: user.email,
            ...(user.paddleCustomerId ? { id: user.paddleCustomerId } : {}),
        },
        customData: { intent: token },
    };
}

export { PLANS };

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
