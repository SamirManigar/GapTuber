// Drizzle-backed PaymentStore. Every operation claims its payment_event
// and mutates entitlements/users in ONE transaction; unique constraints
// (event_key, intent token_hash, entitlement subscription/transaction,
// pending adjustment_id) + row locks make concurrent delivery safe.

import { and, asc, eq, sql } from "drizzle-orm";
import { db } from "@/db";
import {
    users, creditHistory, paymentEvents,
    checkoutIntents, entitlements, pendingAdjustments,
} from "@/db/schema";
import {
    computeEffectiveTier, creditsToDeductForAdjustment,
    type AdjustmentArgs, type AdjustmentResult, type CheckoutIntentRecord,
    type EntitlementStatus, type GrantArgs, type GrantResult,
    type PaymentEventRecord, type PaymentStore, type SubscriptionSyncArgs,
} from "./entitlements";
import { PLANS, isPlanKey, type PlanKey } from "./plans";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function claimEvent(tx: Tx, event: PaymentEventRecord): Promise<boolean> {
    const claimed = await tx.insert(paymentEvents).values({
        provider: event.provider,
        eventKey: event.eventKey,
        eventType: event.eventType,
        userId: event.userId,
        plan: event.plan,
        amount: event.amount,
        currency: event.currency,
        status: event.status,
        testMode: event.testMode,
        paddleTransactionId: event.paddleTransactionId ?? null,
        entitlementId: event.entitlementId ?? null,
        occurredAt: event.occurredAt ? new Date(event.occurredAt) : null,
    }).onConflictDoNothing({
        target: [paymentEvents.provider, paymentEvents.eventKey],
    }).returning({ id: paymentEvents.id });
    return claimed.length > 0;
}

/** Recompute users.tier cache from entitlements; legacy tier grandfathered. */
async function recomputeTier(tx: Tx, userId: string): Promise<void> {
    const rows = await tx.select({
        tier: entitlements.tier, status: entitlements.status,
        currentPeriodEndsAt: entitlements.currentPeriodEndsAt,
    }).from(entitlements).where(eq(entitlements.userId, userId));
    const effective = computeEffectiveTier(rows.map((r) => ({
        tier: r.tier as PlanKey,
        status: r.status as EntitlementStatus,
        currentPeriodEndsAt: r.currentPeriodEndsAt?.toISOString() ?? null,
    })));
    if (effective === null) return; // no entitlements: keep legacy tier
    await tx.update(users).set({ tier: effective }).where(eq(users.id, userId));
}

/**
 * Preserve a pre-Paddle non-free tier as an explicit legacy entitlement.
 * Called inside the transaction that creates the user's FIRST entitlement
 * row (caller holds the user row lock): if users.tier is a paid plan and
 * the user has no entitlement rows yet, snapshot that tier as
 * source='legacy', active, no Paddle ids, 0 credits. It is never mutated
 * by Paddle events and survives until an owner-approved customer
 * transition policy removes it. Idempotent via the partial unique index
 * entitlements_legacy_user_unique + onConflictDoNothing.
 */
async function ensureLegacyEntitlement(
    tx: Tx, user: { id: string; tier: string },
): Promise<void> {
    if (!isPlanKey(user.tier)) return; // free / unknown: nothing to preserve
    const existing = await tx.select({ id: entitlements.id }).from(entitlements)
        .where(eq(entitlements.userId, user.id)).limit(1);
    if (existing.length > 0) return; // not first purchase; tier already tracked
    await tx.insert(entitlements).values({
        userId: user.id, source: "legacy",
        plan: user.tier, tier: user.tier, status: "active",
        creditsGranted: 0, creditsRevoked: 0,
    }).onConflictDoNothing();
}

/**
 * Deterministically resolve the entitlement an adjustment belongs to:
 * grant payment_event (by paddle_transaction_id) -> its entitlement_id.
 * Exact transaction-id match on the entitlement is the only fallback
 * (pre-linkage rows). Anything else is ambiguous: return "manual_review"
 * rather than picking an arbitrary same-plan subscription.
 */
