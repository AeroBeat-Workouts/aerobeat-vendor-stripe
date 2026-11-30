# aerobeat-vendor-stripe

Stripe payments for AeroBeat. Implements the `BillingProvider` seam from
`aerobeat-bsgen-service` (`src/seams/accounts.js`):

- `checkout(athlete)`: Stripe-hosted payment page; returns its URL and the Stripe
  customer id to store as the athlete's `billingRef`.
- `portal(athlete)`: Stripe-hosted page to cancel or change card.
- `interpret(rawBody, signature)`: verifies a webhook (HMAC, 5-minute window) and
  reports `{athleteId, entitled}`.

It never sets tiers; the service decides what entitlement means (and never demotes an
admin). Account: Gambit Games LLC; product "AeroBeat Premium", $5/month. Keys and the
webhook secret live in AWS Secrets Manager (`aerobeat-stripe` live,
`aerobeat-stripe-test` sandbox).
