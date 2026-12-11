# Step 07: Multi-Tenant Architecture

Live MCP URL: https://learn-mcp-step-07.saqibshabbir.workers.dev/mcp

## What I built

The step 6 sales server, made multi-tenant by design. The full decision record, with the comparison of isolation models and the test results, is in [TENANCY.md](TENANCY.md).

- **Two tiers.**
  - Most companies use the shared Neon database, with forced row-level security (the step 6 design).
  - An enterprise company gets its own Neon project (`learn-mcp-tenant-enterprise`), with its own `stockroom_app` role and its own Hyperdrive config (query caching off) behind `HYPERDRIVE_TENANT_ENTERPRISE`.
- **One tenant context per request.** `{ orgId, userId, role, tier, clientId, requestId }` is resolved once, from:
  - the verified token (user and company);
  - the D1 membership table (current role, read on every request);
  - the `tenants` table (tier, cached in KV under `org:<orgId>:placement`).

  Every handler gets that one object.
- **A tenant router** (`src/tenant/router.ts`) is the only place that picks a database. Tools call `db.read()` or `db.write()` and never know the tier. Both tiers run through `forTenant`, so row-level security applies in both.
- **Tenant helpers** for later steps:
  - `tenantKey(ctx, ...parts)` gives `org:<orgId>:...` KV keys and refuses `:` inside a part, so keys cannot collide.
  - `tenantObjectName(ctx)` gives Durable Object names.
  - `TenantEnvelope` and `tenantEnvelope(ctx)` are for queue messages, Workflow runs, tasks and events.
- **New tools:**
  - `get_order`: one order by number, with a "not found" that is the same for another company's order.
  - `list_my_companies`.
  - `get_company_settings` and `update_company_settings` (admins only; stored in Neon under RLS, cached in KV under `org:<orgId>:settings`, cache cleared on update).
  - `invite_member` and `remove_member` (admins only). Members get a 403-style "only company admins" error that tells the model not to retry.
- **An invitation page** at `/invite?id=…`. The invitee signs in or signs up with the invited address and accepts. Better Auth's organization plugin checks the email match, the status and the expiry.
- **Scripts:**
  - `npm run db:migrate:all` applies the same numbered migrations to every database in `.env` (shared, dedicated, dev) and reports each one.
  - `npm run tenant:dedicate -- <company ID> enterprise --seed` moves a new company to its own database.
  - `npm run db:seed -- <company ID> --target=enterprise` seeds a company in a chosen database.

## Why these choices

- **Silo for enterprise, pool for everyone else, no bridge.** On Neon a project per enterprise company costs little while idle (scale to zero), and gives a real answer to "is my data in its own database?". Schema per tenant would bring most of the per-tenant migration work for less isolation. It would also add a new leak: a wrong `search_path` on a pooled connection.
- **The `tenants` table lives in the shared Neon database, not D1.** D1 holds only auth data. Where a company's business data lives is business configuration, and it gets the same RLS as everything else. The KV cache keeps it off the hot path.
- **Membership is re-checked on every request, not trusted from the token.** Book lesson 18.14 points out that a removed person's token keeps working until it expires. Here a removal or demotion bites on the next call. A test removes Erin and her very next call gets 403 with a token that is still valid.
- **Invitations go through Better Auth's adapter, not its HTTP endpoint.** The plugin's endpoints expect a signed-in browser session, but a tool call carries an OAuth token. So `invite_member` checks the caller's admin role itself and writes the invitation row with `auth.$context.adapter`. Accepting stays on the plugin's own endpoint, from a signed-in page.
- **One limit I wrote down.** The server sends no email, so emails are not verified. An invitation goes to whoever signs in with that address and holds the link. TENANCY.md says how I would close that.

## Tests

`npm test` runs 87 tests in the Workers runtime against a local Postgres with two databases: shared, and a stand-in for the enterprise project, each behind its own local Hyperdrive binding.

- **`test/tenancy/cross-tenant.test.ts`** acts as Alice (shared tier) and Dave (dedicated tier), and as Erin and Mallory, and tries:
  - guessed order numbers;
  - KV keys and settings;
  - smuggled `org_id` arguments;
  - a query with its `WHERE` removed, on both databases;
  - picking a company you are not in;
  - accepting someone else's invitation;
  - member, promotion and demotion checks;
  - access after removal.

  Every attempt fails as it should. The results table is in TENANCY.md.
- **`test/tenancy/helpers.test.ts`** unit-tests the key, object and envelope helpers, and checks that the router fails closed for a missing or non-tenant binding.
- **The step 6 suites still pass:** the data matrix, the planted bugs, the query check, and orders.

## Prompts to try in Claude and ChatGPT

Two users in different companies (Saqib's own company on the shared tier; a second account moved to the enterprise tier):

1. "Show me my 5 latest orders." Each sees only their own customers.
2. As a member: "Change our currency to USD." Refused, admins only. As the admin: the same prompt works, and "Show our company settings" shows USD.
3. "Show me order SO-0152." This number exists only in the other company, so the answer is "There is no order SO-0152 in your company."
4. "Which companies am I in?" For a user in two companies: both are listed, the current one is marked, and the answer says to reconnect to switch. Then disconnect, connect again, and pick the other company.
5. As admin: "Invite ayesha@example.com as a member." It returns a link. "Remove ayesha@example.com from the company." The model confirms first.

**Which database a company's queries reached:** in Neon, run `SELECT count(*) FROM orders WHERE org_id = '<id>'` as the owner (which bypasses RLS) in each project. A dedicated company's rows are only in `learn-mcp-tenant-enterprise`. In Cloudflare, each Hyperdrive config's Metrics page shows its own query count.

## Tested in Claude and ChatGPT

- **Claude:** I added a custom connector with the `/mcp` URL, signed in with my Stockroom account and allowed access. I asked which companies I belong to and what my active company's settings are. Claude used `list_my_companies` and `get_company_settings` and showed one company, my admin role, currency PKR, a fiscal year starting in July and a large sale threshold of PKR 100,000 (`claude.png`).
- **ChatGPT:** I asked which company I am in, my role and the company settings. ChatGPT showed my company, the admin role, PKR, a July fiscal year and the 100,000 large sale threshold. Screenshot: `chatgpt.png`.

## Reflection

- **What I learned:** multi-tenancy is not one feature but a rule applied everywhere: where the company comes from, which database it reaches, what every key starts with, and what gets re-checked on each call.
- **What was hard:** keeping tools unaware of the tier while proving both tiers in tests. Two local databases, each behind its own local Hyperdrive binding, let one suite test both paths for real.
- **What I will learn next on my own:** email verification with Better Auth and an email provider, so an invitation proves the invitee owns the address.
