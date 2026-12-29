// @ts-check
// Stripe payments for AeroBeat. Implements the service's BillingProvider seam.
//
// Works in AeroBeat athlete ids only; it never sets tiers. The service decides what an
// entitlement means. Plain fetch, no SDK.
//
// - checkout: Stripe-hosted payment page. The athlete id rides on the Checkout Session
//   (client_reference_id) and the subscription (metadata.athlete).
// - portal: Stripe-hosted page to cancel or change card.
// - returnPath (checkout, portal): optional same-site path the athlete returns to, e.g. the
//   game. Only a plain path is accepted and it is always appended to siteUrl, so it can never
//   name another host; anything else returns to the site root.
// - interpret: verify a webhook signature (HMAC, 5-minute window) and report whether the
//   athlete is now entitled to the paid plan, plus subscription facts to store
//   (id, status, current period end, cancel-at-period-end, price).

import { createHmac, timingSafeEqual } from "node:crypto";

const API = "https://api.stripe.com/v1";
// past_due: Stripe is still retrying the card, so access continues meanwhile.
const ENTITLED = new Set(["active", "trialing", "past_due"]);

/** A same-site return path, or null (use the site root) for anything else. @param {unknown} p */
export function safeReturnPath(p) {
  return typeof p === "string" && /^\/[A-Za-z0-9._\/-]{0,200}$/.test(p) && !p.includes("//") && !p.includes("..") ? p : null;
}

/**
 * Subscription facts the athlete can see about their own plan (ids stay server-side).
 * @typedef {{subscriptionId: string, status?: string | null, currentPeriodEnd?: string | null, cancelAtPeriodEnd?: boolean, priceId?: string | null, eventAt: number | null}} SubscriptionFacts
 */

/** @param {unknown} v Stripe expandable field: id string or object. */
const idOf = (v) => (typeof v === "string" && v ? v : typeof (/** @type {any} */ (v)?.id) === "string" ? /** @type {any} */ (v).id : null);
/** @param {unknown} s Unix seconds -> ISO, else null. */
const iso = (s) => (typeof s === "number" && Number.isFinite(s) && s > 0 ? new Date(s * 1000).toISOString() : null);

/**
 * From a Stripe Subscription object. Since API 2025-03-31.basil the billing period lives
 * on each item, older versions keep it top-level; the webhook endpoint's API version
 * decides which shape arrives, so read both. A portal cancel in flexible billing mode
 * sets only `cancel_at` (never after the period end), so either flag means "ends at
 * currentPeriodEnd".
 * @param {any} sub
 * @returns {Omit<SubscriptionFacts, "eventAt">}
 */
function subscriptionFacts(sub) {
  const items = Array.isArray(sub.items?.data) ? sub.items.data : [];
  const itemEnds = items.map((/** @type {any} */ i) => i?.current_period_end).filter((/** @type {unknown} */ e) => typeof e === "number" && Number.isFinite(e));
  const end = typeof sub.current_period_end === "number" ? sub.current_period_end : itemEnds.length ? Math.max(...itemEnds) : null;
  return {
    subscriptionId: sub.id,
    status: typeof sub.status === "string" ? sub.status : null,
    currentPeriodEnd: iso(end),
    cancelAtPeriodEnd: sub.status !== "canceled" && (sub.cancel_at_period_end === true || (typeof sub.cancel_at === "number" && sub.cancel_at > 0)),
    priceId: idOf(items[0]?.price) ?? idOf(sub.plan) ?? null,
  };
}

/**
 * @param {{secretKey: string, webhookSecret: string, priceId: string, siteUrl?: string, fetch?: typeof globalThis.fetch, now?: () => number}} o
 */