async function resolveAdjustmentEntitlement(
    tx: Tx, grant: { userId: string; entitlementId: string | null },
    transactionId: string,
) {
    if (grant.entitlementId) {
        const rows = await tx.select().from(entitlements)
            .where(eq(entitlements.id, grant.entitlementId))
            .limit(1).for("update");
        const ent = rows[0];
        return ent && ent.userId === grant.userId ? ent : "manual_review" as const;
    }
    const byTxn = await tx.select().from(entitlements)
        .where(eq(entitlements.paddleTransactionId, transactionId))
        .for("update");
    if (byTxn.length === 1 && byTxn[0].userId === grant.userId) return byTxn[0];
    return "manual_review" as const;
}

/**
 * Apply a refund/chargeback/reversal against its original grant, inside
 * an open transaction. Returns null when the grant is not recorded yet
 * (caller parks it as pending). Caller must have claimed the event.
 */
async function applyAdjustmentInTx(
    tx: Tx, args: AdjustmentArgs,
): Promise<{ creditsDelta: number; manualReview: boolean } | null> {
    const rows = await tx.select().from(paymentEvents)
        .where(and(
            eq(paymentEvents.provider, "paddle"),
            eq(paymentEvents.paddleTransactionId, args.transactionId),
        ));
    const grant = rows.find((r) => r.status === "grant" && r.userId && r.plan);
    if (!grant || !grant.userId || !isPlanKey(grant.plan)) return null;
    const plan = PLANS[grant.plan];
    const resolved = await resolveAdjustmentEntitlement(
        tx, { userId: grant.userId, entitlementId: grant.entitlementId },
        args.transactionId,
    );
    if (resolved === "manual_review") {
        // Grant exists but its purchase cannot be uniquely identified:
        // park for manual review, deduct nothing, ack.
        await tx.insert(pendingAdjustments).values({
            adjustmentId: args.adjustmentId,
            transactionId: args.transactionId,
            action: args.action,
            amount: args.amount, currency: args.currency,
            occurredAt: new Date(args.occurredAt),
            status: "manual_review",
        }).onConflictDoNothing({ target: pendingAdjustments.adjustmentId });
        return { creditsDelta: 0, manualReview: true };
    }
    const entitlement = resolved;

    const money = (statuses: string[]) => rows
        .filter((r) => statuses.includes(r.status))
        .reduce((s, r) => s + (r.amount ?? 0), 0);
    const refundedBefore = money(["refund", "chargeback"]);
    const reversedBefore = money(["chargeback_reverse"]);
    const netBefore = Math.max(0, refundedBefore - reversedBefore);
    const grantAmount = grant.amount && grant.amount > 0 ? grant.amount : null;

    let creditsDelta = 0;
    let newStatus: EntitlementStatus | null = null;

    if (args.action === "chargeback_reverse") {
        const chargebackMoney = money(["chargeback"]);
        if (chargebackMoney <= 0) {
            // No original chargeback recorded: manual review, no restore.
            await tx.insert(pendingAdjustments).values({
                adjustmentId: args.adjustmentId,
                transactionId: args.transactionId,
                action: args.action,
                amount: args.amount, currency: args.currency,
                occurredAt: new Date(args.occurredAt),
                status: "manual_review",
            }).onConflictDoNothing({ target: pendingAdjustments.adjustmentId });
            return { creditsDelta: 0, manualReview: true };
        }
        const restoreMoney = Math.min(
            args.amount ?? chargebackMoney,
            Math.max(0, chargebackMoney - reversedBefore),
        );
        const netAfter = Math.max(0, netBefore - restoreMoney);
        const targetBefore = creditsToDeductForAdjustment({
            creditsGranted: plan.credits, grantAmount,
            amountAlreadyRefunded: 0, refundedNow: netBefore,
        }).credits;
        const targetAfter = creditsToDeductForAdjustment({
            creditsGranted: plan.credits, grantAmount,
            amountAlreadyRefunded: 0, refundedNow: netAfter,
        }).credits;
        creditsDelta = Math.max(0, targetBefore - targetAfter);
        if (entitlement?.status === "chargeback") newStatus = "active";
    } else {
        const refundedNow = args.action === "chargeback"
            ? (grantAmount ?? args.amount ?? 0)
            : (args.amount ?? 0);
        const { credits, full } = creditsToDeductForAdjustment({
            creditsGranted: plan.credits, grantAmount,
            amountAlreadyRefunded: netBefore, refundedNow,
        });
        creditsDelta = -credits;
        if (args.action === "chargeback") newStatus = "chargeback";
        else if (full && entitlement?.source === "paddle_one_time") newStatus = "refunded";
        // Subscription full-period refund: subscription events govern
        // status; credits are revoked here, tier recomputed from rows.
    }

    if (creditsDelta !== 0) {
        await tx.update(users).set({
            credits: creditsDelta > 0
                ? sql`${users.credits} + ${creditsDelta}`
                : sql`GREATEST(${users.credits} + ${creditsDelta}, 0)`,
        }).where(eq(users.id, grant.userId));
        await tx.insert(creditHistory).values({
            userId: grant.userId, amount: creditsDelta,
            action: `${args.action === "refund" ? "Refund"
                : args.action === "chargeback" ? "Chargeback"
                : "Chargeback reversal"}: ${plan.label} (Paddle)`,
        });
    }
    if (entitlement) {
        const occurred = new Date(args.occurredAt);
        const stale = entitlement.lastEventAt !== null &&
            entitlement.lastEventAt.getTime() > occurred.getTime();
        await tx.update(entitlements).set({
            creditsRevoked: Math.max(0, entitlement.creditsRevoked - creditsDelta),
            // Stale adjustments still move credits exactly once, but must
            // not overwrite newer entitlement status.
            ...(newStatus && !stale ? { status: newStatus } : {}),
            lastEventAt: stale ? entitlement.lastEventAt : occurred,
            updatedAt: new Date(),
        }).where(eq(entitlements.id, entitlement.id));
    }
    await recomputeTier(tx, grant.userId);
    return { creditsDelta, manualReview: false };
}

