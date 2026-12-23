import { describe, it, expect, beforeEach } from "vitest";
import crypto from "crypto";
import { getPaddleConfig, PLANS } from "./plans";
import {
    processPaddleWebhook, buildCheckoutPayload, createPortalSession,
    type PaddleDeps, type PaddleEvent,
} from "./paddle";
import type {
    ApplyResult, EntitlementMutation, EntitlementStore, PaymentEventRecord,
} from "./entitlements";
import type { GrantRecord, UserBilling } from "./store";

// ─── Fake transactional store (mirrors payment_events unique claim) ─────────

interface FakeUser extends UserBilling { credits: number }

class FakeStore implements EntitlementStore {
    users = new Map<string, FakeUser>();
    events: PaymentEventRecord[] = [];
    private claimed = new Set<string>();

    addUser(u: Partial<FakeUser> & { id: string }): FakeUser {
        const user: FakeUser = {
            email: `${u.id}@example.com`, tier: "free", credits: 20,
            paddleCustomerId: null, paddleSubscriptionId: null,
            paddleSubscriptionStatus: null, paddleLastEventAt: null, ...u,
        };
        this.users.set(u.id, user);
        return user;
    }

    async claimAndApply(
        event: PaymentEventRecord, mutation: EntitlementMutation,
    ): Promise<ApplyResult> {
        const key = `${event.provider}:${event.eventKey}`;
        if (this.claimed.has(key)) return { applied: false, duplicate: true };
        this.claimed.add(key);
        this.events.push(event);
        if (mutation.kind === "recordOnly") return { applied: true, duplicate: false };
        const user = this.users.get(mutation.userId);
        if (!user) throw new Error("payment user not found");
        const patch = mutation.userPatch ?? {};
        if (mutation.kind === "setTier" && mutation.onlyIfLastEventBefore) {
            if (user.paddleLastEventAt && user.paddleLastEventAt >= mutation.onlyIfLastEventBefore) {
                return { applied: false, duplicate: false, stale: true };
            }
        }
        for (const [k, v] of Object.entries(patch)) {
            (user as unknown as Record<string, unknown>)[k] =
                v instanceof Date ? v.toISOString() : v;
        }
        if (mutation.kind === "grant") {
            user.tier = mutation.tier;
            user.credits += mutation.credits;
        } else if (mutation.kind === "revoke") {
            user.credits = Math.max(0, user.credits - mutation.creditsToDeduct);
            if (mutation.downgradeTier) user.tier = "free";
        } else {
            user.tier = mutation.tier;
        }
        return { applied: true, duplicate: false };
    }

    async getUserBilling(userId: string): Promise<UserBilling | null> {
        return this.users.get(userId) ?? null;
    }

    async findUserByPaddleIds(ids: {
        subscriptionId?: string | null; customerId?: string | null;
    }): Promise<UserBilling | null> {
        for (const u of this.users.values()) {
            if (ids.subscriptionId && u.paddleSubscriptionId === ids.subscriptionId) return u;
        }
        for (const u of this.users.values()) {
            if (ids.customerId && u.paddleCustomerId === ids.customerId) return u;
        }
        return null;
    }

    async findGrantByTransaction(transactionId: string): Promise<GrantRecord | null> {
        const grant = this.events.find(
            (e) => e.status === "grant" && e.paddleTransactionId === transactionId,
        );
        if (!grant || !grant.userId || !grant.plan) return null;
        const refunded = this.events
            .filter((e) => (e.status === "refund" || e.status === "chargeback")
                && e.paddleTransactionId === transactionId)
            .reduce((s, e) => s + (e.amount ?? 0), 0);
        return {
            userId: grant.userId, plan: grant.plan, amount: grant.amount,
            currency: grant.currency, creditsGranted: PLANS[grant.plan].credits,
            amountAlreadyRefunded: refunded,
        };
    }
}

// ─── Fixtures ────────────────────────────────────────────────────────────────

