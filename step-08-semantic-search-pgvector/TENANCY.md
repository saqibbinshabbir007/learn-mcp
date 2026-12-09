# Tenancy decision record

Stockroom serves many small distributors and retailers from one MCP server. Each customer company is a tenant. This record compares the ways to keep their data apart, says which one I chose and why, and lists every place the server touches company data.

## The three isolation models

| | Shared schema with row-level security (pool) | Schema per tenant (bridge) | Database or Neon project per tenant (silo) |
| --- | --- | --- | --- |
| **How it works** | One set of tables, `org_id` on every row. Forced RLS policies filter every query to `app.tenant_id`. | One Postgres schema per company (`tenant_42.orders`), chosen with `search_path` per request. | Each company gets its own database, here its own Neon project, behind its own Hyperdrive config. |
| **Isolation** | Logical. It depends on the policies, the connector role having no `BYPASSRLS`, and the company being set per transaction. One bug in that path is shared by everyone, so it needs the step 6 data matrix and query check. | Better: a query cannot name another schema unless the role has rights on it. Still one database and one set of roles. A wrong `search_path` on a pooled connection is the classic leak. | Strongest: a separate server process, storage, roles and passwords. A bug in one company's queries cannot reach another's data at all. |
| **Cost** | Lowest. One Neon project, one Hyperdrive config, and compute shared by all. A new company is one row. | Low, but catalog size grows with every schema (tables times tenants), and that slows planning and backups. | Highest per company. Neon's scale to zero makes an idle project cheap, but each one is a project to watch, and the free plan limits how many I can have. |
| **Migrations** | Run once. | Run once per schema, and any one can fail halfway, which leaves tenants on different versions. | Run once per database. `npm run db:migrate:all` applies the same numbered files to each and reports each one, so a failure is visible. |
| **Noisy neighbours** | One company's heavy report shares CPU and connections with everyone. I handle it with per-company limits (settings, and rate limits in step 11) and the 5 second statement timeout. | Same as the pool: same compute. | None: each project has its own compute and autoscaling limits. |
| **Backups and restore** | Neon branches and point-in-time restore work on the whole database. Restoring one company means copying its rows out of a restored branch. | Restoring one schema is easier, but still inside one database. | Restore one company's project to any point without touching anyone else. |
| **Compliance** | Hard to promise "your data is in its own database" or a separate region. Deleting a company is a `DELETE` across tables. | Somewhat better story, same region and server. | Can meet a contract that asks for a separate database, a chosen region, or customer-held keys. Deleting a company is deleting its project. |
| **Best for** | Most customers: small companies, quick sign-up, low price. | Rarely the best choice on Neon: it costs nearly as much work as silo and isolates less. | Enterprise customers who pay for it, or who must have it for compliance. |

## The decision

- **Default tier: shared.** Every company starts on the shared schema with forced row-level security. This is the step 6 design, with the data matrix and query check that prove it.
- **Enterprise tier: dedicated Neon project.** A company that needs it gets its own Neon project, `learn-mcp-tenant-enterprise`. The same migrations run there, it has its own `stockroom_app` role and password, and its own Hyperdrive config `learn-mcp-step-08-tenant-enterprise` (query caching off) behind the binding `HYPERDRIVE_TENANT_ENTERPRISE`.
- **I skip schema per tenant.** On Neon it brings most of the silo's operational work (per-tenant migrations) for less isolation, and a mistake with `search_path` on a pooled connection would be a leak that row-level security would not catch.
- **RLS stays on in a dedicated database too.** A dedicated database still holds the demo company's rows, and it could one day hold a second company of the same customer group. The same `forTenant` path runs on both tiers, so tools behave the same way.

## How a request finds its company and database

1. `requireMcpAuth` verifies the token: signature, issuer, audience `/mcp`, expiry.
2. `resolveIdentity` reads the token's `sub` (the user) and `org_id` (the company chosen when the user connected). Then it reads the user's **current** role in that company from D1's `member` table. If the user is no longer a member, the answer is 403 before any tool runs.
3. `resolvePlacement` finds where the company lives:
   - It reads `org:<orgId>:placement` from KV.
   - On a miss, it reads `tenants` in the shared database (under RLS, with the company set). A company with no row is shared.
   - The answer is cached for five minutes. `npm run tenant:dedicate` clears the entry when it moves a company.
4. The request gets one `TenantContext`: `{ orgId, userId, role, tier, clientId, requestId }`. Every tool handler receives this one object. No tool reads the company from anywhere else.
5. The tenant router (`src/tenant/router.ts`) turns that into a database connection:
   - A shared company goes through `HYPERDRIVE`; a dedicated company through the binding its `tenants` row names.
   - Only names matching `HYPERDRIVE_TENANT_*` are accepted. A dedicated company whose binding is missing gets an error, never the shared database.
   - Both paths then run `forTenant`: a transaction, `set_config('app.tenant_id', $1, true)`, the tool's queries, then commit.
6. Tools call `db.read(...)` or `db.write(...)`. They never know which tier or database they use.

## Every place the server touches company data