export const drizzlePaymentStore: PaymentStore = {
    async createCheckoutIntent(args) {
        await db.insert(checkoutIntents).values({
            tokenHash: args.tokenHash, userId: args.userId,
            plan: args.plan, priceId: args.priceId, expiresAt: args.expiresAt,
        });
    },

    async getCheckoutIntent(tokenHash) {
        const rows = await db.select().from(checkoutIntents)
            .where(eq(checkoutIntents.tokenHash, tokenHash)).limit(1);
        const r = rows[0];
        if (!r || !isPlanKey(r.plan)) return null;
        return {
            userId: r.userId, plan: r.plan, priceId: r.priceId,
            expiresAt: r.expiresAt.toISOString(),
            consumedAt: r.consumedAt?.toISOString() ?? null,
        } satisfies CheckoutIntentRecord;
    },

    async recordEvent(event) {
        return db.transaction(async (tx) => {
            const applied = await claimEvent(tx, event);
            return { applied, duplicate: !applied };
        });
    },

    async grantTransaction(args: GrantArgs): Promise<GrantResult> {
        return db.transaction(async (tx) => {
            const claimedFirst = await claimEvent(tx, args.event);
            if (!claimedFirst) {
                return { applied: false, duplicate: true, pendingAdjustmentsApplied: 0 };
            }
            // Intent validation + consumption, atomic with the grant.
            if (args.intentTokenHash) {
                const rows = await tx.select().from(checkoutIntents)
                    .where(eq(checkoutIntents.tokenHash, args.intentTokenHash))
                    .limit(1).for("update");
                const intent = rows[0];
                const rejection = !intent ? "intent_unknown" as const
                    : intent.consumedAt ? "intent_reused" as const
                    : intent.expiresAt.getTime() <= Date.now() ? "intent_expired" as const
                    : intent.userId !== args.userId || intent.plan !== args.plan ||
                        intent.priceId !== args.intentPriceId
                        ? "intent_mismatch" as const
                        : null;
                if (rejection) {
                    await tx.update(paymentEvents).set({
                        status: `rejected_${rejection}`,
                        userId: intent?.userId ?? null,
                    }).where(and(
                        eq(paymentEvents.provider, args.event.provider),
                        eq(paymentEvents.eventKey, args.event.eventKey),
                    ));
                    return {
                        applied: false, duplicate: false,
                        intentRejection: rejection, pendingAdjustmentsApplied: 0,
                    };
                }
                const consumed = await tx.update(checkoutIntents).set({
                    consumedAt: new Date(),
                    paddleTransactionId: args.transactionId,
                }).where(and(
                    eq(checkoutIntents.id, intent.id),
                    sql`${checkoutIntents.consumedAt} IS NULL`,
                )).returning({ id: checkoutIntents.id });
                if (consumed.length === 0) {
                    return {
                        applied: false, duplicate: true,
                        intentRejection: "intent_reused" as const,
                        pendingAdjustmentsApplied: 0,
                    };
                }
            }

            const occurred = new Date(args.occurredAt);
            const userRows = await tx.select().from(users)
                .where(eq(users.id, args.userId)).limit(1).for("update");
            const user = userRows[0];
            if (!user) throw new Error("payment user not found");
            const staleSync = user.paddleLastEventAt !== null &&
                user.paddleLastEventAt.getTime() > occurred.getTime();

            await tx.update(users).set({
                credits: sql`${users.credits} + ${args.credits}`,
                // Stale transaction: credits still land exactly once, but
                // newer subscription sync state is never overwritten.
                ...(!staleSync && args.customerId
                    ? { paddleCustomerId: args.customerId } : {}),
                ...(!staleSync && args.subscriptionId ? {
                    paddleSubscriptionId: args.subscriptionId,
                    paddleSubscriptionStatus: "active",
                    paddleLastEventAt: occurred,
                    ...(args.periodEndsAt
                        ? { paddleCurrentPeriodEndsAt: new Date(args.periodEndsAt) }
                        : {}),
                } : {}),
            }).where(eq(users.id, args.userId));
            await tx.insert(creditHistory).values({
                userId: args.userId, amount: args.credits, action: args.action,
            });

            // Preserve any pre-Paddle paid tier before the first
            // entitlement row makes recompute authoritative.
            await ensureLegacyEntitlement(tx, user);

            // Upsert purchase-specific entitlement.
            const existing = args.subscriptionId
                ? (await tx.select().from(entitlements)
                    .where(eq(entitlements.paddleSubscriptionId, args.subscriptionId))
                    .limit(1).for("update"))[0]
                : (await tx.select().from(entitlements)
                    .where(eq(entitlements.paddleTransactionId, args.transactionId))
                    .limit(1).for("update"))[0];
            let entitlementId: string;
            if (existing) {
                entitlementId = existing.id;
                const staleEnt = existing.lastEventAt !== null &&
                    existing.lastEventAt.getTime() > occurred.getTime();
                await tx.update(entitlements).set({
                    creditsGranted: existing.creditsGranted + args.credits,
                    paddleTransactionId: args.transactionId,
                    ...(!staleEnt ? {
                        status: "active", plan: args.plan,
                        tier: PLANS[args.plan].tier,
                        lastEventAt: occurred,
                        ...(args.periodEndsAt
                            ? { currentPeriodEndsAt: new Date(args.periodEndsAt) }
                            : {}),
                    } : {}),
                    updatedAt: new Date(),
                }).where(eq(entitlements.id, existing.id));
            } else {
                const inserted = await tx.insert(entitlements).values({
                    userId: args.userId,
                    source: args.subscriptionId
                        ? "paddle_subscription" : "paddle_one_time",
                    plan: args.plan, tier: PLANS[args.plan].tier,
                    paddleSubscriptionId: args.subscriptionId,
                    paddleTransactionId: args.transactionId,
                    status: "active",
                    currentPeriodEndsAt: args.periodEndsAt
                        ? new Date(args.periodEndsAt) : null,
                    creditsGranted: args.credits,
                    lastEventAt: occurred,
                }).returning({ id: entitlements.id });
                entitlementId = inserted[0].id;
            }
            // Deterministic grant -> entitlement linkage for adjustments.
            await tx.update(paymentEvents).set({ entitlementId }).where(and(
                eq(paymentEvents.provider, args.event.provider),
                eq(paymentEvents.eventKey, args.event.eventKey),
            ));
            await recomputeTier(tx, args.userId);

            // Drain adjustments that arrived before this grant.
            const pending = await tx.select().from(pendingAdjustments)
                .where(and(
                    eq(pendingAdjustments.transactionId, args.transactionId),
                    eq(pendingAdjustments.status, "pending"),
                )).orderBy(asc(pendingAdjustments.occurredAt)).for("update");
            let appliedCount = 0;
            for (const p of pending) {
                const adjArgs: AdjustmentArgs = {
                    event: {
                        ...args.event,
                        eventKey: `adj:${p.adjustmentId}:applied`,
                        eventType: "adjustment.applied_from_pending",
                        status: p.action,
                        amount: p.amount, currency: p.currency,
                        occurredAt: p.occurredAt?.toISOString() ?? args.occurredAt,
                    },
                    adjustmentId: p.adjustmentId,
                    action: p.action as AdjustmentArgs["action"],
                    transactionId: p.transactionId,
                    amount: p.amount, currency: p.currency,
                    occurredAt: p.occurredAt?.toISOString() ?? args.occurredAt,
                };
                const res = await applyAdjustmentInTx(tx, adjArgs);
                await claimEvent(tx, adjArgs.event);
                await tx.update(pendingAdjustments).set({
                    status: res?.manualReview ? "manual_review" : "applied",
                    appliedAt: new Date(),
                }).where(eq(pendingAdjustments.id, p.id));
                appliedCount++;
            }

            return {
                applied: true, duplicate: false,
                pendingAdjustmentsApplied: appliedCount, staleSync,
            };
        });
    },

    async syncSubscription(args: SubscriptionSyncArgs) {
        return db.transaction(async (tx) => {
            const claimed = await claimEvent(tx, args.event);
            if (!claimed) return { applied: false, duplicate: true, stale: false };
            const occurred = new Date(args.occurredAt);
            const existing = (await tx.select().from(entitlements)
                .where(eq(entitlements.paddleSubscriptionId, args.subscriptionId))
                .limit(1).for("update"))[0];
            if (existing?.lastEventAt &&
                existing.lastEventAt.getTime() > occurred.getTime()) {
                return { applied: false, duplicate: false, stale: true };
            }
            const userRowsEarly = await tx.select().from(users)
                .where(eq(users.id, args.userId)).limit(1).for("update");
            if (!existing && args.plan && userRowsEarly[0]) {
                await ensureLegacyEntitlement(tx, userRowsEarly[0]);
            }
            if (existing) {
                await tx.update(entitlements).set({
                    status: args.status,
                    ...(args.plan ? { plan: args.plan, tier: PLANS[args.plan].tier } : {}),
                    ...(args.periodEndsAt
                        ? { currentPeriodEndsAt: new Date(args.periodEndsAt) } : {}),
                    lastEventAt: occurred, updatedAt: new Date(),
                }).where(eq(entitlements.id, existing.id));
            } else if (args.plan) {
                await tx.insert(entitlements).values({
                    userId: args.userId, source: "paddle_subscription",
                    plan: args.plan, tier: PLANS[args.plan].tier,
                    paddleSubscriptionId: args.subscriptionId,
                    status: args.status,
                    currentPeriodEndsAt: args.periodEndsAt
                        ? new Date(args.periodEndsAt) : null,
                    lastEventAt: occurred,
                });
            }
            const userRows = await tx.select().from(users)
                .where(eq(users.id, args.userId)).limit(1).for("update");
            const user = userRows[0];
            if (user && (!user.paddleLastEventAt ||
                user.paddleLastEventAt.getTime() <= occurred.getTime())) {
                await tx.update(users).set({
                    paddleSubscriptionId: args.subscriptionId,
                    paddleSubscriptionStatus: args.status,
                    paddleLastEventAt: occurred,
                    ...(args.customerId ? { paddleCustomerId: args.customerId } : {}),
                    ...(args.periodEndsAt
                        ? { paddleCurrentPeriodEndsAt: new Date(args.periodEndsAt) }
                        : {}),
                }).where(eq(users.id, args.userId));
            }
            await recomputeTier(tx, args.userId);
            return { applied: true, duplicate: false, stale: false };
        });
    },

    async applyAdjustment(args: AdjustmentArgs): Promise<AdjustmentResult> {
        return db.transaction(async (tx) => {
            const existing = await tx.select({ id: paymentEvents.id })
                .from(paymentEvents).where(and(
                    eq(paymentEvents.provider, args.event.provider),
                    eq(paymentEvents.eventKey, args.event.eventKey),
                )).limit(1);
            if (existing.length > 0) {
                return {
                    applied: false, duplicate: true, pending: false,
                    manualReview: false, creditsDelta: 0,
                };
            }
            const res = await applyAdjustmentInTx(tx, args);
            const claimed = await claimEvent(tx, args.event);
            if (!claimed) throw new Error("concurrent duplicate adjustment");
            if (res === null) {
                // Original grant not recorded yet: park, ack, apply on grant.
                // Mark the claimed event pending so refund money math does
                // not count it until the applied event lands at grant time.
                await tx.update(paymentEvents).set({ status: "pending_adjustment" })
                    .where(and(
                        eq(paymentEvents.provider, args.event.provider),
                        eq(paymentEvents.eventKey, args.event.eventKey),
                    ));
                await tx.insert(pendingAdjustments).values({
                    adjustmentId: args.adjustmentId,
                    transactionId: args.transactionId,
                    action: args.action,
                    amount: args.amount, currency: args.currency,
                    occurredAt: new Date(args.occurredAt),
                    status: "pending",
                }).onConflictDoNothing({ target: pendingAdjustments.adjustmentId });
                return {
                    applied: false, duplicate: false, pending: true,
                    manualReview: false, creditsDelta: 0,
                };
            }
            return {
                applied: true, duplicate: false, pending: false,
                manualReview: res.manualReview, creditsDelta: res.creditsDelta,
            };
        });
    },
};

