// @ts-check
import assert from "node:assert/strict";
import { suite, test } from "../scripts/run-tests.js";
import { createStripeBillingProvider } from "../src/index.js";

suite("account subscription cancellation (offline injected fetch)");
const athlete = { athleteId: "ath-owner", billingRef: "cus_owner" };
const subscription = (id, extra = {}) => ({
  id, customer: "cus_owner", metadata: { athlete: "ath-owner" }, status: "active",
  items: { data: [{ price: { id: "price_aerobeat" } }], has_more: false }, ...extra,
});
function provider(respond) {
  const calls = [];
  const billing = createStripeBillingProvider({
    secretKey: "synthetic-offline-key", webhookSecret: "synthetic-offline-secret", priceId: "price_aerobeat",
    fetch: async (url, init) => {
      const request = { url: new URL(String(url)), method: init.method, body: init.body, headers: init.headers };
      calls.push(request);
      return respond(request, calls.length);
    },
  });
  return { billing, calls };
}
const response = (value, status = 200) => new Response(JSON.stringify(value), { status });
const page = (data, has_more = false) => response({ data, has_more });
const empty = { canceledSubscriptionIds: [], alreadyCanceledSubscriptionIds: [], skippedSubscriptionIds: [] };

test("missing billingRef is a no-op without customer lookup or creation", async () => {
  const { billing, calls } = provider(() => { throw new Error("must not fetch"); });
  assert.deepEqual(await billing.cancelAccount({ athleteId: athlete.athleteId }), empty);
  assert.equal(calls.length, 0);
  await assert.rejects(() => billing.cancelAccount({ athleteId: "", billingRef: athlete.billingRef }), { code: "invalid_request" });
  assert.equal(calls.length, 0);
});

test("paginates before cancellation, matches native and legacy ownership, suppresses billing", async () => {
  const { billing, calls } = provider(({ url, method, body }, count) => {
    if (method === "GET") {
      assert.equal(url.pathname, "/v1/subscriptions");
      assert.equal(url.searchParams.get("customer"), "cus_owner");
      assert.equal(url.searchParams.get("status"), "all");
      assert.equal(url.searchParams.get("limit"), "100");
      if (count === 1) {
        assert.equal(url.searchParams.has("starting_after"), false);
        return page([subscription("sub_one")], true);
      }
      assert.equal(count, 2);
      assert.equal(url.searchParams.get("starting_after"), "sub_one");
      return page([subscription("sub_legacy", { customer: { id: "cus_owner" }, metadata: { sub: "ath-owner" }, items: { data: [{ price: "price_aerobeat" }], has_more: false } }), subscription("sub_old", { status: "canceled" })]);
    }
    assert.equal(method, "DELETE");
    assert.ok(count > 2, "all list pages fetched before mutation");
    assert.equal(body, undefined);
    assert.deepEqual([...url.searchParams], [["invoice_now", "false"], ["prorate", "false"]]);
    return response({ id: url.pathname.split("/").at(-1), status: "canceled" });
  });
  assert.deepEqual(await billing.cancelAccount(athlete), { canceledSubscriptionIds: ["sub_one", "sub_legacy"], alreadyCanceledSubscriptionIds: ["sub_old"], skippedSubscriptionIds: [] });
  assert.equal(calls.length, 4);
  assert.ok(calls.every(c => !/invoice|refund|charge|customer/.test(c.url.pathname)));
});

test("never cancels foreign ownership, customer, product or ambiguous mappings", async () => {
  const foreign = [
    subscription("sub_other_owner", { metadata: { athlete: "someone-else" } }),
    subscription("sub_other_legacy", { metadata: { sub: "someone-else" } }),
    subscription("sub_no_owner", { metadata: {} }),
    subscription("sub_conflict", { metadata: { athlete: "ath-owner", sub: "other" } }),
    subscription("sub_other_customer", { customer: "cus_foreign" }),
    subscription("sub_other_product", { items: { data: [{ price: { id: "price_foreign" } }], has_more: false } }),
    subscription("sub_mixed", { items: { data: [{ price: { id: "price_aerobeat" } }, { price: { id: "price_foreign" } }], has_more: false } }),
    subscription("sub_incomplete_items", { items: { data: [{ price: { id: "price_aerobeat" } }], has_more: true } }),
    subscription("sub_empty_items", { items: { data: [], has_more: false } }),
  ];
  const { billing, calls } = provider(({ method }) => {
    assert.equal(method, "GET");
    return page(foreign);
  });
  assert.deepEqual(await billing.cancelAccount(athlete), { ...empty, skippedSubscriptionIds: foreign.map(s => s.id) });
  assert.equal(calls.length, 1);
});

test("retry after partial cancellation skips already canceled subscriptions", async () => {
  let firstCanceled = false;
  let failSecond = true;
  const { billing, calls } = provider(({ url, method }) => {
    if (method === "GET") return page([subscription("sub_first", { status: firstCanceled ? "canceled" : "active" }), subscription("sub_second")]);
    if (url.pathname.endsWith("sub_first")) {
      firstCanceled = true;
      return response({ id: "sub_first", status: "canceled" });
    }
    if (failSecond) return response({ error: { message: "provider unavailable" } }, 503);
    return response({ id: "sub_second", status: "canceled" });
  });
  await assert.rejects(() => billing.cancelAccount(athlete), { code: "internal", message: "payments: provider unavailable" });
  failSecond = false;
  assert.deepEqual(await billing.cancelAccount(athlete), { canceledSubscriptionIds: ["sub_second"], alreadyCanceledSubscriptionIds: ["sub_first"], skippedSubscriptionIds: [] });
  assert.equal(calls.filter(c => c.method === "DELETE" && c.url.pathname.endsWith("sub_first")).length, 1);
});

test("provider list, transport, later-page and malformed response failures propagate", async () => {
  for (const respond of [
    () => response({ error: { message: "denied" } }, 401),
    () => { throw new Error("offline transport failure"); },
    () => response({ data: [] }),
    () => page([], true),
    () => page([subscription("sub_repeat")], true),
    ({ url }) => url.searchParams.has("starting_after") ? response({ error: { message: "page failed" } }, 500) : page([subscription("sub_one")], true),
  ]) {
    const { billing, calls } = provider(respond);
    await assert.rejects(() => billing.cancelAccount(athlete));
    assert.ok(calls.every(c => c.method === "GET"), "no mutations until all pages are known");
  }
});

test("DELETE errors and unconfirmed cancellation never return success", async () => {
  for (const canceled of [
    response({ error: { message: "no cancel" } }, 400),
    response({ id: "sub_one", status: "active" }),
    response({ id: "sub_wrong", status: "canceled" }),
  ]) {
    const { billing } = provider(({ method }) => method === "GET" ? page([subscription("sub_one")]) : canceled);
    await assert.rejects(() => billing.cancelAccount(athlete), { code: "internal" });
  }
});
