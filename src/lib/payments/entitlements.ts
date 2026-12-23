// Central entitlement activation/revocation.
//
// Every grant/revoke is claimed through the payment_events table's unique
// (provider, event_key) constraint inside the same DB transaction as the
// user mutation, so concurrent verify+webhook delivery grants exactly once.
// The store is dependency-injected so core logic is testable without a DB.

import type { PlanKey, Tier } from "./plans";

export type Provider = "razorpay" | "lemonsqueezy";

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
}

export type EntitlementMutation =
    | {
          kind: "grant";
          userId: string;
          credits: number;
          tier: Tier;
          action: string;
          userPatch?: Record<string, string | null>;
      }
    | {
          kind: "revoke";
          userId: string;
          /** Credits to deduct (floored at 0 balance). */
          creditsToDeduct: number;
          action: string;
          userPatch?: Record<string, string | null>;
      }
    | {
          kind: "setTier";
          userId: string;
          tier: Tier;
          action?: string;
          userPatch?: Record<string, string | null>;
      }
    | { kind: "recordOnly" };

export interface ApplyResult {
    applied: boolean;
    duplicate: boolean;
}

export interface EntitlementStore {
    /**
     * Atomically claim the event and apply the mutation.
     * Duplicate (provider,eventKey) => { applied:false, duplicate:true }
     * and NO mutation. Throws (rolling back the claim) on failure, so a
     * provider retry can succeed later.
     */
    claimAndApply(event: PaymentEventRecord, mutation: EntitlementMutation): Promise<ApplyResult>;
}

/** Timing-safe hex HMAC comparison (rejects malformed/short signatures). */
export function timingSafeHexEqual(expectedHex: string, provided: string): boolean {
    // Implemented without node:crypto import cycles; callers pass hex digests.
    if (!/^[0-9a-f]+$/i.test(provided) || provided.length !== expectedHex.length) return false;
    let diff = 0;
    const a = expectedHex.toLowerCase();
    const b = provided.toLowerCase();
    for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return diff === 0;
}
