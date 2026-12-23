// Central entitlement activation/revocation (Paddle only).
//
// Every grant/revoke is claimed through the payment_events table's unique
// (provider, event_key) constraint inside the same DB transaction as the
// user mutation, so concurrent webhook delivery grants exactly once.
// Historical rows for retired providers stay in the table untouched.
// The store is dependency-injected so core logic is testable without a DB.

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
    /** Paddle transaction id this event belongs to, when applicable. */
    paddleTransactionId?: string | null;
    /** Provider occurred_at (ISO), for out-of-order protection/audit. */
    occurredAt?: string | null;
}

export type UserPatch = Record<string, string | Date | null>;

export type EntitlementMutation =
    | {
          kind: "grant";
          userId: string;
          credits: number;
          tier: Tier;
          action: string;
          userPatch?: UserPatch;
      }
    | {
          kind: "revoke";
          userId: string;
          /** Credits to deduct (floored at 0 balance). */
          creditsToDeduct: number;
          /** Downgrade tier to free (full refund/chargeback of the active purchase). */
          downgradeTier?: boolean;
          action: string;
          userPatch?: UserPatch;
      }
    | {
          kind: "setTier";
          userId: string;
          tier: Tier;
          action?: string;
          userPatch?: UserPatch;
          /**
           * Out-of-order guard: apply only if the user's stored
           * paddle_last_event_at is null or before this ISO timestamp.
           */
          onlyIfLastEventBefore?: string;
      }
    | { kind: "recordOnly" };

export interface ApplyResult {
    applied: boolean;
    duplicate: boolean;
    /** True when the occurred_at guard rejected a stale subscription event. */
    stale?: boolean;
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
    if (!/^[0-9a-f]+$/i.test(provided) || provided.length !== expectedHex.length) return false;
    let diff = 0;
    const a = expectedHex.toLowerCase();
    const b = provided.toLowerCase();
    for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return diff === 0;
}