// ─── Lookups (injected into webhook core) ────────────────────────────────────

export interface UserBilling {
    id: string;
    email: string;
    tier: string;
    paddleCustomerId: string | null;
    paddleSubscriptionId: string | null;
    paddleSubscriptionStatus: string | null;
    paddleLastEventAt: string | null;
}

export async function getUserBilling(userId: string): Promise<UserBilling | null> {
    const rows = await db.select({
        id: users.id, email: users.email, tier: users.tier,
        paddleCustomerId: users.paddleCustomerId,
        paddleSubscriptionId: users.paddleSubscriptionId,
        paddleSubscriptionStatus: users.paddleSubscriptionStatus,
        paddleLastEventAt: users.paddleLastEventAt,
    }).from(users).where(eq(users.id, userId)).limit(1);
    const row = rows[0];
    if (!row) return null;
    return { ...row, paddleLastEventAt: row.paddleLastEventAt?.toISOString() ?? null };
}

export async function findUserByPaddleIds(ids: {
    subscriptionId?: string | null;
    customerId?: string | null;
}): Promise<UserBilling | null> {
    if (ids.subscriptionId) {
        const rows = await db.select({ id: users.id }).from(users)
            .where(eq(users.paddleSubscriptionId, ids.subscriptionId)).limit(1);
        if (rows[0]) return getUserBilling(rows[0].id);
        const ent = await db.select({ userId: entitlements.userId }).from(entitlements)
            .where(eq(entitlements.paddleSubscriptionId, ids.subscriptionId)).limit(1);
        if (ent[0]) return getUserBilling(ent[0].userId);
    }
    if (ids.customerId) {
        const rows = await db.select({ id: users.id }).from(users)
            .where(eq(users.paddleCustomerId, ids.customerId)).limit(1);
        if (rows[0]) return getUserBilling(rows[0].id);
    }
    return null;
}
