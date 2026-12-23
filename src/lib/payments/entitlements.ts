// Purchase-specific entitlements + secure checkout intents (Paddle only).
//
// Security model:
// - Browser custom_data is NOT an ownership claim. Checkout carries only
//   an opaque single-use intent token; user/plan/price resolve from the
//   stored intent and it is consumed atomically with the grant.
// - Entitlements are tracked per purchase/subscription. users.tier is a
//   cache of the recomputed effective tier, so refunding one purchase
//   never revokes unrelated access. Legacy tiers with no entitlement
//   rows are grandfathered (never recomputed away).
// - Every side effect is claimed through payment_events' unique
//   (provider, event_key) in the same DB transaction as the mutation.
// The store is dependency-injected so core logic is testable without a DB;
// the drizzle store and the test fake share the pure helpers below.

import crypto from "crypto";
import type { PlanKey, Tier } from "./plans";

export type Provider = "paddle";

export interface PaymentEventRecord {
    provider: Provider;
    eventKey: string;
    eventType: string;
    userId: string | null;
    plan: PlanKey | null;
    amount: number | null;
    currency: string | null;
    status: string;
    testMode: boolean;
    paddleTransactionId?: string | null;
    entitlementId?: string | null;
    occurredAt?: string | null;
}

// ─── Checkout intents ────────────────────────────────────────────────────────

export const CHECKOUT_INTENT_TTL_MS = 30 * 60 * 1000;

export function newCheckoutIntentToken(): string {
    return crypto.randomBytes(32).toString("base64url");
}

export function hashCheckoutIntentToken(token: string): string {
    return crypto.createHash("sha256").update(token).digest("hex");
}

export interface CheckoutIntentRecord {
    userId: string;
    plan: PlanKey;
    priceId: string;
    expiresAt: string;
    consumedAt: string | null;
}

export type IntentRejection =
    | "intent_unknown" | "intent_expired" | "intent_reused" | "intent_mismatch";

// ─── Entitlements ────────────────────────────────────────────────────────────

export type EntitlementStatus =
    | "active" | "canceled_pending" | "expired" | "paused"
    | "past_due" | "refunded" | "chargeback";

export interface EntitlementRecord {
    id?: string;
    userId: string;
    source: "paddle_subscription" | "paddle_one_time" | "legacy";
    plan: PlanKey;
    tier: PlanKey;
    paddleSubscriptionId: string | null;
    paddleTransactionId: string | null;
    status: EntitlementStatus;
    currentPeriodEndsAt: string | null;
    creditsGranted: number;
    creditsRevoked: number;
    lastEventAt: string | null;
}

const TIER_RANK: Record<Tier, number> = { free: 0, lite: 1, pro: 2, lifetime: 3 };

/**
 * Effective tier from entitlements (including a preserved source='legacy'
 * row). Returns null when the user has no entitlement rows at all —
 * caller must keep the current tier instead of downgrading.
 */
export function computeEffectiveTier(
    rows: Pick<EntitlementRecord, "tier" | "status" | "currentPeriodEndsAt">[],
    nowMs: number = Date.now(),
): Tier | null {
    if (rows.length === 0) return null;
    let best: Tier = "free";
    for (const r of rows) {
        const entitled =
            r.status === "active" || r.status === "past_due" ||
            (r.status === "canceled_pending" &&
                (!r.currentPeriodEndsAt ||
                    new Date(r.currentPeriodEndsAt).getTime() > nowMs));
        if (entitled && TIER_RANK[r.tier] > TIER_RANK[best]) best = r.tier;
    }
    return best;
}

/**
 * Credits to deduct for a refund/chargeback, proportional to the money
 * returned and cumulative-capped at the credits granted for that
 * transaction, so duplicate/concurrent adjustments deduct once.
 */
export function creditsToDeductForAdjustment(args: {
    creditsGranted: number;
    grantAmount: number | null;
    amountAlreadyRefunded: number;
    refundedNow: number;
}): { credits: number; cumulativeRefunded: number; full: boolean } {
    const { creditsGranted, grantAmount, amountAlreadyRefunded, refundedNow } = args;
    if (!grantAmount || grantAmount <= 0) {
        return { credits: creditsGranted, cumulativeRefunded: refundedNow, full: true };
    }
    const cumulative = Math.min(grantAmount, amountAlreadyRefunded + refundedNow);
    const target = Math.round((creditsGranted * cumulative) / grantAmount);
    const already = Math.round(
        (creditsGranted * Math.min(amountAlreadyRefunded, grantAmount)) / grantAmount,
    );
    return {
        credits: Math.max(0, Math.min(creditsGranted, target - already)),
        cumulativeRefunded: cumulative,
        full: cumulative >= grantAmount,
    };
}

// ─── Store contract (atomic compound operations) ────────────────────────────

export interface GrantArgs {
    event: PaymentEventRecord;
    userId: string;
    plan: PlanKey;
    credits: number;
    amount: number | null;
    currency: string | null;
    transactionId: string;
    subscriptionId: string | null;
    customerId: string | null;
    intentTokenHash: string | null;
    intentPriceId: string | null;
    occurredAt: string;
    periodEndsAt: string | null;
    action: string;
}

export interface GrantResult {
    applied: boolean;
    duplicate: boolean;
    intentRejection?: IntentRejection;
    pendingAdjustmentsApplied: number;
    staleSync?: boolean;
}

export interface SubscriptionSyncArgs {
    event: PaymentEventRecord;
    userId: string;
    plan: PlanKey | null;
    subscriptionId: string;
    customerId: string | null;
    status: EntitlementStatus;
    periodEndsAt: string | null;
    occurredAt: string;
}

export interface AdjustmentArgs {
    event: PaymentEventRecord;
    adjustmentId: string;
    action: "refund" | "chargeback" | "chargeback_reverse";
    transactionId: string;
    amount: number | null;
    currency: string | null;
    occurredAt: string;
}

export interface AdjustmentResult {
    applied: boolean;
    duplicate: boolean;
    pending: boolean;
    manualReview: boolean;
    creditsDelta: number;
}

export interface PaymentStore {
    createCheckoutIntent(args: {
        tokenHash: string; userId: string; plan: PlanKey;
        priceId: string; expiresAt: Date;
    }): Promise<void>;
    getCheckoutIntent(tokenHash: string): Promise<CheckoutIntentRecord | null>;
    recordEvent(event: PaymentEventRecord): Promise<{ applied: boolean; duplicate: boolean }>;
    grantTransaction(args: GrantArgs): Promise<GrantResult>;
    syncSubscription(args: SubscriptionSyncArgs): Promise<{
        applied: boolean; duplicate: boolean; stale: boolean;
    }>;
    applyAdjustment(args: AdjustmentArgs): Promise<AdjustmentResult>;
}

/** Timing-safe hex HMAC comparison (rejects malformed/short signatures). */
export function timingSafeHexEqual(expectedHex: string, provided: string): boolean {
    if (!/^[0-9a-f]+$/i.test(provided) || provided.length !== expectedHex.length) return false;
    let diff = 0;
    const a = expectedHex.toLowerCase();
    const b = provided.toLowerCase();
    for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return diff === 0;
}