const SECRET = "pdl_ntfset_test_secret";
const NOW = Date.parse("2026-12-23T12:00:00Z");
const ENV = {
    PADDLE_ENV: "sandbox",
    NEXT_PUBLIC_PADDLE_CLIENT_TOKEN: "test_client_token",
    PADDLE_API_KEY: "pdl_sdbx_test_key",
    PADDLE_WEBHOOK_SECRET: SECRET,
    PADDLE_PRICE_LITE: "pri_lite",
    PADDLE_PRICE_PRO: "pri_pro",
    PADDLE_PRICE_LIFETIME: "pri_lifetime",
};

let store: FakeStore;
let deps: PaddleDeps;
let eventSeq = 0;

function sign(rawBody: string, secret = SECRET, tsSeconds = NOW / 1000): string {
    const h1 = crypto.createHmac("sha256", secret).update(`${tsSeconds}:${rawBody}`).digest("hex");
    return `ts=${tsSeconds};h1=${h1}`;
}

async function deliver(event: Partial<PaddleEvent> & { event_type: string; data: PaddleEvent["data"] }) {
    const full: PaddleEvent = {
        event_id: `evt_${++eventSeq}`,
        occurred_at: "2026-12-23T12:00:00Z",
        ...event,
    } as PaddleEvent;
    const raw = JSON.stringify(full);
    return processPaddleWebhook(deps, raw, sign(raw));
}

function txnCompleted(over: Partial<PaddleEvent["data"]> = {}, occurredAt?: string) {
    return deliver({
        event_type: "transaction.completed",
        ...(occurredAt ? { occurred_at: occurredAt } : {}),
        data: {
            id: "txn_1", status: "completed", customer_id: "ctm_1",
            subscription_id: "sub_1",
            custom_data: { user_id: "user-1", plan: "pro" },
            items: [{ price: { id: "pri_pro" }, quantity: 1 }],
            details: { totals: { total: "1500", currency_code: "USD" } },
            ...over,
        },
    });
}

function subscriptionEvent(
    type: string, status: string, occurredAt: string,
    over: Partial<PaddleEvent["data"]> = {},
) {
    return deliver({
        event_type: type, occurred_at: occurredAt,
        data: {
            id: "sub_1", status, customer_id: "ctm_1",
            custom_data: { user_id: "user-1", plan: "pro" },
            items: [{ price: { id: "pri_pro" }, quantity: 1 }],
            current_billing_period: {
                starts_at: "2026-12-23T12:00:00Z", ends_at: "2027-01-23T12:00:00Z",
            },
            ...over,
        },
    });
}

function adjustment(action: string, total: string, txnId = "txn_1", status = "approved") {
    return deliver({
        event_type: "adjustment.created",
        data: {
            id: `adj_${++eventSeq}`, action, status,
            transaction_id: txnId, customer_id: "ctm_1", subscription_id: "sub_1",
            totals: { total, currency_code: "USD" },
        },
    });
}

beforeEach(() => {
    store = new FakeStore();
    store.addUser({ id: "user-1" });
    const config = getPaddleConfig(ENV, { requireWebhook: true, requireApiKey: true })!;
    deps = {
        store, config,
        getUserBilling: (id) => store.getUserBilling(id),
        findUserByPaddleIds: (ids) => store.findUserByPaddleIds(ids),
        findGrantByTransaction: (id) => store.findGrantByTransaction(id),
        now: () => NOW,
    };
});

// ─── Config ──────────────────────────────────────────────────────────────────

