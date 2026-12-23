import { describe, it, expect, beforeEach } from "vitest";
import crypto from "crypto";
import {
    getRazorpayConfig, getLemonSqueezyConfig, PLANS,
} from "./plans";
import type {
    EntitlementStore, EntitlementMutation, PaymentEventRecord,
} from "./entitlements";
import {
    verifyRazorpayPayment, handleRazorpayWebhook,
    type RazorpayDeps, type RazorpayOrder, type RazorpayPayment,
} from "./razorpay";
import { handleLemonSqueezyWebhook, type LemonSqueezyDeps } from "./lemonsqueezy";

// ── In-memory store simulating the DB unique constraint + transaction ──────
class MemoryStore implements EntitlementStore {
    users = new Map<string, { tier: string; credits: number }>();
    events: PaymentEventRecord[] = [];
    private claimed = new Set<string>();
    constructor() {
        this.users.set("user-1", { tier: "free", credits: 20 });
        this.users.set("user-2", { tier: "free", credits: 20 });
    }
    async claimAndApply(event: PaymentEventRecord, mutation: EntitlementMutation) {
        const key = `${event.provider}:${event.eventKey}`;
        // Synchronous check-and-set = atomic claim, like the unique index.
        if (this.claimed.has(key)) return { applied: false, duplicate: true };
        this.claimed.add(key);
        this.events.push(event);
        if (mutation.kind === "recordOnly") return { applied: true, duplicate: false };
        const user = this.users.get(mutation.userId);
        if (!user) throw new Error("payment user not found");
        if (mutation.kind === "grant") {
            user.tier = mutation.tier;
            user.credits += mutation.credits;
        } else if (mutation.kind === "revoke") {
            user.tier = "free";
            user.credits = Math.max(user.credits - mutation.creditsToDeduct, 0);
        } else {
            user.tier = mutation.tier;
        }
        return { applied: true, duplicate: false };
    }
}

const KEY_SECRET = "test_key_secret";
const WEBHOOK_SECRET = "test_webhook_secret";
const hmac = (secret: string, payload: string) =>
    crypto.createHmac("sha256", secret).update(payload).digest("hex");

function rzpOrder(over: Partial<RazorpayOrder> = {}): RazorpayOrder {
    return {
        id: "order_1", amount: PLANS.lite.amountPaise, currency: "INR",
        status: "paid", notes: { userId: "user-1", plan: "lite" }, ...over,
    };
}
function rzpPayment(over: Partial<RazorpayPayment> = {}): RazorpayPayment {
    return {
        id: "pay_1", order_id: "order_1", amount: PLANS.lite.amountPaise,
        currency: "INR", status: "captured", amount_refunded: 0, ...over,
    };
}
function rzpDeps(store: MemoryStore, order = rzpOrder(), payment = rzpPayment()): RazorpayDeps {
    return {
        store, keySecret: KEY_SECRET, webhookSecret: WEBHOOK_SECRET, testMode: true,
        fetchOrder: async () => order,
        fetchPayment: async () => payment,
    };
}
const verifyArgs = (over: Record<string, unknown> = {}) => ({
    sessionUserId: "user-1", orderId: "order_1", paymentId: "pay_1",
    signature: hmac(KEY_SECRET, "order_1|pay_1"), ...over,
});
const rzpWebhook = (deps: RazorpayDeps, body: unknown, secret = WEBHOOK_SECRET) => {
    const raw = JSON.stringify(body);
    return handleRazorpayWebhook(deps, { rawBody: raw, signature: hmac(secret, raw) });
};
const orderPaidBody = (order = rzpOrder(), payment = rzpPayment()) => ({
    event: "order.paid",
    payload: { order: { entity: order }, payment: { entity: payment } },
});

