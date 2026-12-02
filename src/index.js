// @ts-check
// Stripe payments for AeroBeat. Implements the service's BillingProvider seam.
//
// Works in AeroBeat athlete ids only; it never sets tiers. The service decides what an
// entitlement means. Plain fetch, no SDK: four calls.
//
// - checkout: Stripe-hosted payment page. The athlete id rides on the Checkout Session
//   (client_reference_id) and the subscription (metadata.athlete).
// - portal: Stripe-hosted page to cancel or change card.
// - interpret: verify a webhook signature (HMAC, 5-minute window) and report whether the
//   athlete is now entitled to the paid plan.

import { createHmac, timingSafeEqual } from "node:crypto";

const API = "https://api.stripe.com/v1";
// past_due: Stripe is still retrying the card, so access continues meanwhile.
const ENTITLED = new Set(["active", "trialing", "past_due"]);

/**
 * @param {{secretKey: string, webhookSecret: string, priceId: string, siteUrl?: string, fetch?: typeof globalThis.fetch, now?: () => number}} o
 */
export function createStripeBillingProvider({ secretKey, webhookSecret, priceId, siteUrl = "https://www.aerobeat-workouts.com", fetch = globalThis.fetch, now = Date.now }) {
  /** @param {string} path @param {Record<string, string>} [form] @param {string} [idempotencyKey] */
  async function call(path, form, idempotencyKey) {
    const res = await fetch(`${API}${path}`, {
      method: form ? "POST" : "GET",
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
     * @param {{trialDays?: number}} [opts]  trialDays: a referred friend's free first month.
     */
    async checkout(athlete, opts = {}) {
      const billingRef = await customerFor(athlete);
      const session = await call("/checkout/sessions", {
        mode: "subscription",
        customer: billingRef,
        client_reference_id: athlete.athleteId,
        "line_items[0][price]": priceId,
        "line_items[0][quantity]": "1",
        "subscription_data[metadata][athlete]": athlete.athleteId,
        ...(opts.trialDays ? { "subscription_data[trial_period_days]": String(opts.trialDays) } : {}),
        allow_promotion_codes: "true",
        success_url: `${siteUrl}/?billing=success`,
        cancel_url: `${siteUrl}/?billing=cancelled`,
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

    /** @param {{billingRef?: string}} athlete */
    async portal(athlete) {
      if (!athlete.billingRef) throw Object.assign(new Error("no subscription to manage"), { code: "provider_not_found" });
      const session = await call("/billing_portal/sessions", { customer: athlete.billingRef, return_url: `${siteUrl}/` });
      return { url: /** @type {string} */ (session.url) };
    },

    /**
     * @param {Uint8Array | string} rawBody exact bytes Stripe sent
     * @param {string | undefined} signature `Stripe-Signature` header
     * @returns {{athleteId: string, entitled: boolean, event: string} | null}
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
      if (event.type === "checkout.session.completed") {
        return obj.client_reference_id && obj.mode === "subscription" ? { athleteId: obj.client_reference_id, entitled: true, event: event.type } : null;
      }
      if (event.type === "customer.subscription.updated" || event.type === "customer.subscription.deleted") {
        // `sub` is the key used before AeroBeat-owned athlete ids (same value for migrated athletes).
        const athleteId = obj.metadata?.athlete ?? obj.metadata?.sub;
        if (!athleteId) return null;
        return { athleteId, entitled: event.type === "customer.subscription.updated" && ENTITLED.has(obj.status), event: event.type };
      }
      return null;
    },
  };
}