describe("paddle config (fail closed)", () => {
    it("accepts a complete sandbox config", () => {
        const c = getPaddleConfig(ENV);
        expect(c?.environment).toBe("sandbox");
        expect(c?.testMode).toBe(true);
    });
    it("defaults to sandbox and rejects live tokens there", () => {
        const { PADDLE_ENV: _omit, ...rest } = ENV;
        expect(getPaddleConfig(rest)?.environment).toBe("sandbox");
        expect(getPaddleConfig({ ...rest, NEXT_PUBLIC_PADDLE_CLIENT_TOKEN: "live_x" })).toBeNull();
    });
    it("rejects missing price IDs, bad prefixes and mixed environments", () => {
        expect(getPaddleConfig({ ...ENV, PADDLE_PRICE_PRO: "" })).toBeNull();
        expect(getPaddleConfig({ ...ENV, PADDLE_PRICE_PRO: "price_123" })).toBeNull();
        expect(getPaddleConfig({ ...ENV, PADDLE_API_KEY: "pdl_live_x" })).toBeNull();
        expect(getPaddleConfig({ ...ENV, PADDLE_ENV: "production" })).toBeNull();
        expect(getPaddleConfig({ ...ENV, PADDLE_WEBHOOK_SECRET: "" }, { requireWebhook: true })).toBeNull();
    });
    it("checkout payload is server-authoritative", () => {
        const c = getPaddleConfig(ENV)!;
        const p = buildCheckoutPayload(c, { id: "user-1", email: "a@b.c" }, "pro");
        expect(p?.priceId).toBe("pri_pro");
        expect(p?.customData).toEqual({ user_id: "user-1", plan: "pro" });
        expect(p?.environment).toBe("sandbox");
        expect(buildCheckoutPayload(c, { id: "user-1", email: "a@b.c" }, "enterprise")).toBeNull();
    });
});

// ─── Signature ───────────────────────────────────────────────────────────────

describe("webhook signature", () => {
    it("rejects invalid signature and stale timestamp", async () => {
        const raw = JSON.stringify({ event_id: "evt_x", event_type: "transaction.completed", occurred_at: "2026-12-23T12:00:00Z", data: {} });
        expect((await processPaddleWebhook(deps, raw, sign(raw, "wrong"))).status).toBe(401);
        expect((await processPaddleWebhook(deps, raw, sign(raw, SECRET, NOW / 1000 - 60))).status).toBe(401);
        expect((await processPaddleWebhook(deps, raw, null)).status).toBe(400);
    });
    it("fails closed without webhook secret", async () => {
        deps = { ...deps, config: { ...deps.config, webhookSecret: "" } };
        expect((await processPaddleWebhook(deps, "{}", "ts=1;h1=abc")).status).toBe(500);
    });
});

// ─── Grants ──────────────────────────────────────────────────────────────────

describe("transaction.completed grants", () => {
    it("new subscription: grants credits, tier and Paddle ids", async () => {
        const r = await txnCompleted();
        expect(r.body.granted).toBe(true);
        const u = store.users.get("user-1")!;
        expect(u.credits).toBe(520);
        expect(u.tier).toBe("pro");
        expect(u.paddleCustomerId).toBe("ctm_1");
        expect(u.paddleSubscriptionId).toBe("sub_1");
    });

    it("one-time lifetime purchase grants 5000 without subscription", async () => {
        const r = await txnCompleted({
            id: "txn_life", subscription_id: null,
            custom_data: { user_id: "user-1", plan: "lifetime" },
            items: [{ price: { id: "pri_lifetime" }, quantity: 1 }],
            details: { totals: { total: "9900", currency_code: "USD" } },
        });
        expect(r.body.granted).toBe(true);
        expect(store.users.get("user-1")!.credits).toBe(5020);
        expect(store.users.get("user-1")!.tier).toBe("lifetime");
    });

    it("renewal grants exactly once per paid period (new transaction)", async () => {
        await txnCompleted();
        // Renewal transaction has no custom_data; resolved via subscription id.
        const r = await txnCompleted({ id: "txn_2", custom_data: null }, "2027-01-23T12:00:00Z");
        expect(r.body.granted).toBe(true);
        expect(store.users.get("user-1")!.credits).toBe(1020);
    });

    it("duplicate delivery grants once", async () => {
        await txnCompleted();
        const dup = await txnCompleted();
        expect(dup.body.duplicate).toBe(true);
        expect(store.users.get("user-1")!.credits).toBe(520);
    });

    it("concurrent delivery grants once", async () => {
        const results = await Promise.all([txnCompleted(), txnCompleted(), txnCompleted()]);
        expect(results.filter((r) => r.body.granted).length).toBe(1);
        expect(store.users.get("user-1")!.credits).toBe(520);
    });

    it("wrong price ID never grants", async () => {
        const r = await txnCompleted({ items: [{ price: { id: "pri_evil" }, quantity: 1 }] });
        expect(r.body.granted).toBe(false);
        expect(store.users.get("user-1")!.credits).toBe(20);
    });

    it("unknown user never grants", async () => {
        const r = await txnCompleted({ custom_data: { user_id: "ghost", plan: "pro" } });
        expect(r.body.granted).toBe(false);
    });

    it("customer mismatch never grants", async () => {
        store.addUser({ id: "user-2", paddleCustomerId: "ctm_1" });
        const r = await txnCompleted();
        expect(r.body.granted).toBe(false);
        expect(store.users.get("user-1")!.credits).toBe(20);
        expect(store.users.get("user-2")!.credits).toBe(20);
    });

    it("failed payment records without granting", async () => {
        const r = await deliver({
            event_type: "transaction.payment_failed",
            data: {
                id: "txn_fail", status: "past_due", customer_id: "ctm_1",
                subscription_id: "sub_1", custom_data: { user_id: "user-1", plan: "pro" },
                items: [{ price: { id: "pri_pro" }, quantity: 1 }],
                details: { totals: { total: "1500", currency_code: "USD" } },
            },
        });
        expect(r.body.granted).toBe(false);
        expect(store.users.get("user-1")!.credits).toBe(20);
    });
});

