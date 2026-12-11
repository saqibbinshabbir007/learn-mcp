# Step 18: Deploy and Test

Live MCP URL: https://learn-mcp-step-18.saqib-shabbir.workers.dev/mcp

Staging: https://learn-mcp-step-18-staging.saqib-shabbir.workers.dev/mcp

Project defence video: (link added after recording)

## What I did

- **Environments.** dev, staging and production in one `wrangler.jsonc`. Staging is its own Worker with its own D1, Neon branch, Hyperdrive, KV, queues, Workflow, Durable Objects and secrets. Production is the top-level config. `DEPLOYMENT.md` has the full table.
- **No shared resources.** `npm run check:environments` proves that staging and production share none of their 17 resources. I tested it by pointing staging's KV at production's; it printed:

  ```text
  FAIL kv:CACHE is the same in staging and production (ab0bbe978abe432eb35df5395bec68fd)
  ```

  and exited 1.
- **Deploy scripts.** `npm run deploy:staging`, `npm run deploy:production` and `npm run release:check`.
- **CI/CD** (`.github/workflows/step-18.yml`):
  - every push runs the tests, the architecture check and the environment check;
  - a push to `main` deploys staging and runs the smoke check against it;
  - the step 17 eval runs as a gate: below 90 percent of prompts picking the right tool, the release is blocked;
  - production deploys only after I approve it in the `production` GitHub environment.
- **The staging smoke check** (`scripts/staging-smoke.ts`) runs against the real deployed Worker, the way Claude and ChatGPT do. It:
  - signs up two new test users, each with their own company;
  - connects them through OAuth with PKCE;
  - checks that one company's new policy document, settings change, members and audit log never show up for the other.

  This is the cross-tenant check against staging before each production release. The unit and integration suites cover the same ground against a local Postgres, but only this check sees the deployed config, secrets and bindings.
- **Test plan.** `TEST-PLAN.md` is the cross-client plan: every one of the 32 tools and the 4 widgets, plus confirmations, limits and isolation, with a column for claude.ai, Claude Desktop and ChatGPT.
- **Release process.** `RELEASE.md` covers versioning, the changelog, a gradual rollout with `wrangler versions`, what to watch in logs and traces, and rollback. `CHANGELOG.md` starts at 1.0.0.

## One tool end to end: update_company_settings in production

1. Claude sends `tools/call` to production's `/mcp` with the user's token.
2. The guard checks:
   - the token's signature, issuer, audience (production's URL, so a staging token is refused here) and expiry;
   - the `stockroom:read` and `stockroom:write` scopes;
   - the body size.
3. The tenant module resolves the company and re-reads the admin role in production's D1.
4. The tool writes the setting in production's Neon branch, under row-level security. It also clears the company's entry in production's KV cache.
5. The audit row, the log line and the trace all go to production's own storage and Observability tab.

Staging, with its own D1, Neon branch, KV and secrets, never sees any of it.

## One tenant-isolation decision

Every environment gets its own copy of each resource. That includes the KV cache and the secrets, not only the databases.

- **A shared cache** would let a company's settings cached by staging be served by production, or the other way round. Keys start with `org:<orgId>:`, but the same company ID can exist in both environments for the same test user.
- **A shared `BETTER_AUTH_SECRET`** would let a session from staging be accepted by production.

So the environment check compares every binding, not only D1 and Neon.

## Deploy status

Deployed on 10 December 2026 to my second Cloudflare account, subdomain `saqib-shabbir`. My first account had reached the Workers Free plan's 10 D1 databases and 10 Hyperdrive configs, and steps 14 to 21 need 12 more D1 databases and 22 more Hyperdrive configs. `docs/costs-and-cleanup.md` allows a second account and Workers Paid, so steps 1 to 13 stay live on the first account, and I moved the second account to Workers Paid ($5 a month) so all of steps 14 to 21 fit on it. I set an email alert at $7 on Workers and on Durable Objects, without blocking usage, so the servers stay up while they are graded.

The step has its own resources, none shared with another step:

- Neon branch `step-18` in `learn-mcp-steps-14-plus`, and `step-18` in `learn-mcp-tenant-enterprise-2` for the enterprise company, both built from this step's migrations;
- Hyperdrive configs `learn-mcp-step-18` and `learn-mcp-step-18-tenant-enterprise`, query caching off, connecting as `stockroom_app` (no BYPASSRLS);
- D1 `learn-mcp-step-18-auth` with the auth migrations, and KV `learn-mcp-step-18-cache`, plus the step's queues and their dead-letter queues;
- fresh `BETTER_AUTH_SECRET` and `CONFIRMATION_SECRET` (32 random bytes each), set with `wrangler secret`.

Staging (`learn-mcp-step-18-staging`) has a second, separate set: Neon branch `step-18-staging` in `learn-mcp-steps-staging` and in `learn-mcp-tenant-enterprise-3`, its own Hyperdrive, D1 `learn-mcp-step-18-staging-auth`, KV, queues, Workflow and secrets.

**Check.** `POST /mcp` without a token answers 401, and `/.well-known/oauth-protected-resource` names this URL, on production and staging.

- **Smoke script on local dev.** I ran it against `npm run dev` before the first staging deploy, with a throwaway local Postgres behind Hyperdrive and the real Workers AI binding. All nine checks pass. Getting there taught me three things:
  1. Every request hung at first. Port 8787 was still held by an old step 01 dev server, so I moved to port 8798.
  2. Node's `fetch` sends `sec-fetch-mode: cors`, so Better Auth answers the authorize request with JSON instead of a 302. The script now reads either.
  3. The isolation check failed once, and it was not a leak. `search_sales_policy` echoes the question in its result, and my question contained the marker. The check now looks only at the returned passages. A check that fails for the wrong reason would teach me to ignore it, so I fixed the check, not the code.

- **Practice rollback.** It needs two deployed versions, so I will do it after the second production deploy: `npx wrangler rollback`, check the smoke check passes on the old version, then deploy forward again. I will record the result here.

## Tested in Claude and ChatGPT

- **Claude:** I added a custom connector with the `/mcp` URL, signed in with my Stockroom account and allowed access. I asked how sales in November 2026 compared with October 2026. Claude called `get_sales_summary` by month, by product and by customer, showed the sales widgets, and summed it up in a table: revenue of PKR 176,140 against PKR 177,230 (down 0.6 percent), 13 orders in each month, and Black Tea 950g as the biggest mover (`claude.png`).
- **ChatGPT:** I asked how November 2026 compared with October. The sales chart widget opened in ChatGPT with both months, 353,370 over 26 orders in total, and ChatGPT explained the small drop in revenue. Screenshot: `chatgpt.png`.

## Reflection

- **What I learned:** a deploy is safe when every environment is fully separate and each release passes the same checks in the same order: tests, a smoke check on staging, the evals, and a person's approval.
- **What was hard:** making staging truly separate when Wrangler does not inherit bindings into an environment. Missing one binding would quietly share it, so I wrote a check that compares them all.
- **What I will learn next on my own:** gradual rollouts with `wrangler versions` and automatic rollback when the error rate rises.
