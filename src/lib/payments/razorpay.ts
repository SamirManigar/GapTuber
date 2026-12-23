// Razorpay core logic (dependency-injected, unit-testable).
// Client-submitted plan/amount/credits are NEVER read: plan comes from
// order notes set server-side at order creation, amount/currency are
// matched against the server plan definition.

import crypto from "crypto";
import { PLANS, isPlanKey, type PlanDefinition } from "./plans";
import {
    timingSafeHexEqual, type EntitlementStore, type PaymentEventRecord,
} from "./entitlements";

export interface RazorpayOrder {
    id: string;
    amount: number;
    currency: string;
    status?: string;
    notes?: Record<string, string> | null;
}
export interface RazorpayPayment {
    id: string;
    order_id: string;
    amount: number;
    currency: string;
    status: string; // created|authorized|captured|refunded|failed
    amount_refunded?: number;
}

export interface RazorpayDeps {
    store: EntitlementStore;
    keySecret: string;
    webhookSecret: string;
    testMode: boolean;
    fetchOrder: (orderId: string) => Promise<RazorpayOrder>;
    fetchPayment: (paymentId: string) => Promise<RazorpayPayment>;
}

export interface CoreResult {
    status: number;
    body: Record<string, unknown>;
}

function hmacHex(secret: string, payload: string): string {
    return crypto.createHmac("sha256", secret).update(payload).digest("hex");
}

type Validation =
    | { ok: true; plan: PlanDefinition; userId: string }
    | { ok: false; result: CoreResult };

function validateOrderPayment(
    order: RazorpayOrder,
    payment: RazorpayPayment,
    expectedUserId: string | null,
): Validation {
    const notes = order.notes ?? {};
    const userId = typeof notes.userId === "string" ? notes.userId : "";
    if (!userId) return { ok: false, result: { status: 400, body: { error: "order has no owner" } } };
    if (expectedUserId && userId !== expectedUserId) {
        return { ok: false, result: { status: 403, body: { error: "order does not belong to user" } } };
    }
    if (!isPlanKey(notes.plan)) {
        return { ok: false, result: { status: 400, body: { error: "order has unknown plan" } } };
    }
    const plan = PLANS[notes.plan];
    if (payment.order_id !== order.id) {
        return { ok: false, result: { status: 400, body: { error: "payment/order mismatch" } } };
    }
    if (order.currency !== plan.currencyInr || payment.currency !== plan.currencyInr) {
        return { ok: false, result: { status: 400, body: { error: "currency mismatch" } } };
    }
    if (Number(order.amount) !== plan.amountPaise || Number(payment.amount) !== plan.amountPaise) {
        return { ok: false, result: { status: 400, body: { error: "amount mismatch" } } };
    }
    return { ok: true, plan, userId };
}

function grantEvent(
    deps: RazorpayDeps, order: RazorpayOrder, plan: PlanDefinition,
    userId: string, eventType: string,
): PaymentEventRecord {
    return {
        provider: "razorpay",
        // One key per order: verify-payment and webhook race to a single grant.
        eventKey: `order:${order.id}`,
        eventType, userId, plan: plan.key,
        amount: plan.amountPaise, currency: plan.currencyInr,
        status: "captured", testMode: deps.testMode,
    };
}

async function grantForOrder(
    deps: RazorpayDeps, order: RazorpayOrder, plan: PlanDefinition,
    userId: string, eventType: string,
) {
    return deps.store.claimAndApply(grantEvent(deps, order, plan, userId, eventType), {
        kind: "grant", userId, credits: plan.credits, tier: plan.tier,
        action: `Purchased ${plan.label} (Razorpay)`,
        userPatch: { razorpayOrderId: order.id },
    });
}

