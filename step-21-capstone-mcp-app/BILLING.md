# Billing: plans, usage and Stripe

## The three plans

The plans are rows in the Neon `plans` table (migration `0017_billing.sql`). Usage is counted in units: most tool calls cost 1.

| Plan | Units a month | Price | Who it is for |
| --- | --- | --- | --- |
| Free | 1,000 | $0 | Trying Stockroom; a few people asking a few questions a day |
| Team | 10,000 | $19 a month | A small distributor's sales team using it every day |
| Business | 100,000 | $79 a month | Larger teams, many reports and imports |

**What costs more than 1 unit**, because it makes the Workflow, the queue and Neon do real work:

- **Reports** cost 20 units per calendar month they cover. A one-year report is 240 units.
- **Imports** cost 1 unit per started block of 10 rows. The largest import, 1,000 rows, is 100 units.

**Free tools.** `get_my_plan`, `upgrade_plan`, `who_am_i` and `list_my_companies` cost nothing. A company at its limit can always see why and upgrade.

### Do the limits cover the costs?

At bootcamp scale the running costs are:

- Workers Paid at $5 a month, with 10 million requests included;
- the Neon free tier, or about $19 a month for a paid compute;
- Durable Objects, Queues and Workflows, which cost cents at these volumes.

A busy Team company uses 10,000 calls a month. That is about 10,000 Worker requests, about 10,000 short Neon transactions and a few Durable Object calls each, well under a dollar of platform cost. So $19 covers its share with room for support and Stripe's fee (2.9% plus 30 cents).

The free plan is capped at 1,000 units so that a free company can never cost more than a few cents. The business plan's 100,000 units stay under one percent of the Workers request allowance.

## Where the plan is checked

1. **Once per request**, in the `/mcp` guard (`src/index.ts`). The company's plan is read, after the token and membership:
   - from KV, where it is cached for at most 60 seconds under `org:<orgId>:plan`;
   - or else from Neon.

   The webhook deletes that KV key when the plan changes.
2. **On every tool call**, `meterTools` (`src/billing/meter.ts`) wraps every tool except the free ones, like the rate limit does. A new tool is metered by default.
   - It works out the call's cost.
   - A call that uses a fifth or more of the plan asks the user first. On the free plan, a year-long report is 240 of 1,000 units.
   - It then spends the units in the company's `CompanyUsage` Durable Object.
3. **In background work.** Reports and imports carry the plan they were started on.
   - **The Workflow** re-reads the company's plan from Neon (never the cache) at the start, after a size confirmation, before saving and before publishing.
   - **The import consumer** does the same before every row.

   If the company has dropped below the starting plan, the work stops with a clear reason. A paid subscription that ends while a report waits for approval is the typical case.

## Where usage is counted

`CompanyUsage` (`src/state/company-usage.ts`) has one object per company, named `org:<orgId>` with the tenant helper. It keeps one count per month (UTC).

The object runs one call at a time, and its storage calls hold its input gate. So twenty calls arriving together against five remaining units let exactly five through. The test proves this.

Counts reset on the first of each month, and counts older than three months are deleted.

## How payment happens (outside the chat)

- **Checkout.** Stripe Checkout runs in test mode only. `stripeApi` refuses any key that does not start with `sk_test_` or `rk_test_`. Card details are typed only on Stripe's own page.
- **Where an upgrade starts:**
  - `upgrade_plan` (owners and admins) answers `input_required` with a URL-mode elicitation that opens Checkout. Clients without elicitation get the link in the result instead.
  - The limit message and the `get_my_plan` widget carry an upgrade link, `/billing/checkout?t=...`. The token is sealed with HMAC (the `CONFIRMATION_SECRET`) and names the company, the admin, the plan and a one-hour expiry. Opening it re-checks that the person is still an admin, creates the session on the server and redirects to Stripe.
- **Each Checkout session** is created on the server for the signed-in company and recorded in `checkout_sessions` against that company before anyone is sent to Stripe.
- **The plan changes only when Stripe's webhook says so.** At `POST /billing/stripe-webhook`:
  1. It verifies Stripe's signature over the raw body, within five minutes.
  2. It finds the company through one narrow lookup. With no company set, `app.billing_lookup` set to the session ID lets the `billing_lookup` policy show that one row. The webhook never reads the company from metadata or `client_reference_id`.
  3. It sets the tenant with `forTenant`, and in one transaction:
     - stores the event ID, so a redelivery is a no-op;
     - skips an event older than the last one applied;
     - takes the plan from our own session record;
     - updates `company_plans`.
  4. It clears the cached plan.
- **Cancellation.** `customer.subscription.deleted` (or an update to `canceled`, `unpaid` or `incomplete_expired`) moves the company back to the free plan, found by its stored subscription ID.

## Settings

| Setting | Where | Meaning |
| --- | --- | --- |
| `STRIPE_SECRET_KEY` | secret | Test-mode key, `sk_test_...` |
| `STRIPE_WEBHOOK_SECRET` | secret | The webhook endpoint's signing secret, `whsec_...` |
| `STRIPE_PRICE_TEAM`, `STRIPE_PRICE_BUSINESS` | vars | Price IDs printed by `npm run stripe:setup` |
| `DEFAULT_PLAN` | vars | The plan of a company with no row: `free` (tests use `business`, so earlier steps' tests are not limited) |
| `SHOW_UPGRADES` | vars | `false` for the ChatGPT listing: limits stay, upgrade links, plan lists and `upgrade_plan` go |