describe("Razorpay verify-payment", () => {
    let store: MemoryStore;
    beforeEach(() => { store = new MemoryStore(); });

    it("valid payment grants plan credits/tier once", async () => {
        const res = await verifyRazorpayPayment(rzpDeps(store), verifyArgs());
        expect(res.status).toBe(200);
        expect(res.body.credited).toBe(true);
        expect(store.users.get("user-1")).toEqual({ tier: "lite", credits: 120 });
    });

    it("client plan tampering is ignored (pay lite, claim lifetime)", async () => {
        const res = await verifyRazorpayPayment(
            rzpDeps(store), verifyArgs({ clientPlan: "lifetime" }));
        expect(res.status).toBe(200);
        expect(store.users.get("user-1")).toEqual({ tier: "lite", credits: 120 });
    });

    it("invalid signature rejected, no grant", async () => {
        const res = await verifyRazorpayPayment(
            rzpDeps(store), verifyArgs({ signature: "0".repeat(64) }));
        expect(res.status).toBe(400);
        expect(store.users.get("user-1")!.credits).toBe(20);
    });

    it("wrong amount rejected", async () => {
        const deps = rzpDeps(store, rzpOrder(), rzpPayment({ amount: 100 }));
        const res = await verifyRazorpayPayment(deps, verifyArgs());
        expect(res.status).toBe(400);
        expect(store.users.get("user-1")!.tier).toBe("free");
    });

    it("wrong currency rejected", async () => {
        const deps = rzpDeps(store, rzpOrder({ currency: "USD" }), rzpPayment({ currency: "USD" }));
        const res = await verifyRazorpayPayment(deps, verifyArgs());
        expect(res.status).toBe(400);
        expect(store.users.get("user-1")!.credits).toBe(20);
    });

    it("wrong user / order ownership rejected", async () => {
        const res = await verifyRazorpayPayment(
            rzpDeps(store), verifyArgs({ sessionUserId: "user-2" }));
        expect(res.status).toBe(403);
        expect(store.users.get("user-2")!.credits).toBe(20);
    });

    it("failed payment: 402, no grant", async () => {
        const deps = rzpDeps(store, rzpOrder(), rzpPayment({ status: "failed" }));
        const res = await verifyRazorpayPayment(deps, verifyArgs());
        expect(res.status).toBe(402);
        expect(store.users.get("user-1")!.credits).toBe(20);
    });

    it("authorized (pending capture): 202, no grant", async () => {
        const deps = rzpDeps(store, rzpOrder(), rzpPayment({ status: "authorized" }));
        const res = await verifyRazorpayPayment(deps, verifyArgs());
        expect(res.status).toBe(202);
        expect(store.users.get("user-1")!.credits).toBe(20);
    });

    it("duplicate verify + webhook race grants exactly once (concurrent)", async () => {
        const deps = rzpDeps(store);
        const results = await Promise.all([
            verifyRazorpayPayment(deps, verifyArgs()),
            rzpWebhook(deps, orderPaidBody()),
            verifyRazorpayPayment(deps, verifyArgs()),
        ]);
        expect(results.every((r) => r.status === 200)).toBe(true);
        expect(store.users.get("user-1")).toEqual({ tier: "lite", credits: 120 });
    });
});

describe("Razorpay webhook", () => {
    let store: MemoryStore;
    beforeEach(() => { store = new MemoryStore(); });

    it("missing webhook secret fails closed (500, never success)", async () => {
        const deps = { ...rzpDeps(store), webhookSecret: "" };
        const raw = JSON.stringify(orderPaidBody());
        const res = await handleRazorpayWebhook(deps, { rawBody: raw, signature: "x" });
        expect(res.status).toBe(500);
        expect(store.users.get("user-1")!.credits).toBe(20);
    });

    it("invalid signature rejected 400", async () => {
        const res = await rzpWebhook(rzpDeps(store), orderPaidBody(), "wrong_secret");
        expect(res.status).toBe(400);
        expect(store.users.get("user-1")!.credits).toBe(20);
    });

    it("duplicate webhook grants once", async () => {
        const deps = rzpDeps(store);
        await rzpWebhook(deps, orderPaidBody());
        const second = await rzpWebhook(deps, orderPaidBody());
        expect(second.body.duplicate).toBe(true);
        expect(store.users.get("user-1")!.credits).toBe(120);
    });

    it("webhook cannot activate a different plan than purchased (amount mismatch)", async () => {
        const order = rzpOrder({ notes: { userId: "user-1", plan: "lifetime" } });
        const res = await rzpWebhook(rzpDeps(store), orderPaidBody(order));
        expect(res.body.credited).toBeUndefined();
        expect(store.users.get("user-1")!.tier).toBe("free");
    });

    it("full refund revokes tier and credits, idempotently", async () => {
        const deps = rzpDeps(store);
        await rzpWebhook(deps, orderPaidBody());
        expect(store.users.get("user-1")).toEqual({ tier: "lite", credits: 120 });
        const refundBody = {
            event: "refund.processed",
            payload: {
                refund: { entity: { id: "rfnd_1", payment_id: "pay_1", amount: PLANS.lite.amountPaise } },
                payment: { entity: rzpPayment({ amount_refunded: PLANS.lite.amountPaise }) },
            },
        };
        const r1 = await rzpWebhook(deps, refundBody);
        const r2 = await rzpWebhook(deps, refundBody);
        expect(r1.body.revoked).toBe(true);
        expect(r2.body.duplicate).toBe(true);
        expect(store.users.get("user-1")).toEqual({ tier: "free", credits: 20 });
    });

    it("payment.failed recorded, no grant", async () => {
        const res = await rzpWebhook(rzpDeps(store), {
            event: "payment.failed",
            payload: { payment: { entity: rzpPayment({ status: "failed" }) } },
        });
        expect(res.status).toBe(200);
        expect(store.users.get("user-1")!.credits).toBe(20);
        expect(store.events[0].status).toBe("failed");
    });
});

