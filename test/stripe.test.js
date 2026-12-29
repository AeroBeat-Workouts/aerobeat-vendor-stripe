// @ts-check
import assert from "node:assert/strict";
import { suite, test } from "../scripts/run-tests.js";
import { createHmac } from "node:crypto";
import { createStripeBillingProvider, safeReturnPath } from "../src/index.js";

const SECRET = "whsec_test";
/** @type {Array<{path: string, form: string, key?: string}>} */ const calls = [];
const fakeFetch = async (/** @type {string} */ url, /** @type {any} */ init) => {
  const path = url.replace("https://api.stripe.com/v1", "");
  calls.push({ path, form: init?.body ?? "", key: init?.headers?.["idempotency-key"] });
  if (path === "/customers") return new Response(JSON.stringify({ id: "cus_1" }));
  if (path === "/checkout/sessions") return new Response(JSON.stringify({ url: "https://checkout.stripe.com/x" }));
  if (path.startsWith("/subscriptions?")) return new Response(JSON.stringify({ data: [{ status: "active", created: 2 }, { status: "canceled", created: 1 }] }));
  if (path.startsWith("/invoices?")) return new Response(JSON.stringify({ data: [{ amount_paid: 0, created: 1 }, { amount_paid: 500, created: 9, status_transitions: { paid_at: 10 } }, { amount_paid: 500, created: 5, status_transitions: { paid_at: 6 } }] }));
  if (path.startsWith("/charges?")) return new Response(JSON.stringify({ data: [{ amount_refunded: 0, payment_method_details: { card: { fingerprint: "fp1" } } }, { amount_refunded: 0, payment_method_details: { card: { fingerprint: "fp1" } } }] }));
  if (path.startsWith("/customers/") && path.endsWith("/balance_transactions")) return new Response(JSON.stringify({ id: "cbtxn_1" }));
  if (path === "/billing_portal/sessions") return new Response(JSON.stringify({ url: "https://billing.stripe.com/x" }));
  return new Response(JSON.stringify({ error: { message: "nope" } }), { status: 400 });
};
const stripe = createStripeBillingProvider({ secretKey: "sk", webhookSecret: SECRET, priceId: "price_1", fetch: /** @type {any} */ (fakeFetch) });
const sign = (/** @type {object} */ ev, t = Math.floor(Date.now() / 1000)) => {
  const raw = JSON.stringify(ev);
  return { raw, sig: `t=${t},v1=${createHmac("sha256", SECRET).update(`${t}.${raw}`).digest("hex")}` };
};
const interpret = (/** @type {object} */ ev) => { const { raw, sig } = sign(ev); return stripe.interpret(raw, sig); };

suite("stripe billing provider");

test("checkout creates a customer once and tags the subscription with the athlete id", async () => {
  const r = await stripe.checkout({ athleteId: "ath-1", email: "a@b.c" });
  assert.deepEqual(r, { url: "https://checkout.stripe.com/x", billingRef: "cus_1" });
  const s = calls.find((c) => c.path === "/checkout/sessions")?.form ?? "";
  assert.match(s, /client_reference_id=ath-1/);
  assert.match(s, /subscription_data%5Bmetadata%5D%5Bathlete%5D=ath-1/);
  calls.length = 0;
  await stripe.checkout({ athleteId: "ath-1", billingRef: "cus_1" });
  assert.equal(calls.filter((c) => c.path === "/customers").length, 0, "existing customer reused");
});

test("portal needs a billing reference", async () => {
  assert.equal((await stripe.portal({ billingRef: "cus_1" })).url, "https://billing.stripe.com/x");
  await assert.rejects(() => stripe.portal({}));
});

test("events map to entitlement", () => {
  assert.deepEqual(interpret({ type: "checkout.session.completed", data: { object: { mode: "subscription", client_reference_id: "ath-1" } } }), { athleteId: "ath-1", entitled: true, event: "checkout.session.completed" });
  assert.equal(interpret({ type: "customer.subscription.updated", data: { object: { status: "past_due", metadata: { athlete: "ath-1" } } } })?.entitled, true);
  assert.equal(interpret({ type: "customer.subscription.updated", data: { object: { status: "unpaid", metadata: { athlete: "ath-1" } } } })?.entitled, false);
  assert.equal(interpret({ type: "customer.subscription.deleted", data: { object: { status: "canceled", metadata: { sub: "legacy" } } } })?.athleteId, "legacy", "pre-migration metadata key");
  assert.equal(interpret({ type: "invoice.paid", data: { object: {} } }), null);
});