| Place | What it touches | How it gets the company |
| --- | --- | --- |
| `describe_schema` | Catalog of the company's database (no rows) | Tenant router, read transaction |
| `answer_business_question`, `compare_designs`, `list_orders`, `get_order`, `get_sales_summary` | Sales rows in Neon | Tenant router, read transaction, RLS plus `org_id = $1` in every query |
| `create_order` | Inserts orders and lines in Neon | Tenant router, write transaction, RLS `WITH CHECK` |
| `get_company_settings`, `update_company_settings` | `company_settings` in Neon, cached in KV | Tenant router; KV key `tenantKey(ctx, "settings")` = `org:<orgId>:settings` |
| Placement cache | `tenants` in the shared database, cached in KV | KV key `org:<orgId>:placement` |
| `who_am_i`, `list_company_members`, `list_my_companies`, `invite_member`, `remove_member` | D1 auth tables | `ctx.orgId` and `ctx.userId` only, written through Better Auth's adapter |
| Resources and prompts | None since step 5. The notes resources and prompts left with KV notes. | Not applicable. New ones must take the company from the `TenantContext`. |
| Logs | Event name, tool, error code, request ID, and on member removal the company and acting user IDs | Never rows, parameters or error messages, which can quote values |
| Later steps (queues, Workflows, tasks, events) | Will carry `TenantEnvelope` (`orgId`, `userId`, `requestId`) from `tenantEnvelope(ctx)` | The handler re-checks membership before acting |
| Durable Objects (step 11) | Will be named `tenantObjectName(ctx)` = `org:<orgId>:user:<userId>` | Built from the verified context, never from tool input |

## A company's life

- **Create.** Signing up creates a personal company where the user is admin (step 4). It starts on the shared tier with default settings: PKR, fiscal year from July, large sale above 100,000.
- **Move to the dedicated tier.** Run `npm run tenant:dedicate -- <company ID> enterprise --seed`. It refuses a company that already has sales data in the shared database, because moving data needs a planned copy and check.
- **Invite.** An admin calls `invite_member` with an email and role. It writes an invitation through Better Auth's database adapter and returns a link to `/invite?id=…`, which the admin passes on. The invitee signs in or signs up on that page and accepts. Better Auth's organization plugin checks that the signed-in user's email matches the invitation, and that it is pending and not expired.
- **Work in another company.** A token speaks for one company for its whole life. `list_my_companies` lists them and marks the current one. To switch, the user disconnects and connects again; the company picker from step 4 asks which one. No tool changes the company.
- **Change roles or remove someone.** `remove_member` (admin only, `destructiveHint: true`) deletes the membership. Because membership and role are read from D1 on every request, a removed member's next call gets 403, and a demoted admin's next admin call is refused. Neither waits for their token to expire.
- **Close a company.** Delete the organization in Better Auth (its members and invitations cascade in D1). Then delete its rows with the company set: on the shared tier a `DELETE` per table in dependency order, on the dedicated tier the whole Neon project. This step does not offer it as a tool on purpose, because it cannot be undone. Step 16 adds confirmations for destructive actions.

## Limits I accept, written down

- **Invitations are not proof of email ownership.** The server sends no email, so a user's email address is never verified. An invitation is accepted by whoever signs in with the invited address and holds the link. The link has an unguessable ID, lasts seven days and works once. But someone who signs up first with an address they don't own, and also gets the link, could accept it. To close this I would send a verification email (Better Auth's `emailVerification` with an email provider) and set `requireEmailVerificationOnInvitation: true`. Until then, admins should send links only over a channel they trust, and check new members in `list_company_members`.
- **Placement is cached for up to five minutes.** Moving a company clears its cache entry, so in practice the move applies at once. If the clear fails, a moved company may read the old database for up to five minutes. That old database holds none of its data, so it sees nothing; it does not see another company's data.
- **Per-company single sign-on (optional in this step) is not built.** Step 4's notes explain how Better Auth's SSO plugin links a provider to an organization. I left it out to keep this step's surface small and fully tested.

## Test results

`npm test` runs 87 tests, all passing, against a local Postgres with **two databases**: the shared one and a stand-in for the enterprise project. Each has its own Hyperdrive binding, and the same migrations run on both. The cross-tenant suite is in `test/tenancy/`:

| Attempt, acting as one company | Result |
| --- | --- |
| List orders as Alice (shared) and Dave (dedicated) | Each sees only their own; Dave's all carry the `[dedicated]` mark, Alice's none |
| Look for Dave's data in the shared database | 0 rows: it exists only in his own database (151 orders) |
| Dave creates an order | Written to his database, not the shared one |
| Alice asks for Dave's order `SO-0152` by number | "There is no order SO-0152 in your company", word for word the same as for `SO-9999` |
| Alice changes settings to USD | Dave still reads PKR; the KV keys are `org:<alice>:settings` and `org:<dave>:settings`, and Dave's change lands in his own database |
| Pass `org_id` / `orgId` of Dave's company as extra tool arguments | Ignored; Alice's data only. No tool has an org, company, tenant or user input |
| Run `list_orders` with its `WHERE org_id` removed, on both databases | RLS still returns only the caller's company: 151 rows for Alice, 152 for Dave (with his new order), despite the demo company in both databases |
| Alice tries to set Dave's company as her active company | Refused by Better Auth (not a member) |
| Mallory accepts an invitation sent to Erin | Refused |
| Erin (member) calls `update_company_settings`, `invite_member`, `remove_member`, `list_company_members` | All refused with a 403-style "only company admins" error |
| Erin promoted, then demoted, in D1 | Admin tool works on the next call, then is refused on the next call, with the same token |
| Alice removes Dave (not in her company) or herself | Same "not a member" answer as an unknown address; removing herself is refused |
| Alice removes Erin; Erin calls again with her unexpired token | 403 on the very next call; Erin's own company is untouched |
| Router given a missing or non-tenant binding (`HYPERDRIVE_TENANT_NOPE`, `HYPERDRIVE`, `DB`) | Throws: fails closed |
| Tenant helpers given `a:b`, an empty part or `../other` | Refused, so keys can never collide or escape a company |
