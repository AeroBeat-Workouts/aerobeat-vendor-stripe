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
  /** @param {string} path @param {Record<string, string>} [form] */
  async function call(path, form) {
    const res = await fetch(`${API}${path}`, {
      method: form ? "POST" : "GET",
      headers: { authorization: `Bearer ${secretKey}`, ...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}) },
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
    /** @param {{athleteId: string, email?: string, billingRef?: string}} athlete */
    async checkout(athlete) {
      const billingRef = await customerFor(athlete);
      const session = await call("/checkout/sessions", {
        mode: "subscription",
        customer: billingRef,
        client_reference_id: athlete.athleteId,
        "line_items[0][price]": priceId,
        "line_items[0][quantity]": "1",
        "subscription_data[metadata][athlete]": athlete.athleteId,
        allow_promotion_codes: "true",
        success_url: `${siteUrl}/?billing=success`,
        cancel_url: `${siteUrl}/?billing=cancelled`,
      });
      return { url: /** @type {string} */ (session.url), billingRef };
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
