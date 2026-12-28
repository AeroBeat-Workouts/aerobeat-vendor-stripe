// @ts-check
// Webhook payloads -> tier decision plus the subscription facts the service stores.
// Payload shapes follow Stripe's documented Checkout Session and Subscription objects,
// including the 2025-03-31.basil move of the billing period onto subscription items.
import assert from "node:assert/strict";
import { suite, test } from "../scripts/run-tests.js";
import { createHmac } from "node:crypto";
import { createStripeBillingProvider } from "../src/index.js";

const SECRET = "whsec_synthetic";
const stripe = createStripeBillingProvider({ secretKey: "sk_synthetic", webhookSecret: SECRET, priceId: "price_aerobeat", fetch: /** @type {any} */ (async () => { throw new Error("no network"); }) });
const interpret = (/** @type {object} */ ev) => {
  const raw = JSON.stringify(ev), t = Math.floor(Date.now() / 1000);
  return stripe.interpret(raw, `t=${t},v1=${createHmac("sha256", SECRET).update(`${t}.${raw}`).digest("hex")}`);
};
const END = 1_767_225_600; // 2026-01-01T00:00:00Z
const sub = (/** @type {Record<string, unknown>} */ over = {}) => ({
  id: "sub_1", object: "subscription", customer: "cus_1", status: "active", cancel_at_period_end: false, cancel_at: null,
  metadata: { athlete: "ath-1" },
  items: { object: "list", has_more: false, data: [{ id: "si_1", current_period_end: END, price: { id: "price_aerobeat", object: "price" } }] },
  ...over,
});
const event = (/** @type {string} */ type, /** @type {object} */ object, created = 1_766_000_000) => ({ id: "evt_1", type, created, data: { object } });

suite("stripe subscription facts");

test("checkout.session.completed: paid, and the subscription id from the session", () => {
  assert.deepEqual(interpret(event("checkout.session.completed", { object: "checkout.session", mode: "subscription", client_reference_id: "ath-1", customer: "cus_1", subscription: "sub_1" })),
    { athleteId: "ath-1", entitled: true, event: "checkout.session.completed", subscription: { subscriptionId: "sub_1", eventAt: 1_766_000_000 } });
  assert.equal(interpret(event("checkout.session.completed", { mode: "subscription", client_reference_id: "ath-1", subscription: { id: "sub_x" } }))?.subscription?.subscriptionId, "sub_x", "expanded object");
  assert.equal(interpret(event("checkout.session.completed", { mode: "subscription", client_reference_id: "ath-1" }))?.subscription, undefined, "no id, no facts");
  assert.equal(interpret(event("checkout.session.completed", { mode: "payment", client_reference_id: "ath-1", subscription: "sub_1" })), null, "one-off payments ignored");
});

test("customer.subscription.created: facts only, no tier change", () => {
  assert.deepEqual(interpret(event("customer.subscription.created", sub({ status: "incomplete" }))), {
    athleteId: "ath-1", entitled: null, event: "customer.subscription.created",
    subscription: { subscriptionId: "sub_1", status: "incomplete", currentPeriodEnd: "2026-01-01T00:00:00.000Z", cancelAtPeriodEnd: false, priceId: "price_aerobeat", eventAt: 1_766_000_000 },
  });
});

test("customer.subscription.updated: entitlement unchanged, facts from basil item periods", () => {
  const r = interpret(event("customer.subscription.updated", sub({ status: "trialing" })));
  assert.equal(r?.entitled, true);
  assert.deepEqual(r?.subscription, { subscriptionId: "sub_1", status: "trialing", currentPeriodEnd: "2026-01-01T00:00:00.000Z", cancelAtPeriodEnd: false, priceId: "price_aerobeat", eventAt: 1_766_000_000 });
  assert.equal(interpret(event("customer.subscription.updated", sub({ status: "unpaid" })))?.entitled, false);
});

test("customer.subscription.updated: pre-basil top-level period and plan", () => {
  const r = interpret(event("customer.subscription.updated", sub({ current_period_end: END + 86_400, items: { data: [{ id: "si_1", price: "price_aerobeat" }] } })));
  assert.equal(r?.subscription?.currentPeriodEnd, "2026-01-02T00:00:00.000Z");
  assert.equal(r?.subscription?.priceId, "price_aerobeat");
  const plan = interpret(event("customer.subscription.updated", sub({ items: undefined, plan: { id: "price_old" }, current_period_end: END })));
  assert.equal(plan?.subscription?.priceId, "price_old");
});

test("portal cancellation: cancel_at_period_end, or cancel_at in flexible billing mode", () => {
  assert.equal(interpret(event("customer.subscription.updated", sub({ cancel_at_period_end: true, cancel_at: END })))?.subscription?.cancelAtPeriodEnd, true);
  assert.equal(interpret(event("customer.subscription.updated", sub({ cancel_at_period_end: false, cancel_at: END })))?.subscription?.cancelAtPeriodEnd, true);
  const r = interpret(event("customer.subscription.updated", sub({ cancel_at_period_end: true })));
  assert.equal(r?.entitled, true, "access continues until the period ends");
});

test("customer.subscription.deleted: free, status canceled, not pending cancel", () => {
  const r = interpret(event("customer.subscription.deleted", sub({ status: "canceled", cancel_at_period_end: true, canceled_at: END, ended_at: END })));
  assert.equal(r?.entitled, false);
  assert.deepEqual(r?.subscription, { subscriptionId: "sub_1", status: "canceled", currentPeriodEnd: "2026-01-01T00:00:00.000Z", cancelAtPeriodEnd: false, priceId: "price_aerobeat", eventAt: 1_766_000_000 });
});

test("unknown values stay null; untagged subscriptions and other events are ignored", () => {
  const r = interpret(event("customer.subscription.updated", { id: "sub_2", status: "active", metadata: { sub: "legacy" } }));
  assert.equal(r?.athleteId, "legacy");
  assert.deepEqual(r?.subscription, { subscriptionId: "sub_2", status: "active", currentPeriodEnd: null, cancelAtPeriodEnd: false, priceId: null, eventAt: 1_766_000_000 });
  assert.equal(interpret(event("customer.subscription.updated", sub({ metadata: {} }))), null);
  assert.equal(interpret(event("invoice.paid", { id: "in_1", subscription: "sub_1" })), null);
  assert.equal(interpret({ type: "customer.subscription.updated", data: { object: sub() } })?.subscription?.eventAt, null, "missing created");
});