export function createStripeBillingProvider({ secretKey, webhookSecret, priceId, siteUrl = "https://www.aerobeat-workouts.com", fetch = globalThis.fetch, now = Date.now }) {
  /** @param {string} path @param {Record<string, string>} [form] @param {string} [idempotencyKey] @param {string} [method] */
  async function call(path, form, idempotencyKey, method = form ? "POST" : "GET") {
    const res = await fetch(`${API}${path}`, {
      method,
      headers: { authorization: `Bearer ${secretKey}`, ...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}), ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}) },
      body: form ? new URLSearchParams(form).toString() : undefined,
    });
    const body = /** @type {any} */ (await res.json());
    if (!res.ok) throw Object.assign(new Error(`payments: ${body?.error?.message ?? res.status}`), { code: "internal" });
    return body;
  }

  /** @param {{athleteId: string, email?: string, billingRef?: string}} athlete */
  async function customerFor(athlete) {
    if (athlete.billingRef) return athlete.billingRef;
    const c = await call("/customers", { ...(athlete.email ? { email: athlete.email } : {}), "metadata[athlete]": athlete.athleteId });
    return /** @type {string} */ (c.id);
  }

  return {
    /**
     * @param {{athleteId: string, email?: string, billingRef?: string}} athlete
     * @param {{trialDays?: number, returnPath?: string}} [opts]  trialDays: a referred friend's free first month.
     *   returnPath: same-site path to return to (see safeReturnPath); default the site root.
     */
    async checkout(athlete, opts = {}) {
      const billingRef = await customerFor(athlete);
      const back = `${siteUrl}${safeReturnPath(opts.returnPath) ?? "/"}`;
      const session = await call("/checkout/sessions", {
        mode: "subscription",
        customer: billingRef,
        client_reference_id: athlete.athleteId,
        "line_items[0][price]": priceId,
        "line_items[0][quantity]": "1",
        "subscription_data[metadata][athlete]": athlete.athleteId,
        ...(opts.trialDays ? { "subscription_data[trial_period_days]": String(opts.trialDays) } : {}),
        allow_promotion_codes: "true",
        success_url: `${back}?billing=success`,
        cancel_url: `${back}?billing=cancelled`,
      });
      return { url: /** @type {string} */ (session.url), billingRef };
    },

    /** The athlete's Stripe customer, created if missing (referral credits for free inviters). */
    ensureCustomer: customerFor,

    /**
     * Facts the referral rules need, from Stripe itself: latest subscription status, the first
     * invoice that took money, whether any charge was refunded or disputed, and card
     * fingerprints (self-referral check).
     * @param {string} customer
     */
    async referralFacts(customer) {
      const subs = (await call(`/subscriptions?customer=${encodeURIComponent(customer)}&status=all&limit=10`)).data ?? [];
      const invoices = ((await call(`/invoices?customer=${encodeURIComponent(customer)}&status=paid&limit=100`)).data ?? [])
        .filter((/** @type {any} */ i) => i.amount_paid > 0)
        .sort((/** @type {any} */ a, /** @type {any} */ b) => (a.status_transitions?.paid_at ?? a.created) - (b.status_transitions?.paid_at ?? b.created));
      const charges = (await call(`/charges?customer=${encodeURIComponent(customer)}&limit=100`)).data ?? [];
      const latest = subs.sort((/** @type {any} */ a, /** @type {any} */ b) => b.created - a.created)[0];
      const first = invoices[0];
      return {
        subscriptionStatus: latest?.status ?? null,
        everSubscribed: subs.length > 0,
        firstPaidAt: first ? (first.status_transitions?.paid_at ?? first.created) * 1000 : null,
        refundedOrDisputed: charges.some((/** @type {any} */ c) => c.amount_refunded > 0 || c.refunded || c.disputed),
        cardFingerprints: [...new Set(charges.map((/** @type {any} */ c) => c.payment_method_details?.card?.fingerprint).filter(Boolean))],
      };
    },

    /**
     * Customer balance adjustment: negative cents is a credit (applied to the next invoice),
     * positive a debit (reversal). Idempotent by key, so a retry never pays twice.
     * @param {string} customer @param {number} cents @param {string} key @param {string} description
     */
    async adjustBalance(customer, cents, key, description) {
      const t = await call(`/customers/${encodeURIComponent(customer)}/balance_transactions`, { amount: String(cents), currency: "usd", description }, key);
      return { id: /** @type {string} */ (t.id) };
    },

    /**
     * Cancel only unambiguously owned AeroBeat subscriptions, without invoicing or
     * proration. Identity and billingRef must come from the authenticated server account.
     * No customer discovery/creation or legacy identity translation is performed.
     * Skipped ids are intentionally not asserted canceled: foreign, untagged,
     * conflicting legacy tags, mixed prices, or incomplete item lists stay untouched.
     * @param {{athleteId: string, billingRef?: string}} athlete
     * @returns {Promise<{canceledSubscriptionIds: string[], alreadyCanceledSubscriptionIds: string[], skippedSubscriptionIds: string[]}>}
     */
    async cancelAccount(athlete) {
      if (typeof athlete?.athleteId !== "string" || !athlete.athleteId) {
        throw Object.assign(new Error("account cancellation requires an athlete id"), { code: "invalid_request" });
      }
      const result = { canceledSubscriptionIds: [], alreadyCanceledSubscriptionIds: [], skippedSubscriptionIds: [] };
      if (!athlete.billingRef) return result;
      if (typeof athlete.billingRef !== "string" || typeof priceId !== "string" || !priceId) {
        throw Object.assign(new Error("account cancellation requires existing customer and configured price"), { code: "internal" });
      }
      const fail = () => { throw Object.assign(new Error("payments: invalid subscription response"), { code: "internal" }); };
      // Read all pages before mutations so cancelling cannot disturb list traversal.
      const subscriptions = [];
      const seen = new Set();
      let cursor;
      do {
        const query = new URLSearchParams({ customer: athlete.billingRef, status: "all", limit: "100", ...(cursor ? { starting_after: cursor } : {}) });
        const page = await call(`/subscriptions?${query}`);
        if (!Array.isArray(page.data) || typeof page.has_more !== "boolean") fail();
        for (const sub of page.data) {
          if (typeof sub?.id !== "string" || !sub.id || seen.has(sub.id)) fail();
          seen.add(sub.id);
          subscriptions.push(sub);
        }
        if (!page.has_more) break;
        if (!page.data.length) fail();
        cursor = page.data.at(-1).id;
      } while (true);
      for (const sub of subscriptions) {
        const customer = typeof sub.customer === "string" ? sub.customer : sub.customer?.id;
        const owner = sub.metadata?.athlete ?? sub.metadata?.sub;
        const conflictingLegacyOwner = sub.metadata?.athlete != null && sub.metadata?.sub != null && sub.metadata.athlete !== sub.metadata.sub;
        const items = sub.items?.data;
        // Mixed-product or incompletely expanded item lists are not safe to cancel.
        const onlyAeroBeat = Array.isArray(items) && items.length > 0 && sub.items.has_more === false && items.every(item => (typeof item.price === "string" ? item.price : item.price?.id) === priceId);
        if (customer !== athlete.billingRef || owner !== athlete.athleteId || conflictingLegacyOwner || !onlyAeroBeat) {
          result.skippedSubscriptionIds.push(sub.id);
          continue;
        }
        if (sub.status === "canceled") {
          result.alreadyCanceledSubscriptionIds.push(sub.id);
          continue;
        }
        // Stripe DELETE parameters explicitly suppress a final invoice and proration.
        const canceled = await call(`/subscriptions/${encodeURIComponent(sub.id)}?invoice_now=false&prorate=false`, undefined, undefined, "DELETE");
        if (canceled.id !== sub.id || canceled.status !== "canceled") fail();
        result.canceledSubscriptionIds.push(sub.id);
      }
      return result;
    },

    /** @param {{billingRef?: string}} athlete @param {{returnPath?: string}} [opts] */
    async portal(athlete, opts = {}) {
      if (!athlete.billingRef) throw Object.assign(new Error("no subscription to manage"), { code: "provider_not_found" });
      const path = safeReturnPath(opts.returnPath);
      // Without a valid path the portal returns to the plain site root, as before.
      const return_url = path ? `${siteUrl}${path}?billing=portal` : `${siteUrl}/`;
      const session = await call("/billing_portal/sessions", { customer: athlete.billingRef, return_url });
      return { url: /** @type {string} */ (session.url) };
    },

    /**
     * @param {Uint8Array | string} rawBody exact bytes Stripe sent
     * @param {string | undefined} signature `Stripe-Signature` header
     * @returns {{athleteId: string, entitled: boolean | null, event: string, subscription?: SubscriptionFacts} | null}
     *   entitled null: no tier change (customer.subscription.created).
     *   subscription: facts to store on the athlete; checkout carries only the id.
     */
    interpret(rawBody, signature) {
      const raw = typeof rawBody === "string" ? rawBody : Buffer.from(rawBody).toString("utf8");
      const fields = String(signature ?? "").split(",");
      const t = Number(fields.find((p) => p.startsWith("t="))?.slice(2));
      const sigs = fields.filter((p) => p.startsWith("v1=")).map((p) => p.slice(3));
      if (!t || !sigs.length) throw Object.assign(new Error("missing payment signature"), { code: "unauthenticated" });
      if (Math.abs(now() / 1000 - t) > 300) throw Object.assign(new Error("stale payment event"), { code: "unauthenticated" });
      const expected = createHmac("sha256", webhookSecret).update(`${t}.${raw}`).digest();
      const ok = sigs.some((s) => { const b = Buffer.from(s, "hex"); return b.length === expected.length && timingSafeEqual(b, expected); });
      if (!ok) throw Object.assign(new Error("bad payment signature"), { code: "unauthenticated" });

      const event = JSON.parse(raw);
      const obj = event.data?.object ?? {};
      const eventAt = Number.isFinite(event.created) ? event.created : null;
      if (event.type === "checkout.session.completed") {
        if (!obj.client_reference_id || obj.mode !== "subscription") return null;
        const subscriptionId = idOf(obj.subscription);
        return { athleteId: obj.client_reference_id, entitled: true, event: event.type,
          ...(subscriptionId ? { subscription: { subscriptionId, eventAt } } : {}) };
      }
      if (event.type === "customer.subscription.created" || event.type === "customer.subscription.updated" || event.type === "customer.subscription.deleted") {
        // `sub` is the key used before AeroBeat-owned athlete ids (same value for migrated athletes).
        const athleteId = obj.metadata?.athlete ?? obj.metadata?.sub;
        if (!athleteId) return null;
        // Tier behaviour predates `created`: it records facts only; checkout grants access.
        const entitled = event.type === "customer.subscription.created" ? null : event.type === "customer.subscription.updated" && ENTITLED.has(obj.status);
        return { athleteId, entitled, event: event.type, ...(typeof obj.id === "string" && obj.id ? { subscription: { ...subscriptionFacts(obj), eventAt } } : {}) };
      }
      return null;
    },
  };
}
