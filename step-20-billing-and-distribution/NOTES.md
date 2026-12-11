# Step 20: Billing and Distribution

Live MCP URL: https://learn-mcp-step-20.saqib-shabbir.workers.dev/mcp

## What I did

- **Plans.** Three plans in Neon: Free (1,000 units a month), Team (10,000, $19) and Business (100,000, $79).
  - Most tool calls cost 1 unit.
  - Reports cost 20 units per month they cover, and imports 1 unit per 10 rows, because those make the Workflow, the queue and Neon do real work.
  - `BILLING.md` has the costs behind the prices, and where each check happens.
- **Usage, per company.** Counted in a new Durable Object, `CompanyUsage`, named `org:<orgId>` with the tenant helper. A wrapper checks it on every tool call, like the rate limit, so a new tool is metered by default.
  - Only `get_my_plan`, `upgrade_plan`, `who_am_i` and `list_my_companies` are free, so a company at its limit can still see why and upgrade.
  - At the limit, a tool returns a clear message: what happened, that nothing was done, when usage resets, and for an admin a signed upgrade link that opens Stripe outside the chat.
- **Stripe, test mode only.** The client refuses any key that is not `sk_test_` or `rk_test_`.
  - **`upgrade_plan`** (owners and admins) creates the Checkout session on the server and records it against the company in Neon. It then answers `input_required` with a URL-mode elicitation that opens Checkout. Clients without elicitation get the link instead.
  - **Cards.** Card details are only ever typed on Stripe's page.
- **The webhook** is the only thing that changes a plan. It:
  - verifies Stripe's signature;
  - finds the company through one narrow lookup;
  - stores each event ID once;
  - ignores events older than the last change.
- **Costly actions.** A call that uses a fifth or more of the plan (a year-long report on Free is 240 of 1,000 units) asks first. It reuses the step 16 confirmation: a form-mode elicitation with a sealed requestState, or the two-call fallback. It says how much of the monthly limit it uses.
- **Background work.** Reports and imports carry the plan they started on, and re-read the company's plan from Neon at each run-time check. A cancellation while a report waits for approval, or while import rows are queued, stops the work with a clear reason.
- **Annotations.** Every tool now lists its title and all three hints as explicit booleans, because both directories check them.
- **`DISTRIBUTION.md`** has:
  - the completed checklist for both directories;
  - a privacy policy and terms draft;
  - the reviewer test account plan and the screenshots;
  - what is still missing.
- **The ChatGPT listing** is a second deployment with `SHOW_UPGRADES=false`. The limits stay. Plans, upgrade links and `upgrade_plan` go, because OpenAI's guidelines (section 5.1) do not allow a listed plugin to show plans or link to checkout.
- **Tests.** 222 tests in 20 files pass. The new `test/billing.test.ts` proves the six billing cases:
  1. a member's upgrade is refused (and so is an upgrade link minted before the demotion);
  2. a webhook for company A's session cannot change company B's plan, even with B in the metadata and `client_reference_id`;
  3. the same event twice changes the plan once;
  4. an older event after a newer one is recorded but changes nothing;
  5. twenty calls at once with five units left let exactly five through;
  6. a cancellation stops a report waiting for approval, and a queued import, at their next check.

  The tenant matrix now covers the three billing tables. A test also shows the webhook's lookup sees exactly one row and can write nothing.

## One tool end to end: upgrade_plan

1. An admin says "upgrade us to Team".
2. The guard has already:
   - verified the token, its audience and `stockroom:read`;
   - resolved the company and role from the membership table;
   - read the company's plan from KV or Neon.
3. The scope check requires `stockroom:write`, because `upgrade_plan` is in `WRITE_TOOLS`.
4. The tool refuses anyone who is not an owner or admin, and refuses a plan that is not bigger than the current one.
5. It asks Stripe for a Checkout session for the Team price. No company or user ID goes to Stripe.
6. It stores the session ID in `checkout_sessions` against the company, as the admin who started it.
7. It returns `input_required` with a URL elicitation, so Claude opens Stripe's page in the browser.
8. After payment, Stripe calls `/billing/stripe-webhook`. The webhook:
   - checks the signature;
   - looks the session up, sees our row and so learns the company;
   - sets the tenant and applies the plan from our row in one transaction;
   - clears the cached plan.
9. The next call, `get_my_plan`, shows Team.

## One tenant-isolation decision

The webhook has no signed-in user, and forced row-level security hides every billing row. I did not give the connector role a way around that. Instead:

- a second, read-only policy on `checkout_sessions` and `company_plans` shows a row only when `app.billing_lookup` equals that row's session ID or subscription ID;
- `lookupBillingOwner` in `src/sales/db.ts` sets that, and returns only the company;
- the change is then made through `forTenant` with that company, like any write.

