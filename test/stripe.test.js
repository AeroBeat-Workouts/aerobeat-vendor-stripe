// @ts-check
import assert from "node:assert/strict";
import { suite, test } from "../scripts/run-tests.js";
import { createHmac } from "node:crypto";
import { createStripeBillingProvider } from "../src/index.js";

const SECRET = "whsec_test";
/** @type {Array<{path: string, form: string}>} */ const calls = [];
const fakeFetch = async (/** @type {string} */ url, /** @type {any} */ init) => {
  const path = url.replace("https://api.stripe.com/v1", "");
  calls.push({ path, form: init?.body ?? "" });
  if (path === "/customers") return new Response(JSON.stringify({ id: "cus_1" }));
  if (path === "/checkout/sessions") return new Response(JSON.stringify({ url: "https://checkout.stripe.com/x" }));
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