/** POST /api/razorpay/verify-payment core. `clientPlan` is accepted and ignored. */
export async function verifyRazorpayPayment(
    deps: RazorpayDeps,
    args: {
        sessionUserId: string;
        orderId?: string; paymentId?: string; signature?: string;
        clientPlan?: unknown;
    },
): Promise<CoreResult> {
    void args.clientPlan; // deliberately ignored — plan comes from order notes
    const { orderId, paymentId, signature } = args;
    if (!orderId || !paymentId || !signature) {
        return { status: 400, body: { error: "missing payment fields" } };
    }
    if (!deps.keySecret) return { status: 500, body: { error: "payment gateway not configured" } };
    const expected = hmacHex(deps.keySecret, `${orderId}|${paymentId}`);
    if (!timingSafeHexEqual(expected, signature)) {
        return { status: 400, body: { error: "payment verification failed" } };
    }

    let order: RazorpayOrder, payment: RazorpayPayment;
    try {
        [order, payment] = await Promise.all([deps.fetchOrder(orderId), deps.fetchPayment(paymentId)]);
    } catch {
        return { status: 502, body: { error: "could not verify payment with provider" } };
    }

    const v = validateOrderPayment(order, payment, args.sessionUserId);
    if (!v.ok) return v.result;

    if (payment.status === "failed") {
        return { status: 402, body: { error: "payment failed", verified: false } };
    }
    if (payment.status === "refunded" || Number(payment.amount_refunded ?? 0) >= v.plan.amountPaise) {
        return { status: 400, body: { error: "payment refunded", verified: false } };
    }
    if (payment.status !== "captured") {
        // authorized/created: pending capture — no grant yet, webhook will fulfil.
        return { status: 202, body: { verified: false, pending: true, credited: false } };
    }

    const res = await grantForOrder(deps, order, v.plan, v.userId, "verify_payment");
    return {
        status: 200,
        body: {
            verified: true, credited: res.applied,
            ...(res.duplicate ? { reason: "already_processed" } : { credits: v.plan.credits }),
        },
    };
}