// ─── Subscription lifecycle + ordering ───────────────────────────────────────

describe("subscription lifecycle", () => {
    it("cancellation keeps tier until period end, expiry downgrades", async () => {
        await txnCompleted();
        await subscriptionEvent("subscription.updated", "active", "2026-12-24T12:00:00Z", {
            scheduled_change: { action: "cancel", effective_at: "2027-01-23T12:00:00Z" },
        });
        expect(store.users.get("user-1")!.tier).toBe("pro");
        await subscriptionEvent("subscription.canceled", "canceled", "2027-01-23T12:00:01Z", {
            canceled_at: "2027-01-23T12:00:00Z",
            current_billing_period: { starts_at: "2026-12-23T12:00:00Z", ends_at: "2027-01-23T12:00:00Z" },
        });
        expect(store.users.get("user-1")!.tier).toBe("free");
        expect(store.users.get("user-1")!.paddleSubscriptionStatus).toBe("canceled");
    });

    it("past_due keeps tier, recovery payment grants and reactivates", async () => {
        await txnCompleted();
        await subscriptionEvent("subscription.past_due", "past_due", "2027-01-24T12:00:00Z");
        expect(store.users.get("user-1")!.tier).toBe("pro");
        const r = await txnCompleted({ id: "txn_recovery", custom_data: null }, "2027-01-25T12:00:00Z");
        expect(r.body.granted).toBe(true);
        await subscriptionEvent("subscription.updated", "active", "2027-01-25T12:01:00Z");
        expect(store.users.get("user-1")!.paddleSubscriptionStatus).toBe("active");
        expect(store.users.get("user-1")!.credits).toBe(1020);
    });

    it("out-of-order stale event cannot downgrade newer state", async () => {
        await txnCompleted();
        await subscriptionEvent("subscription.updated", "active", "2027-02-01T12:00:00Z");
        const stale = await subscriptionEvent("subscription.canceled", "canceled", "2027-01-01T12:00:00Z", {
            canceled_at: "2027-01-01T12:00:00Z",
        });
        expect(stale.body.stale).toBe(true);
        expect(store.users.get("user-1")!.tier).toBe("pro");
        expect(store.users.get("user-1")!.paddleSubscriptionStatus).toBe("active");
    });

    it("paused downgrades, resumed restores tier without credits", async () => {
        await txnCompleted();
        await subscriptionEvent("subscription.paused", "paused", "2027-01-10T12:00:00Z");
        expect(store.users.get("user-1")!.tier).toBe("free");
        await subscriptionEvent("subscription.resumed", "active", "2027-02-10T12:00:00Z");
        expect(store.users.get("user-1")!.tier).toBe("pro");
        expect(store.users.get("user-1")!.credits).toBe(520);
    });
});

