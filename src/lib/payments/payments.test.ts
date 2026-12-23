import { describe, it, expect, beforeEach } from "vitest";
import crypto from "crypto";
import { getPaddleConfig, PLANS, type PlanKey } from "./plans";
import {
    processPaddleWebhook, buildCheckoutPayload, createPortalSession,
    type PaddleDeps, type PaddleEvent,
} from "./paddle";
import {
    computeEffectiveTier, creditsToDeductForAdjustment,
    hashCheckoutIntentToken,
    type AdjustmentArgs, type CheckoutIntentRecord, type EntitlementRecord,
    type GrantArgs, type PaymentEventRecord, type PaymentStore,
    type SubscriptionSyncArgs,
} from "./entitlements";
import type { UserBilling } from "./store";

// ─── Fake store: mirrors drizzle store semantics, mutex-serialized ──────────

interface FakeUser extends UserBilling { credits: number }
interface FakePending {
    adjustmentId: string; transactionId: string; action: string;
    amount: number | null; currency: string | null;
    occurredAt: string; status: string;
}

class FakeStore implements PaymentStore {
    users = new Map<string, FakeUser>();
    events: PaymentEventRecord[] = [];
    intents = new Map<string, CheckoutIntentRecord & { priceId: string }>();
    entitlements: EntitlementRecord[] = [];
    pending: FakePending[] = [];
    private claimed = new Set<string>();
    private queue: Promise<unknown> = Promise.resolve();

    private lock<T>(fn: () => T): Promise<T> {
        const run = this.queue.then(fn, fn);
        this.queue = run.catch(() => undefined);
        return run;
    }

    addUser(u: Partial<FakeUser> & { id: string }): FakeUser {
        const user: FakeUser = {
            email: `${u.id}@example.com`, tier: "free", credits: 20,
            paddleCustomerId: null, paddleSubscriptionId: null,
            paddleSubscriptionStatus: null, paddleLastEventAt: null, ...u,
        };
        this.users.set(u.id, user);
        return user;
    }

    private claim(event: PaymentEventRecord): boolean {
        const key = `${event.provider}:${event.eventKey}`;
        if (this.claimed.has(key)) return false;
        this.claimed.add(key);
        this.events.push(event);
        return true;
    }

    private entSeq = 0;
    private ensureLegacy(userId: string) {
        const user = this.users.get(userId)!;
        if (!["lite", "pro", "lifetime"].includes(user.tier)) return;
        if (this.entitlements.some((e) => e.userId === userId)) return;
        this.entitlements.push({
            id: `ent_${++this.entSeq}`, userId, source: "legacy",
            plan: user.tier as PlanKey, tier: user.tier as PlanKey,
            paddleSubscriptionId: null, paddleTransactionId: null,
            status: "active", currentPeriodEndsAt: null,
            creditsGranted: 0, creditsRevoked: 0, lastEventAt: null,
        });
    }

    private recompute(userId: string) {
        const rows = this.entitlements.filter((e) => e.userId === userId);
        const effective = computeEffectiveTier(rows, NOW);
        if (effective !== null) this.users.get(userId)!.tier = effective;
    }

    async createCheckoutIntent(args: {
        tokenHash: string; userId: string; plan: PlanKey;
        priceId: string; expiresAt: Date;
    }) {
        this.intents.set(args.tokenHash, {
            userId: args.userId, plan: args.plan, priceId: args.priceId,
            expiresAt: args.expiresAt.toISOString(), consumedAt: null,
        });
    }

    async getCheckoutIntent(tokenHash: string) {
        return this.intents.get(tokenHash) ?? null;
    }

    async recordEvent(event: PaymentEventRecord) {
        return this.lock(() => {
            const applied = this.claim(event);
            return { applied, duplicate: !applied };
        });
    }

    private applyAdjustmentInternal(args: AdjustmentArgs):
        { creditsDelta: number; manualReview: boolean } | null {
        const rows = this.events.filter(
            (e) => e.paddleTransactionId === args.transactionId,
        );
        const grant = rows.find((r) => r.status === "grant" && r.userId && r.plan);
        if (!grant?.userId || !grant.plan) return null;
        const plan = PLANS[grant.plan];
        // Deterministic association only: grant.entitlementId, else exact
        // transaction-id match. Never user+plan (ambiguous same-plan subs).
        let entitlement: EntitlementRecord | undefined;
        if (grant.entitlementId) {
            entitlement = this.entitlements.find(
                (e) => e.id === grant.entitlementId && e.userId === grant.userId,
            );
        } else {
            const byTxn = this.entitlements.filter(
                (e) => e.paddleTransactionId === args.transactionId,
            );
            if (byTxn.length === 1 && byTxn[0].userId === grant.userId) {
                entitlement = byTxn[0];
            }
        }
        if (!entitlement) {
            if (!this.pending.some((p) => p.adjustmentId === args.adjustmentId)) {
                this.pending.push({
                    adjustmentId: args.adjustmentId,
                    transactionId: args.transactionId, action: args.action,
                    amount: args.amount, currency: args.currency,
                    occurredAt: args.occurredAt, status: "manual_review",
                });
            }
            return { creditsDelta: 0, manualReview: true };
        }
        const money = (statuses: string[]) => rows
            .filter((r) => statuses.includes(r.status))
            .reduce((s, r) => s + (r.amount ?? 0), 0);
        const refundedBefore = money(["refund", "chargeback"]);
        const reversedBefore = money(["chargeback_reverse"]);
        const netBefore = Math.max(0, refundedBefore - reversedBefore);
        const grantAmount = grant.amount && grant.amount > 0 ? grant.amount : null;
        let creditsDelta = 0;
        let newStatus: EntitlementRecord["status"] | null = null;

        if (args.action === "chargeback_reverse") {
            const chargebackMoney = money(["chargeback"]);
            if (chargebackMoney <= 0) {
                if (!this.pending.some((p) => p.adjustmentId === args.adjustmentId)) {
                    this.pending.push({
                        adjustmentId: args.adjustmentId,
                        transactionId: args.transactionId, action: args.action,
                        amount: args.amount, currency: args.currency,
                        occurredAt: args.occurredAt, status: "manual_review",
                    });
                }
                return { creditsDelta: 0, manualReview: true };
            }
            const restoreMoney = Math.min(
                args.amount ?? chargebackMoney,
                Math.max(0, chargebackMoney - reversedBefore),
            );
            const netAfter = Math.max(0, netBefore - restoreMoney);
            const target = (net: number) => creditsToDeductForAdjustment({
                creditsGranted: plan.credits, grantAmount,
                amountAlreadyRefunded: 0, refundedNow: net,
            }).credits;
            creditsDelta = Math.max(0, target(netBefore) - target(netAfter));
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
            else if (full && entitlement?.source === "paddle_one_time") {
                newStatus = "refunded";
            }
        }
        const user = this.users.get(grant.userId)!;
        user.credits = Math.max(0, user.credits + creditsDelta);
        if (entitlement) {
            const stale = entitlement.lastEventAt !== null &&
                entitlement.lastEventAt > args.occurredAt;
            entitlement.creditsRevoked = Math.max(
                0, entitlement.creditsRevoked - creditsDelta,
            );
            if (newStatus && !stale) entitlement.status = newStatus;
            if (!stale) entitlement.lastEventAt = args.occurredAt;
        }
        this.recompute(grant.userId);
        return { creditsDelta, manualReview: false };
    }

