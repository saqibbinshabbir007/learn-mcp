# Tenancy decision record

Stockroom Inventory serves many small distributors and retailers from one MCP server. Each customer company is a tenant. This record says how their data is kept apart, why, and every place the server touches company data.

## The decision

- **One tier: shared tables with forced row-level security.** Every business table carries `org_id`, every policy uses `USING` and `WITH CHECK` on `current_setting('app.tenant_id', true)`, and the company is set per transaction with `set_config('app.tenant_id', $1, true)` in one helper, `forTenant` in `src/db/client.ts`. The Worker connects as `stockroom_app`, a role without `BYPASSRLS` that owns no table.
- **No enterprise tier.** Stockroom's customers are small distributors and retailers. None of them has asked for a separate database, a chosen region or customer-held keys, and a dedicated Neon project per customer would add a project, a role, a Hyperdrive config and a migration run per customer. The tenant router from step 7 is kept, so a dedicated tier can be added later without touching a tool. Today it fails closed: a company marked dedicated gets an error, never the shared database.
- **No schema per tenant.** On Neon it brings most of the work of separate databases (per-tenant migrations) for less isolation, and a wrong `search_path` on a pooled connection would be a leak that row-level security would not catch.

## How a request finds its company

1. `requireMcpAuth` verifies the token: signature, issuer, audience `/mcp`, expiry.
2. `resolveIdentity` reads the token's `sub` (the user) and `org_id` (the company chosen when the user connected), then reads the user's **current** role in that company from D1's `member` table. A user who is no longer a member gets 403 before any tool runs. Role `admin` (and the owner) is a manager; `member` is staff.
3. `resolvePlacement` reads `org:<orgId>:placement` from KV, or on a miss the `tenants` table, and caches the answer for five minutes. Every company is shared today.
4. The request gets one `TenantContext`: `{ orgId, userId, role, tier, clientId, requestId }`. Every tool handler receives this one object. No tool reads the company from anywhere else, and no tool input names a company or a user.
5. Tools call `db.read(...)` or `db.write(...)` from the tenant router. Each runs `forTenant`: a transaction, the company set, the tool's queries, then commit.

## Every place the server touches company data

| Place | What it touches | How it gets the company |
| --- | --- | --- |
| `list_stock`, `get_product`, `list_suppliers`, `get_supplier`, `get_inventory_kpis`, `open_reorder_form` | Products, suppliers, prices, the stock ledger and purchase orders in Neon | Read transaction under RLS, and `org_id = $1` in every query as a second line |
| `record_stock_movement`, `add_product`, `set_reorder_rule`, `add_supplier`, `set_supplier_price` | Inserts and updates in Neon | Write transaction; RLS `WITH CHECK` refuses a row for another company |
| `create_purchase_order`, `approve_purchase_order`, `receive_purchase_order`, `cancel_purchase_order`, `get_purchase_order`, `list_purchase_orders` | Purchase orders, lines and receipts in Neon | Write or read transaction; a guessed order number from another company reads exactly like one that does not exist |
| `PurchaseOrderWorkflow` | The order it was started for | The run carries the tenant envelope (`orgId`, `userId`, `requestId`); its instance ID is the order's `run_id`. Before sending, it re-reads the order with the company set, re-checks in D1 that the approver is still a manager and the creator still a member, and checks the plan the run started on |
| `add_to_po_draft`, `view_po_draft`, `clear_po_draft`, `submit_po_draft` | The user's draft in the `UserState` Durable Object | Object named `org:<orgId>:user:<userId>` by `tenantObjectName`, from the verified context only |
| Rate limits | Read and write counters in the same `UserState` object | Same name, so one user's limit never affects another |
| Plan usage | Units used this month in the `CompanyUsage` Durable Object | Object named from the company alone by `tenantCompanyObjectName` |
| `get_company_settings`, `update_company_settings` | `company_settings` in Neon, cached in KV | KV key `org:<orgId>:settings`, cleared on update |
| Plans | `company_plans` in Neon, cached in KV | KV key `org:<orgId>:plan` |
| Stripe webhook | `checkout_sessions`, `company_plans`, `stripe_events` | The company comes from the session this server recorded, never from metadata in the event |
| `who_am_i`, `list_company_members`, `list_my_companies`, `invite_member`, `remove_member` | D1 auth tables | `ctx.orgId` and `ctx.userId` only |
| `list_audit_log` | `audit_log` in Neon | Read transaction under RLS; managers only |
| Logs and traces | Event name, tool, outcome, IDs, duration | Never arguments, rows or tool results |

## A company's life

- **Create.** Signing up creates a personal company where the user is the owner, so a manager. It starts on the shared tier with default settings: PKR, reminders every 2 days.
- **Invite.** A manager calls `invite_member` with an email and role, and passes the link on. The invitee signs in or signs up and accepts.
- **Change roles or remove someone.** Membership and role are read from D1 on every request, so a removed member's next call gets 403 and a demoted manager's next manager call is refused. Neither waits for their token to expire. A purchase order already approved by someone who has since been demoted is not sent: the Workflow re-checks right before sending.
- **Close a company.** Delete the organization in Better Auth, then delete its rows with the company set, table by table. This is not a tool on purpose, because it cannot be undone.

## Limits I accept

- **Invitations are not proof of email ownership.** The server sends no email. An invitation is accepted by whoever signs in with the invited address and holds the link, which is unguessable, lasts seven days and works once.
- **Placement and settings are cached for up to five minutes.** An update clears its own key, so in practice a change applies at once.

## Test results

The cross-tenant proof runs in CI on every push (`test/tenancy/` and `test/isolation.test.ts`), with two sample companies whose SKUs are the same (`BOX-S`, `TAPE-48` and so on) but whose names in the second company all end in a canary mark:

| Attempt, acting as one company | Result |
| --- | --- |
| List stock as Alice and as Dave | Each sees only their own 12 products, though the SKUs are the same |
| Dave records a stock movement and creates an order | Written to his company only; Alice's counts are unchanged |
| Alice asks for Dave's newest order number | The same words as for `PO-99999`, which does not exist; she cannot approve it either |
| Alice changes her currency to USD | Dave still reads PKR; the KV keys are `org:<alice>:settings` and `org:<dave>:settings` |
| Pass `org_id` / `orgId` as extra tool arguments | Ignored. No tool has an org, company, tenant or user input |
| Every read tool, through MCP | No canary in any output |
| Every inventory and purchasing query, run as the owner with RLS bypassed | Same answer as through `forTenant`, so each query filters by company itself |
| A policy whose `WITH CHECK` is `true` (planted) | Caught: the other company's row was written |
| A query with no company set (planted) | Caught: it cannot see its own rows |
| Alice tries to set Dave's company as her active company | Refused by Better Auth |
| Staff call manager tools (`approve_purchase_order`, `add_supplier`, `set_reorder_rule`, settings, members) | Refused with a 403-style error |
| An approver demoted before the Workflow sends | The order is cancelled with the reason, not sent |
| The order's creator removed before it is sent | The order is cancelled with the reason, not sent |
