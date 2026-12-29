# aerobeat-vendor-stripe

Stripe payments for AeroBeat. Implements the `BillingProvider` seam from
`aerobeat-bsgen-service` (`src/seams/accounts.js`):

- `checkout(athlete)`: Stripe-hosted payment page; returns its URL and the Stripe
  customer id to store as the athlete's `billingRef`.
- `portal(athlete)`: Stripe-hosted page to cancel or change card.
- Both take an optional `{returnPath}`: a same-site path such as `/play/` (letters,
  digits, `.`, `_`, `-`, `/`; no `//` or `..`; at most 201 characters). It is appended to
  the site URL, so it can never name another host. Checkout then returns to
  `<site><path>?billing=success` or `?billing=cancelled`, and the portal to
  `<site><path>?billing=portal`. A missing or rejected path returns to the site root as before.
- `interpret(rawBody, signature)`: verifies a webhook (HMAC, 5-minute window) and
  reports `{athleteId, entitled}`.

It never sets tiers; the service decides what entitlement means (and never demotes an
admin). Account: Gambit Games LLC; product "AeroBeat Premium", $5/month. Keys and the
webhook secret live in AWS Secrets Manager (`aerobeat-stripe` live,
`aerobeat-stripe-test` sandbox).

## License

The code is [MIT](LICENSE), Copyright (c) 2026 Gambit Games LLC.

AeroBeat, the AeroBeat logo and AeroBeat art are trademarks of Gambit Games LLC. The open-source license covers the code only and grants no right to use the AeroBeat name or branding; forks must use a different name.