    async grantTransaction(args: GrantArgs) {
        return this.lock(() => {
            if (!this.claim(args.event)) {
                return { applied: false, duplicate: true, pendingAdjustmentsApplied: 0 };
            }
            if (args.intentTokenHash) {
                const intent = this.intents.get(args.intentTokenHash);
                const rejection = !intent ? "intent_unknown" as const
                    : intent.consumedAt ? "intent_reused" as const
                    : new Date(intent.expiresAt).getTime() <= NOW
                        ? "intent_expired" as const
                        : intent.userId !== args.userId || intent.plan !== args.plan ||
                            intent.priceId !== args.intentPriceId
                            ? "intent_mismatch" as const
                            : null;
                if (rejection) {
                    const ev = this.events.find(
                        (e) => e.eventKey === args.event.eventKey,
                    )!;
                    ev.status = `rejected_${rejection}`;
                    ev.userId = intent?.userId ?? null;
                    return {
                        applied: false, duplicate: false,
                        intentRejection: rejection, pendingAdjustmentsApplied: 0,
                    };
                }
                intent!.consumedAt = new Date(NOW).toISOString();
            }
            const user = this.users.get(args.userId)!;
            const staleSync = user.paddleLastEventAt !== null &&
                user.paddleLastEventAt > args.occurredAt;
            user.credits += args.credits;
            if (!staleSync && args.customerId) user.paddleCustomerId = args.customerId;
            if (!staleSync && args.subscriptionId) {
                user.paddleSubscriptionId = args.subscriptionId;
                user.paddleSubscriptionStatus = "active";
                user.paddleLastEventAt = args.occurredAt;
            }
            this.ensureLegacy(args.userId);
            const existing = args.subscriptionId
                ? this.entitlements.find(
                    (e) => e.paddleSubscriptionId === args.subscriptionId)
                : this.entitlements.find(
                    (e) => e.paddleTransactionId === args.transactionId);
            if (existing) {
                const staleEnt = existing.lastEventAt !== null &&
                    existing.lastEventAt > args.occurredAt;
                existing.creditsGranted += args.credits;
                existing.paddleTransactionId = args.transactionId;
                if (!staleEnt) {
                    existing.status = "active";
                    existing.plan = args.plan;
                    existing.tier = PLANS[args.plan].tier;
                    existing.lastEventAt = args.occurredAt;
                    if (args.periodEndsAt) {
                        existing.currentPeriodEndsAt = args.periodEndsAt;
                    }
                }
            } else {
                this.entitlements.push({
                    id: `ent_${++this.entSeq}`,
                    userId: args.userId,
                    source: args.subscriptionId
                        ? "paddle_subscription" : "paddle_one_time",
                    plan: args.plan, tier: PLANS[args.plan].tier,
                    paddleSubscriptionId: args.subscriptionId,
                    paddleTransactionId: args.transactionId,
                    status: "active", currentPeriodEndsAt: args.periodEndsAt,
                    creditsGranted: args.credits, creditsRevoked: 0,
                    lastEventAt: args.occurredAt,
                });
            }
            const grantEnt = existing ?? this.entitlements[
                this.entitlements.length - 1];
            const grantEv = this.events.find(
                (e) => e.eventKey === args.event.eventKey,
            )!;
            grantEv.entitlementId = grantEnt.id;
            this.recompute(args.userId);
            let appliedCount = 0;
            for (const p of this.pending.filter(
                (x) => x.transactionId === args.transactionId &&
                    x.status === "pending",
            )) {
                const adjArgs: AdjustmentArgs = {
                    event: {
                        ...args.event,
                        eventKey: `adj:${p.adjustmentId}:applied`,
                        eventType: "adjustment.applied_from_pending",
                        status: p.action, amount: p.amount,
                        currency: p.currency, occurredAt: p.occurredAt,
                    },
                    adjustmentId: p.adjustmentId,
                    action: p.action as AdjustmentArgs["action"],
                    transactionId: p.transactionId, amount: p.amount,
                    currency: p.currency, occurredAt: p.occurredAt,
                };
                const res = this.applyAdjustmentInternal(adjArgs);
                this.claim(adjArgs.event);
                p.status = res?.manualReview ? "manual_review" : "applied";
                appliedCount++;
            }
            return {
                applied: true, duplicate: false,
                pendingAdjustmentsApplied: appliedCount, staleSync,
            };
        });
    }

