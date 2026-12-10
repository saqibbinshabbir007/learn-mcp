# Deployment: environments, resources and the pipeline

## Environments

| | dev | staging | production |
| --- | --- | --- | --- |
| How | `npm run dev` | `npm run deploy:staging` (CI on every push to `main`) | `npm run deploy:production` (CI, after a person approves) |
| Worker | local `wrangler dev` | `learn-mcp-step-21-staging` | `learn-mcp-step-21` |
| URL | `http://localhost:8787/mcp` | `https://learn-mcp-step-21-staging.saqib-shabbir.workers.dev/mcp` | `https://learn-mcp-step-21.saqib-shabbir.workers.dev/mcp`, later a custom domain |
| D1 (auth) | local SQLite | `learn-mcp-step-21-staging-auth` | `learn-mcp-step-21-auth` |
| Neon (business data) | local Postgres (Docker) | branch `step-21-staging` | branch `step-21`, a new root branch with only Stockroom Inventory's migrations (nothing from the sales server) |
| Hyperdrive | `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_*` | its own config, query caching off | its own config, query caching off |
| KV cache | local | `learn-mcp-step-21-staging-cache` | `learn-mcp-step-21-cache` |
| Workflow | local | `learn-mcp-step-21-staging-purchase-order` | `learn-mcp-step-21-purchase-order` |
| Durable Objects | local | `UserState` and `CompanyUsage` of the staging Worker | `UserState` and `CompanyUsage` of the production Worker |
| Secrets | `.dev.vars` (git-ignored) | `wrangler secret put <NAME> --env staging` | `wrangler secret put <NAME>` |

**No two environments share anything.**

- Each has its own database, cache and Workflow.
- Each Worker has its own Durable Objects and secrets, because Cloudflare keeps those per Worker.
- So no company's data or settings can cross from staging to production, or back.
- `npm run check:environments` reads `wrangler.jsonc` and fails if any binding points at the same resource in both. CI runs it on every push.

**Secrets per environment:**

- `BETTER_AUTH_SECRET` and `CONFIRMATION_SECRET` are set with `wrangler secret put` in each environment, each a fresh 32 random bytes. `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` are test-mode values, with a separate webhook endpoint (and so a separate signing secret) per environment.
- Staging and production never share a value.
- `.dev.vars.example` lists the names with placeholders, and no real value is committed.

## Custom domain

Production moves to a custom domain once the account has a zone, for example `mcp.<my-domain>`. The steps:

1. Add the zone to Cloudflare.
2. Add `"routes": [{ "pattern": "mcp.<my-domain>", "custom_domain": true }]` to the top level of `wrangler.jsonc`.
3. Set `BETTER_AUTH_URL` to `https://mcp.<my-domain>`, because tokens are issued for and checked against that origin plus `/mcp`.
4. Deploy.
5. Users reconnect, since their old tokens name the old audience.

Staging stays on `workers.dev`.

## Pipeline (`.github/workflows/step-21.yml`)

1. **test** runs on every push and pull request:
   - the architecture check;
   - the environment check;
   - both typechecks;
   - the full test suite, including the cross-tenant suites, against a throwaway Postgres.
2. **deploy-staging** runs on pushes to `main` after **test**:
   - applies the staging D1 migrations;
   - deploys staging;
   - runs `npm run smoke:staging` against it.

   The smoke check signs up two new test users in two companies through the real OAuth flow, and fails on any cross-company read or write. So the tenant isolation check passes against staging before every production release.
3. **eval-gate** runs the choice-only eval with the `ANTHROPIC_API_KEY` secret. It blocks the release when fewer than 90 percent of the 25 prompts in `evals/prompts.json` pick the right tool.
4. **deploy-production** waits in the `production` GitHub environment until a required reviewer approves. Then it applies the D1 migrations, deploys, and runs the discovery-only smoke check, which creates no users in production.

Neon migrations are not in CI, because they need the owner's connection string. I run `npm run db:migrate` against the staging branch before merging, and against the production branch before approving. Migrations only add things, so the old Worker version keeps working while the new one rolls out.

**One-time setup on GitHub:**

- secrets `CLOUDFLARE_API_TOKEN` (Workers, D1, Workflows and Hyperdrive edit, for this account only), `CLOUDFLARE_ACCOUNT_ID` and `ANTHROPIC_API_KEY`;
- variables `STAGING_URL` and `PRODUCTION_URL`;
- environments `staging` and `production`, with me as the required reviewer on `production`.

Until the secrets exist, the deploy jobs skip themselves.

Each staging smoke run signs up two users, and sign-up is limited to 10 an hour per IP address. So at most five staging releases an hour pass the smoke check, which is more than I need. If CI ever shares an IP with other runs, the smoke check fails with 429 and needs a re-run, not a code change.
