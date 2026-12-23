// Drizzle-backed EntitlementStore. Claim + mutation in one transaction;
// the unique (provider, event_key) index makes concurrent duplicates safe.

import { and, eq, isNull, lt, or, sql } from "drizzle-orm";
import { db } from "@/db";
import { users, creditHistory, paymentEvents } from "@/db/schema";
import type {
    ApplyResult, EntitlementMutation, EntitlementStore, PaymentEventRecord, UserPatch,
} from "./entitlements";
import { PLANS, isPlanKey } from "./plans";

const PATCHABLE = new Set([
    "paddleCustomerId", "paddleSubscriptionId", "paddleSubscriptionStatus",
    "paddleCurrentPeriodEndsAt", "paddleLastEventAt",
]);

function sanitizePatch(patch?: UserPatch) {
    if (!patch) return {};
    const out: Record<string, string | Date | null> = {};
    for (const [k, v] of Object.entries(patch)) {
        if (PATCHABLE.has(k) && (v === null || typeof v === "string" || v instanceof Date)) {
            out[k] = v;
        }
    }
    return out;
}

export const drizzleEntitlementStore: EntitlementStore = {
    async claimAndApply(
        event: PaymentEventRecord,
        mutation: EntitlementMutation,
    ): Promise<ApplyResult> {
        return db.transaction(async (tx) => {
            const claimed = await tx
                .insert(paymentEvents)
                .values({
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
                    occurredAt: event.occurredAt ? new Date(event.occurredAt) : null,
                })
                .onConflictDoNothing({
                    target: [paymentEvents.provider, paymentEvents.eventKey],
                })
                .returning({ id: paymentEvents.id });

            if (claimed.length === 0) return { applied: false, duplicate: true };
            if (mutation.kind === "recordOnly") return { applied: true, duplicate: false };

            const patch = sanitizePatch(mutation.userPatch);

            if (mutation.kind === "grant") {
                const updated = await tx.update(users).set({
                    tier: mutation.tier,
                    credits: sql`${users.credits} + ${mutation.credits}`,
                    ...patch,
                }).where(eq(users.id, mutation.userId)).returning({ id: users.id });
                if (updated.length === 0) throw new Error("payment user not found");
                await tx.insert(creditHistory).values({
                    userId: mutation.userId, amount: mutation.credits, action: mutation.action,
                });
            } else if (mutation.kind === "revoke") {
                const updated = await tx.update(users).set({
                    ...(mutation.downgradeTier ? { tier: "free" } : {}),
                    credits: sql`GREATEST(${users.credits} - ${mutation.creditsToDeduct}, 0)`,
                    ...patch,
                }).where(eq(users.id, mutation.userId)).returning({ id: users.id });
                if (updated.length === 0) throw new Error("payment user not found");
                if (mutation.creditsToDeduct > 0) {
                    await tx.insert(creditHistory).values({
                        userId: mutation.userId,
                        amount: -mutation.creditsToDeduct,
                        action: mutation.action,
                    });
                }
            } else {
                const guard = mutation.onlyIfLastEventBefore
                    ? or(
                          isNull(users.paddleLastEventAt),
                          lt(users.paddleLastEventAt, new Date(mutation.onlyIfLastEventBefore)),
                      )
                    : undefined;
                const updated = await tx.update(users).set({
                    tier: mutation.tier, ...patch,
                }).where(
                    guard ? and(eq(users.id, mutation.userId), guard) : eq(users.id, mutation.userId),
                ).returning({ id: users.id });
                if (updated.length === 0) {
                    // Either the user is gone (error, retry) or a newer
                    // subscription event already applied (stale, ack).
                    const existing = await tx.select({ id: users.id }).from(users)
                        .where(eq(users.id, mutation.userId)).limit(1);
                    if (existing.length === 0) throw new Error("payment user not found");
                    return { applied: false, duplicate: false, stale: true };
                }
                if (mutation.action) {
                    await tx.insert(creditHistory).values({
                        userId: mutation.userId, amount: 0, action: mutation.action,
                    });
                }
            }
            return { applied: true, duplicate: false };
        });
    },
};

// ─── Paddle lookups (used by the webhook core, injected for tests) ───────────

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
    return {
        ...row,
        paddleLastEventAt: row.paddleLastEventAt?.toISOString() ?? null,
    };
}

export async function findUserByPaddleIds(ids: {
    subscriptionId?: string | null;
    customerId?: string | null;
}): Promise<UserBilling | null> {
    if (ids.subscriptionId) {
        const rows = await db.select({ id: users.id }).from(users)
            .where(eq(users.paddleSubscriptionId, ids.subscriptionId)).limit(1);
        if (rows[0]) return getUserBilling(rows[0].id);
    }
    if (ids.customerId) {
        const rows = await db.select({ id: users.id }).from(users)
            .where(eq(users.paddleCustomerId, ids.customerId)).limit(1);
        if (rows[0]) return getUserBilling(rows[0].id);
    }
    return null;
}

export interface GrantRecord {
    userId: string;
    plan: string;
    amount: number | null;
    currency: string | null;
    creditsGranted: number;
    /** Total money already refunded/charged back for this transaction. */
    amountAlreadyRefunded: number;
}

/** Original grant for a Paddle transaction, plus refunds already applied. */
export async function findGrantByTransaction(
    transactionId: string,
): Promise<GrantRecord | null> {
    const rows = await db.select().from(paymentEvents)
        .where(and(
            eq(paymentEvents.provider, "paddle"),
            eq(paymentEvents.paddleTransactionId, transactionId),
        ));
    const grant = rows.find((r) => r.status === "grant" && r.userId && r.plan);
    if (!grant || !grant.userId || !isPlanKey(grant.plan)) return null;
    const deducted = rows
        .filter((r) => r.status === "refund" || r.status === "chargeback")
        .reduce((sum, r) => sum + (r.amount ?? 0), 0);
    return {
        userId: grant.userId,
        plan: grant.plan,
        amount: grant.amount,
        currency: grant.currency,
        creditsGranted: PLANS[grant.plan].credits,
        amountAlreadyRefunded: deducted,
    };
}