    async syncSubscription(args: SubscriptionSyncArgs) {
        return this.lock(() => {
            if (!this.claim(args.event)) {
                return { applied: false, duplicate: true, stale: false };
            }
            const existing = this.entitlements.find(
                (e) => e.paddleSubscriptionId === args.subscriptionId,
            );
            if (existing?.lastEventAt && existing.lastEventAt > args.occurredAt) {
                return { applied: false, duplicate: false, stale: true };
            }
            if (existing) {
                existing.status = args.status;
                if (args.plan) {
                    existing.plan = args.plan;
                    existing.tier = PLANS[args.plan].tier;
                }
                if (args.periodEndsAt) existing.currentPeriodEndsAt = args.periodEndsAt;
                existing.lastEventAt = args.occurredAt;
            } else if (args.plan) {
                this.ensureLegacy(args.userId);
                this.entitlements.push({
                    id: `ent_${++this.entSeq}`,
                    userId: args.userId, source: "paddle_subscription",
                    plan: args.plan, tier: PLANS[args.plan].tier,
                    paddleSubscriptionId: args.subscriptionId,
                    paddleTransactionId: null, status: args.status,
                    currentPeriodEndsAt: args.periodEndsAt,
                    creditsGranted: 0, creditsRevoked: 0,
                    lastEventAt: args.occurredAt,
                });
            }
            const user = this.users.get(args.userId)!;
            if (!user.paddleLastEventAt || user.paddleLastEventAt <= args.occurredAt) {
                user.paddleSubscriptionId = args.subscriptionId;
                user.paddleSubscriptionStatus = args.status;
                user.paddleLastEventAt = args.occurredAt;
                if (args.customerId) user.paddleCustomerId = args.customerId;
            }
            this.recompute(args.userId);
            return { applied: true, duplicate: false, stale: false };
        });
    }