// ── Lemon Squeezy ────────────────────────────────────────────────────────────
const LS_ENV = {
    LEMONSQUEEZY_API_KEY: "test_api_key",
    LEMONSQUEEZY_STORE_ID: "123",
    LEMONSQUEEZY_WEBHOOK_SECRET: "ls_webhook_secret",
    LEMONSQUEEZY_LITE_VARIANT_ID: "11",
    LEMONSQUEEZY_PRO_VARIANT_ID: "22",
    LEMONSQUEEZY_LIFETIME_VARIANT_ID: "33",
    LEMONSQUEEZY_TEST_MODE: "true",
};
function lsDeps(store: MemoryStore, env = LS_ENV): LemonSqueezyDeps {
    const config = getLemonSqueezyConfig(env, { requireWebhook: true });
    if (!config) throw new Error("test config invalid");
    return { store, config, env, now: () => new Date("2026-12-23T00:00:00Z") };
}
function lsBody(eventName: string, attrs: Record<string, unknown> = {},
                custom: Record<string, string> = { user_id: "user-1", plan: "pro" },
                id = "sub_1") {
    return {
        meta: { event_name: eventName, custom_data: custom },
        data: {
            id,
            attributes: {
                store_id: 123, variant_id: 22, customer_id: 99,
                status: "active", test_mode: true, total: 1500, currency: "USD",
                ...attrs,
            },
        },
    };
}
const lsWebhook = (deps: LemonSqueezyDeps, body: unknown, secret = "ls_webhook_secret") => {
    const raw = JSON.stringify(body);
    return handleLemonSqueezyWebhook(deps, { rawBody: raw, signature: hmac(secret, raw) });
};