// ─── Refunds ─────────────────────────────────────────────────────────────────

describe("refunds and chargebacks", () => {
    it("full refund revokes that purchase and downgrades", async () => {
        await txnCompleted();
        const r = await adjustment("refund", "1500");
        expect(r.body.applied).toBe(true);
        expect(store.users.get("user-1")!.credits).toBe(20);
        expect(store.users.get("user-1")!.tier).toBe("free");
    });

    it("partial refund deducts proportionally, keeps tier", async () => {
        await txnCompleted();
        await adjustment("refund", "750"); // half of $15 -> half of 500 credits
        expect(store.users.get("user-1")!.credits).toBe(270);
        expect(store.users.get("user-1")!.tier).toBe("pro");
        await adjustment("refund", "750"); // remainder -> full
        expect(store.users.get("user-1")!.credits).toBe(20);
        expect(store.users.get("user-1")!.tier).toBe("free");
    });

    it("refund cannot revoke an unrelated purchase", async () => {
        await txnCompleted();
        await txnCompleted({
            id: "txn_life", subscription_id: null,
            custom_data: { user_id: "user-1", plan: "lifetime" },
            items: [{ price: { id: "pri_lifetime" }, quantity: 1 }],
            details: { totals: { total: "9900", currency_code: "USD" } },
        });
        expect(store.users.get("user-1")!.credits).toBe(5520);
        await adjustment("refund", "1500", "txn_1");
        expect(store.users.get("user-1")!.credits).toBe(5020);
    });

    it("duplicate adjustment deducts once; unknown transaction is recorded only", async () => {
        await txnCompleted();
        const event = {
            event_type: "adjustment.created",
            data: {
                id: "adj_dup", action: "refund", status: "approved",
                transaction_id: "txn_1", totals: { total: "1500", currency_code: "USD" },
            },
        };
        const raw = JSON.stringify({ event_id: "evt_adj_dup", occurred_at: "2026-12-23T12:00:00Z", ...event });
        await processPaddleWebhook(deps, raw, sign(raw));
        const dup = await processPaddleWebhook(deps, raw, sign(raw));
        expect(dup.body.duplicate).toBe(true);
        expect(store.users.get("user-1")!.credits).toBe(20);

        const orphan = await adjustment("refund", "1500", "txn_unknown");
        expect(orphan.body.applied).toBe(false);
    });

    it("chargeback revokes in full", async () => {
        await txnCompleted();
        await adjustment("chargeback", "1500");
        expect(store.users.get("user-1")!.credits).toBe(20);
        expect(store.users.get("user-1")!.tier).toBe("free");
    });
});

// ─── Portal ──────────────────────────────────────────────────────────────────

describe("customer portal", () => {
    it("mints a session against the sandbox API", async () => {
        const config = getPaddleConfig(ENV, { requireApiKey: true })!;
        let seenUrl = "";
        const fetchFn = (async (url: string) => {
            seenUrl = url;
            return {
                ok: true,
                json: async () => ({ data: { urls: { general: { overview: "https://portal.example/x" } } } }),
            };
        }) as unknown as typeof fetch;
        const url = await createPortalSession(config, "ctm_1", ["sub_1"], fetchFn);
        expect(url).toBe("https://portal.example/x");
        expect(seenUrl).toContain("sandbox-api.paddle.com/customers/ctm_1/portal-sessions");
    });
    it("fails closed without API key", async () => {
        const config = { ...getPaddleConfig(ENV)!, apiKey: "" };
        expect(await createPortalSession(config, "ctm_1", [])).toBeNull();
    });
});