test("unsigned, forged and stale events are refused", () => {
  const ev = { type: "checkout.session.completed", data: { object: { mode: "subscription", client_reference_id: "a" } } };
  const raw = JSON.stringify(ev);
  assert.throws(() => stripe.interpret(raw, undefined));
  assert.throws(() => stripe.interpret(raw, `t=${Math.floor(Date.now() / 1000)},v1=${"0".repeat(64)}`));
  assert.throws(() => stripe.interpret(raw, sign(ev, Math.floor(Date.now() / 1000) - 3600).sig));
});

test("checkout adds a trial only when asked (referred friend's free month)", async () => {
  calls.length = 0;
  await stripe.checkout({ athleteId: "ath-1", billingRef: "cus_1" });
  assert.doesNotMatch(calls[0].form, /trial_period_days/);
  calls.length = 0;
  await stripe.checkout({ athleteId: "ath-1", billingRef: "cus_1" }, { trialDays: 30 });
  assert.match(calls[0].form, /subscription_data%5Btrial_period_days%5D=30/);
});

test("referral facts: latest status, first paid invoice, fingerprints", async () => {
  const f = await stripe.referralFacts("cus_1");
  assert.deepEqual(f, { subscriptionStatus: "active", everSubscribed: true, firstPaidAt: 6000, refundedOrDisputed: false, cardFingerprints: ["fp1"] });
});

test("balance adjustment carries an idempotency key", async () => {
  calls.length = 0;
  assert.deepEqual(await stripe.adjustBalance("cus_1", -500, "referral-x", "Free month"), { id: "cbtxn_1" });
  assert.equal(calls[0].key, "referral-x"); assert.match(calls[0].form, /amount=-500/);
});

test("returnPath: only a same-site path is used; anything else returns to the site root", async () => {
  const form = async (/** @type {string} */ path, /** @type {() => Promise<unknown>} */ run) => {
    calls.length = 0; await run();
    return new URLSearchParams(calls.find((c) => c.path === path)?.form ?? "");
  };
  const site = "https://www.aerobeat-workouts.com";
  let f = await form("/checkout/sessions", () => stripe.checkout({ athleteId: "ath-1", billingRef: "cus_1" }, { returnPath: "/play/index.html" }));
  assert.deepEqual([f.get("success_url"), f.get("cancel_url")], [`${site}/play/index.html?billing=success`, `${site}/play/index.html?billing=cancelled`]);
  f = await form("/billing_portal/sessions", () => stripe.portal({ billingRef: "cus_1" }, { returnPath: "/play/" }));
  assert.equal(f.get("return_url"), `${site}/play/?billing=portal`);
  for (const bad of ["//evil.com", "/../x", "https://evil.com", "evil.com", "/a//b", "/x?y=1", "/x#y", "/\\evil.com", "/" + "a".repeat(201), "", 7, null, undefined]) {
    assert.equal(safeReturnPath(bad), null, String(bad));
    f = await form("/checkout/sessions", () => stripe.checkout({ athleteId: "ath-1", billingRef: "cus_1" }, { returnPath: /** @type {any} */ (bad) }));
    assert.deepEqual([f.get("success_url"), f.get("cancel_url")], [`${site}/?billing=success`, `${site}/?billing=cancelled`], `checkout ${String(bad)}`);
    f = await form("/billing_portal/sessions", () => stripe.portal({ billingRef: "cus_1" }, { returnPath: /** @type {any} */ (bad) }));
    assert.equal(f.get("return_url"), `${site}/`, `portal ${String(bad)}`);
  }
  f = await form("/billing_portal/sessions", () => stripe.portal({ billingRef: "cus_1" }));
  assert.equal(f.get("return_url"), `${site}/`, "missing returnPath keeps the root");
});