So the webhook can learn one company from one ID it was sent and verified, and nothing else. The company is never taken from Stripe metadata, which a client could set. Usage is counted in an object named from the verified company only, so one company's calls never count against another's.

## Deploy status

Deployed on 10 December 2026 to my second Cloudflare account, subdomain `saqib-shabbir`. My first account had reached the Workers Free plan's 10 D1 databases and 10 Hyperdrive configs, and steps 14 to 21 need 12 more D1 databases and 22 more Hyperdrive configs. `docs/costs-and-cleanup.md` allows a second account and Workers Paid, so steps 1 to 13 stay live on the first account, and I moved the second account to Workers Paid ($5 a month) so all of steps 14 to 21 fit on it. I set an email alert at $7 on Workers and on Durable Objects, without blocking usage, so the servers stay up while they are graded.

The step has its own resources, none shared with another step:

- Neon branch `step-20` in `learn-mcp-steps-14-plus`, and `step-20` in `learn-mcp-tenant-enterprise-2` for the enterprise company, both built from this step's migrations;
- Hyperdrive configs `learn-mcp-step-20` and `learn-mcp-step-20-tenant-enterprise`, query caching off, connecting as `stockroom_app` (no BYPASSRLS);
- D1 `learn-mcp-step-20-auth` with the auth migrations, and KV `learn-mcp-step-20-cache`, plus the step's queues and their dead-letter queues;
- fresh `BETTER_AUTH_SECRET` and `CONFIRMATION_SECRET` (32 random bytes each), set with `wrangler secret`.

Staging (`learn-mcp-step-20-staging`) has a second, separate set: Neon branch `step-20-staging` in `learn-mcp-steps-staging` and in `learn-mcp-tenant-enterprise-3`, its own Hyperdrive, D1 `learn-mcp-step-20-staging-auth`, KV, queues, Workflow and secrets.

**Check.** `POST /mcp` without a token answers 401, and `/.well-known/oauth-protected-resource` names this URL, on production and staging.

**Stripe is connected in test mode.** `npm run stripe:setup` created the Team and Business prices in my Stripe sandbox, and their IDs are in `wrangler.jsonc` for both environments. Each environment has its own webhook endpoint at `/billing/stripe-webhook`, and so its own signing secret, set with `wrangler secret` together with `STRIPE_SECRET_KEY`. I checked each endpoint live: a request with no signature gets 400, and one signed with that endpoint's secret gets 200.

**The test-mode upgrade works end to end.** From the plan card in ChatGPT I pressed Upgrade on Stripe. ChatGPT asked before opening the link, and my server's signed `/billing/checkout` link sent me to Stripe's sandbox Checkout for Stockroom Team. I paid with Stripe's test card 4242 4242 4242 4242 on Stripe's page and landed on my `/billing/done` page. Within seconds Stripe's signed webhook had moved my company from Free to Team: `get_my_plan` then showed Team, 10,000 units a month, status active. Stripe showed the price in PKR (5,461.51) because it converts $19 for a Pakistani card holder; the plan itself is priced in dollars.

## Tested in Claude and ChatGPT

- **Claude:** I added a custom connector with the `/mcp` URL, signed in with my Stockroom account and allowed access. I asked which plan my company is on, how much we have used and what upgrading would give us. `get_my_plan` showed the plan card: Free, 1,000 units a month, none used, resetting on 2027-01-01, the Team plan at $19 a month for 10,000 units and the Business plan at $79 a month for 100,000 units, with an Upgrade on Stripe button that opens Stripe's own page. The first run showed that the text summary did not list the other plans, so Claude could not compare them. I added the plan list to the text in steps 20 and 21 and redeployed. Claude then explained that Team gives ten times the units and Business a hundred times (`claude.png`).
- **ChatGPT:** I asked which plan we are on and what plans there are. The plan card opened in ChatGPT: Free, 0 of 1,000 units used, and the Team ($19) and Business ($79) plans with the Upgrade on Stripe button. Used is 0 because get_my_plan, upgrade_plan and who_am_i are free tools by design. Screenshot: `chatgpt.png`.

## Reflection

- **What I learned:** billing is mostly about who is allowed to say the plan changed. The chat, the widget and the client never decide it; only a signed event from Stripe, matched to our own record, does.
- **What was hard:** finding the company for a webhook that has no user, without opening a hole in row-level security. A read-only policy keyed on the one ID made the lookup exact, and the tests show it sees one row and can write nothing.
- **What I will learn next on my own:** the Stripe customer portal for self-service cancellation, and metered billing that reports usage to Stripe instead of refusing calls.