/** POST /api/razorpay/webhook core. Fail-closed on config/signature. */
export async function handleRazorpayWebhook(
    deps: RazorpayDeps,
    args: { rawBody: string; signature: string | null },
): Promise<CoreResult> {
    if (!deps.webhookSecret) {
        console.error("[RAZORPAY_WEBHOOK] RAZORPAY_WEBHOOK_SECRET not configured");
        return { status: 500, body: { error: "webhook not configured" } };
    }
    if (!args.signature) return { status: 400, body: { error: "missing signature" } };
    const expected = hmacHex(deps.webhookSecret, args.rawBody);
    if (!timingSafeHexEqual(expected, args.signature)) {
        return { status: 400, body: { error: "invalid signature" } };
    }
    let body: Record<string, unknown>;
    try {
        body = JSON.parse(args.rawBody) as Record<string, unknown>;
    } catch {
        return { status: 400, body: { error: "invalid JSON" } };
    }

    const event = String(body.event ?? "");
    const payload = (body.payload ?? {}) as Record<string, { entity?: Record<string, unknown> }>;
    const entity = (k: string) => payload[k]?.entity;

    try {
        if (event === "order.paid" || event === "payment.captured") {
            const orderEnt = entity("order");
            const paymentEnt = entity("payment");
            if (!paymentEnt) return { status: 200, body: { ok: true, ignored: "no payment entity" } };
            const payment = paymentEnt as unknown as RazorpayPayment;
            // payment.captured may lack order entity: fetch authoritative order.
            const order = orderEnt
                ? (orderEnt as unknown as RazorpayOrder)
                : await deps.fetchOrder(payment.order_id);
            const v = validateOrderPayment(order, payment, null);
            if (!v.ok) {
                console.error("[RAZORPAY_WEBHOOK] validation failed", v.result.body);
                return { status: 200, body: { ok: true, ignored: "validation failed" } };
            }
            if (payment.status !== "captured") {
                return { status: 200, body: { ok: true, ignored: `status ${payment.status}` } };
            }
            if (Number(payment.amount_refunded ?? 0) >= v.plan.amountPaise) {
                return { status: 200, body: { ok: true, ignored: "refunded" } };
            }
            const res = await grantForOrder(deps, order, v.plan, v.userId, event);
            return { status: 200, body: { ok: true, credited: res.applied, duplicate: res.duplicate } };
        }

        if (event === "payment.failed") {
            const paymentEnt = entity("payment");
            const orderId = String(paymentEnt?.order_id ?? "unknown");
            await deps.store.claimAndApply({
                provider: "razorpay", eventKey: `failed:${String(paymentEnt?.id ?? orderId)}`,
                eventType: event, userId: null, plan: null,
                amount: typeof paymentEnt?.amount === "number" ? paymentEnt.amount : null,
                currency: typeof paymentEnt?.currency === "string" ? paymentEnt.currency : null,
                status: "failed", testMode: deps.testMode,
            }, { kind: "recordOnly" });
            return { status: 200, body: { ok: true } };
        }

        if (event === "refund.created" || event === "refund.processed" || event === "payment.refunded") {
            const refundEnt = entity("refund");
            const paymentEnt = entity("payment");
            const refundId = String(refundEnt?.id ?? paymentEnt?.id ?? "");
            const paymentId = String(refundEnt?.payment_id ?? paymentEnt?.id ?? "");
            if (!refundId || !paymentId) return { status: 200, body: { ok: true, ignored: "no refund entity" } };
            // Resolve authoritative payment + order to find owner/plan/amount.
            const payment = paymentEnt && paymentEnt.order_id
                ? (paymentEnt as unknown as RazorpayPayment)
                : await deps.fetchPayment(paymentId);
            const order = await deps.fetchOrder(payment.order_id);
            const v = validateOrderPayment(order, { ...payment, amount: order.amount }, null);
            if (!v.ok) return { status: 200, body: { ok: true, ignored: "validation failed" } };
            const refundAmount = Number(refundEnt?.amount ?? payment.amount_refunded ?? 0);
            const fullRefund = refundAmount >= v.plan.amountPaise
                || Number(payment.amount_refunded ?? 0) >= v.plan.amountPaise;
            if (!fullRefund) {
                await deps.store.claimAndApply({
                    provider: "razorpay", eventKey: `refund-partial:${refundId}`,
                    eventType: event, userId: v.userId, plan: v.plan.key,
                    amount: refundAmount, currency: v.plan.currencyInr,
                    status: "partial_refund", testMode: deps.testMode,
                }, { kind: "recordOnly" });
                return { status: 200, body: { ok: true, partial: true } };
            }
            const res = await deps.store.claimAndApply({
                provider: "razorpay", eventKey: `refund:${refundId}`,
                eventType: event, userId: v.userId, plan: v.plan.key,
                amount: refundAmount, currency: v.plan.currencyInr,
                status: "refunded", testMode: deps.testMode,
            }, {
                kind: "revoke", userId: v.userId, creditsToDeduct: v.plan.credits,
                action: `Refund revoked ${v.plan.label} (Razorpay)`,
            });
            return { status: 200, body: { ok: true, revoked: res.applied, duplicate: res.duplicate } };
        }

        if (event === "subscription.halted" || event === "subscription.cancelled") {
            const sub = entity("subscription");
            const notes = (sub?.notes ?? {}) as Record<string, string>;
            const userId = typeof notes.userId === "string" ? notes.userId : null;
            if (!userId) return { status: 200, body: { ok: true, ignored: "no user" } };
            const res = await deps.store.claimAndApply({
                provider: "razorpay",
                eventKey: `subscription:${String(sub?.id ?? "")}:${event}`,
                eventType: event, userId,
                plan: isPlanKey(notes.plan) ? notes.plan : null,
                amount: null, currency: null, status: event, testMode: deps.testMode,
            }, { kind: "setTier", userId, tier: "free" });
            return { status: 200, body: { ok: true, applied: res.applied, duplicate: res.duplicate } };
        }

        return { status: 200, body: { ok: true, ignored: event || "unknown" } };
    } catch (err) {
        console.error("[RAZORPAY_WEBHOOK] processing error", err);
        // 500 so Razorpay retries; claim rolls back with the transaction.
        return { status: 500, body: { error: "processing failed" } };
    }
}