    async applyAdjustment(args: AdjustmentArgs) {
        return this.lock(() => {
            if (this.claimed.has(`paddle:${args.event.eventKey}`)) {
                return {
                    applied: false, duplicate: true, pending: false,
                    manualReview: false, creditsDelta: 0,
                };
            }
            const res = this.applyAdjustmentInternal(args);
            this.claim(args.event);
            if (res === null) {
                const ev = this.events.find(
                    (e) => e.eventKey === args.event.eventKey,
                )!;
                ev.status = "pending_adjustment";
                if (!this.pending.some((p) => p.adjustmentId === args.adjustmentId)) {
                    this.pending.push({
                        adjustmentId: args.adjustmentId,
                        transactionId: args.transactionId, action: args.action,
                        amount: args.amount, currency: args.currency,
                        occurredAt: args.occurredAt, status: "pending",
                    });
                }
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
    }

    async getUserBilling(userId: string) {
        return this.users.get(userId) ?? null;
    }

    async findUserByPaddleIds(ids: {
        subscriptionId?: string | null; customerId?: string | null;
    }) {
        for (const u of this.users.values()) {
            if (ids.subscriptionId && u.paddleSubscriptionId === ids.subscriptionId) return u;
        }
        const ent = this.entitlements.find(
            (e) => ids.subscriptionId && e.paddleSubscriptionId === ids.subscriptionId,
        );
        if (ent) return this.users.get(ent.userId) ?? null;
        for (const u of this.users.values()) {
            if (ids.customerId && u.paddleCustomerId === ids.customerId) return u;
        }
        return null;
    }
}

// ─── Fixtures ────────────────────────────────────────────────────────────────

const SECRET = "pdl_ntfset_test_secret";
const NOW = Date.parse("2026-12-23T12:00:00Z");
const ENV = {
    PADDLE_ENV: "sandbox",
    NEXT_PUBLIC_PADDLE_CLIENT_TOKEN: "test_token",
    PADDLE_API_KEY: "pdl_sdbx_test",
    PADDLE_WEBHOOK_SECRET: SECRET,
    PADDLE_PRICE_LITE: "pri_lite",
    PADDLE_PRICE_PRO: "pri_pro",
    PADDLE_PRICE_LIFETIME: "pri_lifetime",
};
const PRICE: Record<PlanKey, string> = {
    lite: "pri_lite", pro: "pri_pro", lifetime: "pri_lifetime",
};
const AMOUNT: Record<PlanKey, string> = {
    lite: "500", pro: "1500", lifetime: "9900",
};

let store: FakeStore;
let deps: PaddleDeps;
let seq = 0;

function sign(rawBody: string, secret = SECRET, tsSeconds = NOW / 1000): string {
    const h1 = crypto.createHmac("sha256", secret)
        .update(`${tsSeconds}:${rawBody}`).digest("hex");
    return `ts=${tsSeconds};h1=${h1}`;
}

async function deliver(
    event: Partial<PaddleEvent> & { event_type: string; data: PaddleEvent["data"] },
) {
    const full: PaddleEvent = {
        event_id: `evt_${++seq}`,
        occurred_at: "2026-12-23T11:00:00Z",
        ...event,
    } as PaddleEvent;
    const raw = JSON.stringify(full);
    return processPaddleWebhook(deps, raw, sign(raw));
}

/** Create a checkout intent exactly as the checkout route does. */
async function intentFor(userId: string, plan: PlanKey): Promise<string> {
    const payload = await buildCheckoutPayload(
        { store, config: deps.config, now: () => NOW },
        { id: userId, email: `${userId}@example.com` }, plan,
    );
    return payload!.customData.intent;
}

function txnData(args: {
    plan: PlanKey; txn: string; sub?: string | null; customer?: string;
    intent?: string; custom?: Record<string, string>;
    priceId?: string; amount?: string;
}): PaddleEvent["data"] {
    return {
        id: args.txn, status: "completed",
        customer_id: args.customer ?? "ctm_1",
        subscription_id: args.sub ?? null,
        custom_data: {
            ...(args.intent ? { intent: args.intent } : {}),
            ...(args.custom ?? {}),
        },
        items: [{ price: { id: args.priceId ?? PRICE[args.plan] } }],
        details: { totals: { total: args.amount ?? AMOUNT[args.plan], currency_code: "USD" } },
    };
}

async function buySubscription(userId: string, plan: PlanKey = "pro",
    txn = "txn_1", sub = "sub_1", occurred = "2026-12-23T11:00:00Z") {
    const intent = await intentFor(userId, plan);
    return deliver({
        event_type: "transaction.completed", occurred_at: occurred,
        data: txnData({ plan, txn, sub, intent }),
    });
}

async function buyLifetime(userId: string, txn = "txn_life") {
    const intent = await intentFor(userId, "lifetime");
    return deliver({
        event_type: "transaction.completed",
        data: txnData({ plan: "lifetime", txn, intent }),
    });
}

function adjustment(args: {
    id: string; action: string; status?: string; txn: string;
    amount?: string; occurred?: string;
}) {
    return deliver({
        event_type: "adjustment.created",
        occurred_at: args.occurred ?? "2026-12-23T11:30:00Z",
        data: {
            id: args.id, action: args.action, status: args.status ?? "approved",
            transaction_id: args.txn, customer_id: "ctm_1",
            totals: { total: args.amount ?? "1500", currency_code: "USD" },
        },
    });
}

beforeEach(() => {
    store = new FakeStore();
    deps = {
        store, config: getPaddleConfig(ENV, { requireWebhook: true })!,
        getUserBilling: (id) => store.getUserBilling(id),
        findUserByPaddleIds: (ids) => store.findUserByPaddleIds(ids),
        now: () => NOW,
    };
    seq = 0;
});

// ─── Config / checkout ───────────────────────────────────────────────────────

describe("paddle config (fail closed)", () => {
    it("accepts a complete sandbox config", () => {
        expect(getPaddleConfig(ENV)?.environment).toBe("sandbox");
    });
    it("defaults to sandbox and rejects live tokens there", () => {
        expect(getPaddleConfig({ ...ENV, PADDLE_ENV: undefined })).not.toBeNull();
        expect(getPaddleConfig({
            ...ENV, NEXT_PUBLIC_PADDLE_CLIENT_TOKEN: "live_x",
        })).toBeNull();
    });
    it("rejects missing price IDs, bad prefixes and mixed environments", () => {
        expect(getPaddleConfig({ ...ENV, PADDLE_PRICE_PRO: "" })).toBeNull();
        expect(getPaddleConfig({ ...ENV, PADDLE_API_KEY: "pdl_live_x" })).toBeNull();
        expect(getPaddleConfig({ ...ENV, PADDLE_ENV: "live" })).toBeNull();
    });
    it("checkout payload carries only an opaque intent, stored hashed", async () => {
        store.addUser({ id: "u1" });
        const payload = await buildCheckoutPayload(
            { store, config: deps.config, now: () => NOW },
            { id: "u1", email: "u1@example.com" }, "pro",
        );
        expect(payload?.priceId).toBe("pri_pro");
        expect(Object.keys(payload!.customData)).toEqual(["intent"]);
        expect(payload!.customData.intent).not.toContain("u1");
        const stored = store.intents.get(
            hashCheckoutIntentToken(payload!.customData.intent),
        );
        expect(stored).toMatchObject({ userId: "u1", plan: "pro", priceId: "pri_pro" });
        expect(await buildCheckoutPayload(
            { store, config: deps.config },
            { id: "u1", email: "u1@example.com" }, "bogus",
        )).toBeNull();
    });
});

describe("webhook signature", () => {
    it("rejects invalid signature and stale timestamp", async () => {
        store.addUser({ id: "u1" });
        const raw = JSON.stringify({
            event_id: "evt_x", event_type: "transaction.completed",
            occurred_at: "2026-12-23T11:00:00Z", data: {},
        });
        expect((await processPaddleWebhook(deps, raw, sign(raw, "wrong"))).status).toBe(401);
        expect((await processPaddleWebhook(
            deps, raw, sign(raw, SECRET, NOW / 1000 - 3600),
        )).status).toBe(401);
    });
    it("fails closed without webhook secret", async () => {
        const noSecret = { ...deps, config: { ...deps.config, webhookSecret: "" } };
        expect((await processPaddleWebhook(noSecret, "{}", "ts=1;h1=aa")).status).toBe(500);
    });
});

// ─── P0-1 secure checkout intent ─────────────────────────────────────────────

describe("secure checkout intent", () => {
    it("malicious custom_data.user_id with no intent never grants to victim", async () => {
        const victim = store.addUser({ id: "victim" }); // no paddle customer id
        store.addUser({ id: "attacker" });
        const res = await deliver({
            event_type: "transaction.completed",
            data: txnData({
                plan: "lifetime", txn: "txn_evil", customer: "ctm_attacker",
                custom: { user_id: "victim", plan: "lifetime" },
            }),
        });
        expect(res.body.granted).toBe(false);
        expect(victim.credits).toBe(20);
        expect(victim.tier).toBe("free");
        expect(victim.paddleCustomerId).toBeNull();
    });

    it("valid intent + tampered user_id grants only to intent owner", async () => {
        const owner = store.addUser({ id: "owner" });
        const victim = store.addUser({ id: "victim" });
        const intent = await intentFor("owner", "pro");
        const res = await deliver({
            event_type: "transaction.completed",
            data: txnData({
                plan: "pro", txn: "txn_1", sub: "sub_1", intent,
                custom: { user_id: "victim", plan: "lifetime" },
            }),
        });
        expect(res.body.granted).toBe(true);
        expect(owner.credits).toBe(520);
        expect(owner.tier).toBe("pro");
        expect(victim.credits).toBe(20);
        expect(victim.tier).toBe("free");
    });

    it("unknown, expired, reused and price-mismatched intents never grant", async () => {
        const user = store.addUser({ id: "u1" });
        // unknown
        let res = await deliver({
            event_type: "transaction.completed",
            data: txnData({ plan: "pro", txn: "txn_a", sub: "sub_1", intent: "nope" }),
        });
        expect(res.body).toMatchObject({ granted: false, reason: "intent_unknown" });
        // expired
        const expired = await intentFor("u1", "pro");
        store.intents.get(hashCheckoutIntentToken(expired))!.expiresAt =
            new Date(NOW - 1000).toISOString();
        res = await deliver({
            event_type: "transaction.completed",
            data: txnData({ plan: "pro", txn: "txn_b", sub: "sub_1", intent: expired }),
        });
        expect(res.body).toMatchObject({ granted: false, reason: "intent_expired" });
        // price mismatch: intent for lite, transaction charges pro price
        const liteIntent = await intentFor("u1", "lite");
        res = await deliver({
            event_type: "transaction.completed",
            data: txnData({ plan: "pro", txn: "txn_c", sub: "sub_1", intent: liteIntent }),
        });
        expect(res.body).toMatchObject({ granted: false, reason: "intent_mismatch" });
        expect(user.credits).toBe(20);
        // reused: first use grants, second transaction with same intent does not
        const intent = await intentFor("u1", "pro");
        res = await deliver({
            event_type: "transaction.completed",
            data: txnData({ plan: "pro", txn: "txn_d", sub: "sub_1", intent }),
        });
        expect(res.body.granted).toBe(true);
        res = await deliver({
            event_type: "transaction.completed",
            data: txnData({ plan: "pro", txn: "txn_e", sub: "sub_2", intent }),
        });
        expect(res.body).toMatchObject({ granted: false, reason: "intent_reused" });
        expect(user.credits).toBe(520);
    });

    it("intent bound to another user's Paddle customer never grants", async () => {
        store.addUser({ id: "other", paddleCustomerId: "ctm_1" });
        const user = store.addUser({ id: "u1" });
        const intent = await intentFor("u1", "pro");
        const res = await deliver({
            event_type: "transaction.completed",
            data: txnData({ plan: "pro", txn: "txn_1", sub: "sub_1", intent }),
        });
        expect(res.body.granted).toBe(false);
        expect(user.credits).toBe(20);
    });
});

// ─── Grants ──────────────────────────────────────────────────────────────────

describe("transaction.completed grants", () => {
    it("new subscription grants credits, tier, ids and entitlement", async () => {
        const user = store.addUser({ id: "u1" });
        const res = await buySubscription("u1");
        expect(res.body.granted).toBe(true);
        expect(user).toMatchObject({
            credits: 520, tier: "pro",
            paddleCustomerId: "ctm_1", paddleSubscriptionId: "sub_1",
        });
        expect(store.entitlements).toHaveLength(1);
        expect(store.entitlements[0]).toMatchObject({
            source: "paddle_subscription", status: "active", creditsGranted: 500,
        });
    });
    it("one-time lifetime grants 5000 without subscription", async () => {
        const user = store.addUser({ id: "u1" });
        await buyLifetime("u1");
        expect(user).toMatchObject({ credits: 5020, tier: "lifetime" });
    });
    it("renewal (no intent, stored binding) grants once per period", async () => {
        const user = store.addUser({ id: "u1" });
        await buySubscription("u1");
        const renewal = () => deliver({
            event_type: "transaction.completed",
            occurred_at: "2027-01-23T11:00:00Z",
            data: txnData({ plan: "pro", txn: "txn_2", sub: "sub_1" }),
        });
        expect((await renewal()).body.granted).toBe(true);
        expect((await renewal()).body.duplicate).toBe(true);
        expect(user.credits).toBe(1020);
        expect(store.entitlements).toHaveLength(1);
        expect(store.entitlements[0].creditsGranted).toBe(1000);
    });
    it("duplicate and concurrent delivery grant once", async () => {
        const user = store.addUser({ id: "u1" });
        const intent = await intentFor("u1", "pro");
        const event = {
            event_type: "transaction.completed",
            data: txnData({ plan: "pro" as PlanKey, txn: "txn_1", sub: "sub_1", intent }),
        };
        const results = await Promise.all([
            deliver(event), deliver(event), deliver(event),
        ]);
        expect(results.filter((r) => r.body.granted)).toHaveLength(1);
        expect(user.credits).toBe(520);
    });
    it("wrong price ID never grants", async () => {
        const user = store.addUser({ id: "u1" });
        const intent = await intentFor("u1", "pro");
        const res = await deliver({
            event_type: "transaction.completed",
            data: txnData({
                plan: "pro", txn: "txn_1", sub: "sub_1", intent,
                priceId: "pri_unknown",
            }),
        });
        expect(res.body.granted).toBe(false);
        expect(user.credits).toBe(20);
    });
    it("failed payment records without granting", async () => {
        const user = store.addUser({ id: "u1" });
        await buySubscription("u1");
        const res = await deliver({
            event_type: "transaction.payment_failed",
            data: txnData({ plan: "pro", txn: "txn_fail", sub: "sub_1" }),
        });
        expect(res.body.granted).toBe(false);
        expect(user.credits).toBe(520);
    });
});

// ─── P0-2 purchase-specific entitlements ─────────────────────────────────────

describe("purchase-specific entitlements", () => {
    it("full refund of lifetime preserves unrelated active subscription", async () => {
        const user = store.addUser({ id: "u1" });
        await buySubscription("u1");            // pro, +500
        await buyLifetime("u1");                // lifetime, +5000
        expect(user.tier).toBe("lifetime");
        await adjustment({ id: "adj_1", action: "refund", txn: "txn_life", amount: "9900" });
        expect(user.credits).toBe(520);
        expect(user.tier).toBe("pro");          // not downgraded to free
    });

    it("full refund of subscription period preserves lifetime purchase", async () => {
        const user = store.addUser({ id: "u1" });
        await buyLifetime("u1");
        await buySubscription("u1");
        await adjustment({ id: "adj_1", action: "refund", txn: "txn_1", amount: "1500" });
        expect(user.credits).toBe(5020);
        expect(user.tier).toBe("lifetime");
    });

    it("partial refund deducts proportionally and keeps tier", async () => {
        const user = store.addUser({ id: "u1" });
        await buySubscription("u1");
        await adjustment({ id: "adj_1", action: "refund", txn: "txn_1", amount: "750" });
        expect(user.credits).toBe(270);
        expect(user.tier).toBe("pro");
        await adjustment({ id: "adj_2", action: "refund", txn: "txn_1", amount: "750" });
        expect(user.credits).toBe(20);
    });

    it("duplicate and concurrent refunds deduct once", async () => {
        const user = store.addUser({ id: "u1" });
        await buyLifetime("u1");
        const refund = () => adjustment({
            id: "adj_1", action: "refund", txn: "txn_life", amount: "9900",
        });
        await Promise.all([refund(), refund(), refund()]);
        expect(user.credits).toBe(20);
        expect(user.tier).toBe("free");
    });

    it("legacy tier with no entitlements is grandfathered", async () => {
        const user = store.addUser({ id: "u1", tier: "pro" });
        // Subscription sync for an unknown-to-entitlements plan creates a
        // row; a pure record event must not touch the legacy tier.
        await deliver({
            event_type: "transaction.payment_failed",
            data: txnData({ plan: "pro", txn: "txn_x", sub: "sub_x", customer: "ctm_x" }),
        });
        expect(user.tier).toBe("pro");
        expect(computeEffectiveTier([], NOW)).toBeNull();
    });
});

// ─── Subscription lifecycle + ordering ───────────────────────────────────────

function subscriptionEvent(args: {
    type: string; status: string; occurred: string;
    periodEnds?: string; scheduledCancel?: string; plan?: PlanKey;
}) {
    return deliver({
        event_type: args.type, occurred_at: args.occurred,
        data: {
            id: "sub_1", status: args.status, customer_id: "ctm_1",
            items: [{ price: { id: PRICE[args.plan ?? "pro"] } }],
            current_billing_period: args.periodEnds
                ? { ends_at: args.periodEnds } : null,
            scheduled_change: args.scheduledCancel
                ? { action: "cancel", effective_at: args.scheduledCancel } : null,
        },
    });
}

describe("subscription lifecycle and ordering", () => {
    it("cancellation keeps tier until period end, expiry downgrades", async () => {
        const user = store.addUser({ id: "u1" });
        await buySubscription("u1");
        await subscriptionEvent({
            type: "subscription.updated", status: "active",
            occurred: "2026-12-24T11:00:00Z",
            periodEnds: "2027-01-23T11:00:00Z",
            scheduledCancel: "2027-01-23T11:00:00Z",
        });
        expect(user.tier).toBe("pro");
        expect(store.entitlements[0].status).toBe("canceled_pending");
        await subscriptionEvent({
            type: "subscription.canceled", status: "canceled",
            occurred: "2027-01-23T11:00:00Z",
            periodEnds: "2027-01-23T11:00:00Z",
        });
        expect(store.entitlements[0].status).toBe("expired");
        expect(user.tier).toBe("free");
    });

    it("past_due keeps tier, recovery payment grants and reactivates", async () => {
        const user = store.addUser({ id: "u1" });
        await buySubscription("u1");
        await subscriptionEvent({
            type: "subscription.past_due", status: "past_due",
            occurred: "2027-01-24T11:00:00Z",
        });
        expect(user.tier).toBe("pro");
        await deliver({
            event_type: "transaction.completed",
            occurred_at: "2027-01-25T11:00:00Z",
            data: txnData({ plan: "pro", txn: "txn_2", sub: "sub_1" }),
        });
        expect(user.credits).toBe(1020);
        expect(store.entitlements[0].status).toBe("active");
    });

    it("out-of-order stale subscription event cannot downgrade newer state", async () => {
        const user = store.addUser({ id: "u1" });
        await buySubscription("u1", "pro", "txn_1", "sub_1", "2026-12-23T11:00:00Z");
        const res = await subscriptionEvent({
            type: "subscription.canceled", status: "canceled",
            occurred: "2026-12-22T11:00:00Z",
        });
        expect(res.body.stale).toBe(true);
        expect(user.tier).toBe("pro");
        expect(store.entitlements[0].status).toBe("active");
    });

    it("stale transaction.completed grants credits once without restoring stale tier", async () => {
        const user = store.addUser({ id: "u1" });
        await buySubscription("u1", "pro", "txn_1", "sub_1", "2026-12-23T11:00:00Z");
        // Newer state: subscription expired.
        await subscriptionEvent({
            type: "subscription.canceled", status: "canceled",
            occurred: "2027-02-01T11:00:00Z",
            periodEnds: "2027-01-23T11:00:00Z",
        });
        expect(user.tier).toBe("free");
        // Stale renewal transaction from before expiry arrives late.
        const res = await deliver({
            event_type: "transaction.completed",
            occurred_at: "2027-01-23T11:00:00Z",
            data: txnData({ plan: "pro", txn: "txn_2", sub: "sub_1" }),
        });
        expect(res.body.granted).toBe(true);
        expect(user.credits).toBe(1020);       // paid period credited once
        expect(user.tier).toBe("free");        // stale tier not restored
        expect(store.entitlements[0].status).toBe("expired");
        expect(user.paddleSubscriptionStatus).toBe("expired");
    });

    it("paused downgrades, resumed restores without credits", async () => {
        const user = store.addUser({ id: "u1" });
        await buySubscription("u1");
        await subscriptionEvent({
            type: "subscription.paused", status: "paused",
            occurred: "2026-12-24T11:00:00Z",
        });
        expect(user.tier).toBe("free");
        await subscriptionEvent({
            type: "subscription.resumed", status: "active",
            occurred: "2026-12-25T11:00:00Z",
        });
        expect(user.tier).toBe("pro");
        expect(user.credits).toBe(520);
    });
});

// ─── P0-3 adjustment ordering / pending ──────────────────────────────────────

describe("adjustment ordering and pending reconciliation", () => {
    it("adjustment before transaction is parked then applied once at grant", async () => {
        const user = store.addUser({ id: "u1" });
        // Occurred after the purchase, but delivered before its grant.
        const res = await adjustment({
            id: "adj_1", action: "refund", txn: "txn_life", amount: "9900",
            occurred: "2026-12-23T11:30:00Z",
        });
        expect(res.body).toMatchObject({ pending: true, applied: false });
        expect(store.pending[0].status).toBe("pending");
        const grant = await buyLifetime("u1");
        expect(grant.body.pendingAdjustmentsApplied).toBe(1);
        expect(user.credits).toBe(20);          // granted then refunded
        expect(user.tier).toBe("free");
        expect(store.pending[0].status).toBe("applied");
        // Redelivery of the adjustment after application deducts nothing.
        await adjustment({ id: "adj_1", action: "refund", txn: "txn_life", amount: "9900" });
        expect(user.credits).toBe(20);
    });

    it("transaction before adjustment applies normally", async () => {
        const user = store.addUser({ id: "u1" });
        await buyLifetime("u1");
        const res = await adjustment({
            id: "adj_1", action: "refund", txn: "txn_life", amount: "4950",
        });
        expect(res.body).toMatchObject({ applied: true, creditsDelta: -2500 });
        expect(user.credits).toBe(2520);
        expect(user.tier).toBe("lifetime");
    });

    it("pending partial adjustments apply cumulatively exactly once", async () => {
        const user = store.addUser({ id: "u1" });
        await adjustment({ id: "adj_1", action: "refund", txn: "txn_1", amount: "750" });
        await adjustment({ id: "adj_2", action: "refund", txn: "txn_1", amount: "750" });
        await buySubscription("u1");
        expect(user.credits).toBe(20);
    });
});

// ─── P1 chargeback reversals ─────────────────────────────────────────────────

describe("chargeback reversals", () => {
    it("chargeback revokes only that purchase; reversal restores once", async () => {
        const user = store.addUser({ id: "u1" });
        await buySubscription("u1");
        await buyLifetime("u1");
        await adjustment({
            id: "adj_cb", action: "chargeback", txn: "txn_life", amount: "9900",
        });
        expect(user.credits).toBe(520);
        expect(user.tier).toBe("pro");
        const reversal = () => adjustment({
            id: "adj_rev", action: "chargeback_reverse",
            txn: "txn_life", amount: "9900",
            occurred: "2026-12-24T11:00:00Z",
        });
        const res = await reversal();
        expect(res.body).toMatchObject({ applied: true, creditsDelta: 5000 });
        expect(user.credits).toBe(5520);
        expect(user.tier).toBe("lifetime");
        // Repeated reversal (same + new adjustment id) restores nothing more.
        await reversal();
        await adjustment({
            id: "adj_rev2", action: "chargeback_reverse",
            txn: "txn_life", amount: "9900",
            occurred: "2026-12-25T11:00:00Z",
        });
        expect(user.credits).toBe(5520);
    });

    it("adjustment.updated reversed on original chargeback also restores once", async () => {
        const user = store.addUser({ id: "u1" });
        await buyLifetime("u1");
        await adjustment({
            id: "adj_cb", action: "chargeback", txn: "txn_life", amount: "9900",
        });
        expect(user.credits).toBe(20);
        const res = await deliver({
            event_type: "adjustment.updated",
            occurred_at: "2026-12-24T11:00:00Z",
            data: {
                id: "adj_cb", action: "chargeback", status: "reversed",
                transaction_id: "txn_life",
                totals: { total: "9900", currency_code: "USD" },
            },
        });
        expect(res.body.creditsDelta).toBe(5000);
        expect(user.credits).toBe(5020);
        expect(user.tier).toBe("lifetime");
    });

    it("reversal with no original chargeback goes to manual review", async () => {
        const user = store.addUser({ id: "u1" });
        await buyLifetime("u1");
        const res = await adjustment({
            id: "adj_rev", action: "chargeback_reverse",
            txn: "txn_life", amount: "9900",
        });
        expect(res.body).toMatchObject({ manualReview: true, creditsDelta: 0 });
        expect(user.credits).toBe(5020);
        expect(store.pending.some((p) => p.status === "manual_review")).toBe(true);
    });

    it("reversal before grant parks and reconciles at grant", async () => {
        const user = store.addUser({ id: "u1" });
        await adjustment({
            id: "adj_cb", action: "chargeback", txn: "txn_life", amount: "9900",
            occurred: "2026-12-23T11:30:00Z",
        });
        await adjustment({
            id: "adj_rev", action: "chargeback_reverse",
            txn: "txn_life", amount: "9900",
            occurred: "2026-12-23T11:45:00Z",
        });
        await buyLifetime("u1");
        expect(user.credits).toBe(5020);
        expect(user.tier).toBe("lifetime");
    });
});

// ─── Portal ──────────────────────────────────────────────────────────────────

describe("customer portal", () => {
    it("mints a session against the sandbox API", async () => {
        const calls: string[] = [];
        const url = await createPortalSession(
            deps.config, "ctm_1", ["sub_1"],
            (async (input: string) => {
                calls.push(String(input));
                return {
                    ok: true,
                    json: async () => ({
                        data: { urls: { general: { overview: "https://portal.example" } } },
                    }),
                };
            }) as unknown as typeof fetch,
        );
        expect(url).toBe("https://portal.example");
        expect(calls[0]).toContain("sandbox-api.paddle.com/customers/ctm_1/portal-sessions");
    });
    it("fails closed without API key", async () => {
        expect(await createPortalSession(
            { ...deps.config, apiKey: "" }, "ctm_1", [],
        )).toBeNull();
    });
});

// ─── Legacy tier preservation ────────────────────────────────────────────────

describe("legacy tier preservation", () => {
    it("legacy Pro + new Lite keeps effective Pro", async () => {
        const user = store.addUser({ id: "u1", tier: "pro" });
        await buySubscription("u1", "lite", "txn_lite", "sub_lite");
        expect(user.tier).toBe("pro");
        expect(store.entitlements.filter((e) => e.source === "legacy"))
            .toHaveLength(1);
        expect(user.credits).toBe(120);
    });

    it("legacy Lifetime + new Pro keeps effective Lifetime", async () => {
        const user = store.addUser({ id: "u1", tier: "lifetime" });
        await buySubscription("u1", "pro", "txn_pro", "sub_pro");
        expect(user.tier).toBe("lifetime");
    });

    it("legacy Lite + new Lifetime becomes Lifetime, legacy row kept", async () => {
        const user = store.addUser({ id: "u1", tier: "lite" });
        await buyLifetime("u1");
        expect(user.tier).toBe("lifetime");
        expect(store.entitlements.some(
            (e) => e.source === "legacy" && e.tier === "lite",
        )).toBe(true);
    });

    it("legacy survives Paddle subscription cancel and refund", async () => {
        const user = store.addUser({ id: "u1", tier: "pro" });
        await buySubscription("u1", "lite", "txn_lite", "sub_lite");
        await adjustment({
            id: "adj_lite", action: "refund", txn: "txn_lite", amount: "500",
        });
        expect(user.tier).toBe("pro");
        const legacy = store.entitlements.find((e) => e.source === "legacy")!;
        expect(legacy.status).toBe("active");
        expect(legacy.creditsRevoked).toBe(0);
    });

    it("free user gets no legacy row; concurrent first purchases make one", async () => {
        const free = store.addUser({ id: "u_free" });
        await buySubscription("u_free", "lite", "txn_f", "sub_f");
        expect(store.entitlements.filter(
            (e) => e.userId === "u_free" && e.source === "legacy",
        )).toHaveLength(0);
        expect(free.tier).toBe("lite");

        store.addUser({ id: "u2", tier: "pro" });
        const [i1, i2] = [await intentFor("u2", "lite"), await intentFor("u2", "lite")];
        await Promise.all([
            deliver({ event_type: "transaction.completed",
                data: txnData({ plan: "lite", txn: "txn_a", sub: "sub_a", intent: i1, customer: "ctm_2" }) }),
            deliver({ event_type: "transaction.completed",
                data: txnData({ plan: "lite", txn: "txn_b", sub: "sub_b", intent: i2, customer: "ctm_2" }) }),
        ]);
        expect(store.entitlements.filter(
            (e) => e.userId === "u2" && e.source === "legacy",
        )).toHaveLength(1);
        expect(store.users.get("u2")!.tier).toBe("pro");
    });
});

// ─── Unknown subscription status ─────────────────────────────────────────────

describe("unknown subscription status", () => {
    it("unknown status on new subscription grants nothing, records review", async () => {
        const user = store.addUser({ id: "u1", paddleCustomerId: "ctm_1" });
        const res = await subscriptionEvent({
            type: "subscription.created", status: "some_future_status",
            occurred: "2026-12-23T11:00:00Z",
        });
        expect(res.body.manualReview).toBe(true);
        expect(user.tier).toBe("free");
        expect(store.entitlements).toHaveLength(0);
        expect(store.events.some(
            (e) => e.status === "manual_review_unknown_status",
        )).toBe(true);
    });

    it("unknown status preserves existing active entitlement and tier", async () => {
        const user = store.addUser({ id: "u1" });
        await buySubscription("u1");
        const res = await subscriptionEvent({
            type: "subscription.updated", status: "mystery",
            occurred: "2026-12-24T11:00:00Z",
        });
        expect(res.body.manualReview).toBe(true);
        expect(user.tier).toBe("pro");
        expect(store.entitlements[0].status).toBe("active");
    });

    it("known statuses still sync: trialing, past_due, paused, canceled", async () => {
        const user = store.addUser({ id: "u1" });
        await buySubscription("u1");
        await subscriptionEvent({
            type: "subscription.updated", status: "trialing",
            occurred: "2026-12-24T11:00:00Z",
        });
        expect(store.entitlements[0].status).toBe("active");
        await subscriptionEvent({
            type: "subscription.paused", status: "paused",
            occurred: "2026-12-25T11:00:00Z",
        });
        expect(user.tier).toBe("free");
        await subscriptionEvent({
            type: "subscription.updated", status: "active",
            occurred: "2026-12-26T11:00:00Z",
            periodEnds: "2027-01-23T11:00:00Z",
            scheduledCancel: "2027-01-23T11:00:00Z",
        });
        expect(store.entitlements[0].status).toBe("canceled_pending");
        expect(user.tier).toBe("pro");
    });
});

// ─── Deterministic refund association ────────────────────────────────────────

describe("deterministic refund association", () => {
    it("two same-plan subscriptions: older renewal refund hits only its sub", async () => {
        const user = store.addUser({ id: "u1" });
        await buySubscription("u1", "pro", "txn_a1", "sub_a");
        await buySubscription("u1", "pro", "txn_b1", "sub_b");
        // Renewal of A, then another renewal of A (older txn no longer the
        // entitlement's latest transaction id).
        await deliver({ event_type: "transaction.completed",
            occurred_at: "2027-01-23T11:00:00Z",
            data: txnData({ plan: "pro", txn: "txn_a2", sub: "sub_a" }) });
        await deliver({ event_type: "transaction.completed",
            occurred_at: "2027-02-23T11:00:00Z",
            data: txnData({ plan: "pro", txn: "txn_a3", sub: "sub_a" }) });
        expect(user.credits).toBe(2020);
        const res = await adjustment({
            id: "adj_a2", action: "refund", txn: "txn_a2", amount: "1500",
            occurred: "2027-03-01T11:00:00Z",
        });
        expect(res.body.manualReview).toBe(false);
        expect(user.credits).toBe(1520);
        const entA = store.entitlements.find(
            (e) => e.paddleSubscriptionId === "sub_a")!;
        const entB = store.entitlements.find(
            (e) => e.paddleSubscriptionId === "sub_b")!;
        expect(entA.creditsRevoked).toBe(500);
        expect(entB.creditsRevoked).toBe(0);
        expect(user.tier).toBe("pro");
    });

    it("unresolvable original purchase parks manual review, deducts nothing", async () => {
        const user = store.addUser({ id: "u1" });
        await buySubscription("u1", "pro", "txn_a1", "sub_a");
        await buySubscription("u1", "pro", "txn_b1", "sub_b");
        // Simulate a pre-linkage grant row: no entitlement_id, and its
        // transaction id matches no entitlement's latest transaction.
        store.events.push({
            provider: "paddle", eventKey: "txn:txn_orphan",
            eventType: "transaction.completed", userId: "u1", plan: "pro",
            amount: 1500, currency: "USD", status: "grant", testMode: true,
            paddleTransactionId: "txn_orphan", entitlementId: null,
            occurredAt: "2026-12-23T11:00:00Z",
        });
        const before = user.credits;
        const res = await adjustment({
            id: "adj_orphan", action: "refund", txn: "txn_orphan",
            amount: "1500",
        });
        expect(res.body.manualReview).toBe(true);
        expect(user.credits).toBe(before);
        expect(store.pending.some(
            (p) => p.adjustmentId === "adj_orphan" &&
                p.status === "manual_review",
        )).toBe(true);
        expect(store.entitlements.every((e) => e.creditsRevoked === 0))
            .toBe(true);
    });
});
