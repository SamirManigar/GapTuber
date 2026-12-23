// Drizzle-backed EntitlementStore. Claim + mutation in one transaction;
// the unique (provider, event_key) index makes concurrent duplicates safe.

import { eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { users, creditHistory, paymentEvents } from "@/db/schema";
import type {
    ApplyResult, EntitlementMutation, EntitlementStore, PaymentEventRecord,
} from "./entitlements";

const PATCHABLE = new Set([
    "razorpayOrderId", "razorpayCustomerId", "razorpaySubscriptionId",
    "lsCustomerId", "lsSubscriptionId", "lsOrderId",
]);

function sanitizePatch(patch?: Record<string, string | null>) {
    if (!patch) return {};
    const out: Record<string, string | null> = {};
    for (const [k, v] of Object.entries(patch)) {
        if (PATCHABLE.has(k) && (v === null || typeof v === "string")) out[k] = v;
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
                    tier: "free",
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
                const updated = await tx.update(users).set({
                    tier: mutation.tier, ...patch,
                }).where(eq(users.id, mutation.userId)).returning({ id: users.id });
                if (updated.length === 0) throw new Error("payment user not found");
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