describe("Lemon Squeezy webhook", () => {
    let store: MemoryStore;
    beforeEach(() => { store = new MemoryStore(); });

    it("subscription_created grants pro once; exact duplicate dedupes", async () => {
        const deps = lsDeps(store);
        const r1 = await lsWebhook(deps, lsBody("subscription_created"));
        const r2 = await lsWebhook(deps, lsBody("subscription_created"));
        expect(r1.body.credited).toBe(true);
        expect(r2.body.duplicate).toBe(true);
        expect(store.users.get("user-1")).toEqual({ tier: "pro", credits: 520 });
    });

    it("concurrent duplicate delivery grants once", async () => {
        const deps = lsDeps(store);
        await Promise.all([
            lsWebhook(deps, lsBody("subscription_created")),
            lsWebhook(deps, lsBody("subscription_created")),
        ]);
        expect(store.users.get("user-1")!.credits).toBe(520);
    });

    it("distinct lifecycle events for same subscription are NOT swallowed", async () => {
        const deps = lsDeps(store);
        await lsWebhook(deps, lsBody("subscription_created"));
        const cancel = await lsWebhook(deps, lsBody("subscription_cancelled",
            { status: "cancelled", ends_at: "2026-12-20T00:00:00Z" }));
        expect(cancel.body.downgraded).toBe(true);
        expect(store.users.get("user-1")!.tier).toBe("free");
    });

    it("invalid signature 401, missing signature 401, no grant", async () => {
        const deps = lsDeps(store);
        expect((await lsWebhook(deps, lsBody("subscription_created"), "wrong")).status).toBe(401);
        const raw = JSON.stringify(lsBody("subscription_created"));
        expect((await handleLemonSqueezyWebhook(deps, { rawBody: raw, signature: null })).status).toBe(401);
        expect(store.users.get("user-1")!.credits).toBe(20);
    });

    it("store mismatch and plan/variant mismatch rejected", async () => {
        const deps = lsDeps(store);
        expect((await lsWebhook(deps, lsBody("subscription_created", { store_id: 999 }))).status).toBe(400);
        expect((await lsWebhook(deps, lsBody("subscription_created", {},
            { user_id: "user-1", plan: "lifetime" }))).status).toBe(400);
        expect(store.users.get("user-1")!.tier).toBe("free");
    });

    it("live event rejected when test mode pinned", async () => {
        const res = await lsWebhook(lsDeps(store),
            lsBody("subscription_created", { test_mode: false }));
        expect(res.status).toBe(400);
        expect(store.users.get("user-1")!.credits).toBe(20);
    });

    it("cancellation with future ends_at keeps entitlement; expiry downgrades", async () => {
        const deps = lsDeps(store);
        await lsWebhook(deps, lsBody("subscription_created"));
        const cancel = await lsWebhook(deps, lsBody("subscription_cancelled",
            { status: "cancelled", ends_at: "2027-01-23T00:00:00Z" }));
        expect(cancel.body.downgraded).toBe(false);
        expect(store.users.get("user-1")!.tier).toBe("pro");
        const expire = await lsWebhook(deps, lsBody("subscription_expired", { status: "expired" }));
        expect(expire.body.downgraded).toBe(true);
        expect(store.users.get("user-1")!.tier).toBe("free");
    });

    it("subscription_updated renewal keeps tier, no duplicate credits", async () => {
        const deps = lsDeps(store);
        await lsWebhook(deps, lsBody("subscription_created"));
        await lsWebhook(deps, lsBody("subscription_updated", { renews_at: "2027-01-23" }));
        expect(store.users.get("user-1")).toEqual({ tier: "pro", credits: 520 });
    });

    it("order_created lifetime grants; refund revokes", async () => {
        const deps = lsDeps(store);
        const order = lsBody("order_created",
            { variant_id: undefined, first_order_item: { variant_id: 33 }, total: 9900 },
            { user_id: "user-1", plan: "lifetime" }, "ord_1");
        const r = await lsWebhook(deps, order);
        expect(r.body.credited).toBe(true);
        expect(store.users.get("user-1")).toEqual({ tier: "lifetime", credits: 5020 });
        const refund = lsBody("order_refunded",
            { variant_id: undefined, first_order_item: { variant_id: 33 }, total: 9900 },
            { user_id: "user-1", plan: "lifetime" }, "ord_1");
        const rr = await lsWebhook(deps, refund);
        expect(rr.body.revoked).toBe(true);
        expect(store.users.get("user-1")).toEqual({ tier: "free", credits: 20 });
    });
});

describe("configuration validation", () => {
    it("missing Razorpay env -> null config (fail closed)", () => {
        expect(getRazorpayConfig({})).toBeNull();
        expect(getRazorpayConfig({
            NEXT_PUBLIC_RAZORPAY_KEY_ID: "rzp_test_x",
        })).toBeNull();
        expect(getRazorpayConfig({
            NEXT_PUBLIC_RAZORPAY_KEY_ID: "not_a_key",
            RAZORPAY_KEY_SECRET: "s",
        })).toBeNull();
    });
    it("Razorpay test/live mode from prefix", () => {
        const base = { RAZORPAY_KEY_SECRET: "s", RAZORPAY_WEBHOOK_SECRET: "w" };
        expect(getRazorpayConfig({ ...base, NEXT_PUBLIC_RAZORPAY_KEY_ID: "rzp_test_x" })?.testMode).toBe(true);
        expect(getRazorpayConfig({ ...base, NEXT_PUBLIC_RAZORPAY_KEY_ID: "rzp_live_x" })?.testMode).toBe(false);
        expect(getRazorpayConfig(
            { NEXT_PUBLIC_RAZORPAY_KEY_ID: "rzp_test_x", RAZORPAY_KEY_SECRET: "s" },
            { requireWebhook: true })).toBeNull();
    });
    it("missing Lemon Squeezy env -> null config; webhook secret required", () => {
        expect(getLemonSqueezyConfig({})).toBeNull();
        const noSecret = { ...LS_ENV, LEMONSQUEEZY_WEBHOOK_SECRET: "" };
        expect(getLemonSqueezyConfig(noSecret, { requireWebhook: true })).toBeNull();
        expect(getLemonSqueezyConfig(LS_ENV, { requireWebhook: true })?.testMode).toBe(true);
    });
});
