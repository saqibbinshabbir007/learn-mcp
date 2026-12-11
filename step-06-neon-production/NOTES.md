# Step 06: Production Data Tools on Neon

Live MCP URL: https://learn-mcp-step-06.saqibshabbir.workers.dev/mcp

## What I built

The step 5 sales server, made ready for real clients:

- **Hyperdrive in front of Neon.** The Worker no longer holds a connection string. It has a `HYPERDRIVE` binding, and Hyperdrive holds the credentials.
- **Two Neon branches.** `step-06` is production. `step-06-dev` is for local work and trying migrations first.
- **Two database roles.** The owner runs migrations. `stockroom_app` is the connector role: it reads and writes business rows, but cannot change the schema and has no `BYPASSRLS`.
- **Three new tools:**
  - `list_orders`: filters and cursor pagination.
  - `get_sales_summary`: totals by month, product or customer.
  - `create_order`: validated, and runs in one transaction.
- **Row-level security** is forced on every business table. The company is set per transaction through one helper, `forTenant`.

## Hyperdrive, and what pooling changes

A Worker is short-lived and can run in many places at once. Without a pool, every tool call opens a new TLS connection to Neon. That means a few round trips to Singapore before the first query, and Neon counts every one of those connections. Hyperdrive keeps warm connections near the database and hands one to each request. My code still opens and closes a `pg` client per call, but that only talks to Hyperdrive, which is close and cheap. So calls are faster, and a burst of users cannot run Neon out of connections.

- **Query caching is off** (`wrangler hyperdrive create … --caching-disabled`). Hyperdrive's cache keys on the SQL text and the parameters. It never sees `app.tenant_id`, which I set in the same transaction. Two companies running the same query with the same parameters would share one cache entry, so one company could get the other's rows. The tools pass the company as `$1` as well, but I don't want a cache in that path at all.
- **Pointing at Neon:** Hyperdrive uses Neon's direct (not pooled) host. Hyperdrive is the pool, and stacking it on Neon's PgBouncer adds nothing.
- **Locally:** `npm run dev` reads `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` from `.dev.vars`, pointed at `step-06-dev` as `stockroom_app`. The tests point the same binding at a throwaway local Postgres.

**How I confirmed requests go through Hyperdrive:**

1. The deploy output lists `env.HYPERDRIVE (43e1ed77…) Hyperdrive Config`, and `wrangler secret list` shows only `BETTER_AUTH_SECRET`. There is no other way for the Worker to reach the database.
2. In the Cloudflare dashboard, **Storage and databases, Hyperdrive, learn-mcp-step-06, Metrics** shows a query count that goes up with each tool call.
3. In Neon's SQL editor, `SELECT usename, client_addr, state FROM pg_stat_activity WHERE usename = 'stockroom_app'` shows a few pooled connections from Cloudflare addresses. They stay open between calls, instead of one connection per call.

## Branches and roles

- **Branches:** `step-06` was branched from `step-05`, and `step-06-dev` from `step-06`. Migrations `0006` and `0007` ran on dev first, then on production. Step 5's branch is untouched, so step 5 stays live for grading.
- **Owner role:** `neondb_owner` owns the tables and runs `npm run db:migrate`. Its connection string is only in the git-ignored `.env`.
- **Connector role:** `stockroom_app` is created in migration `0006` with `NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`.
  - I did not create it in the Neon console. A console role joins `neon_superuser` and gets `BYPASSRLS`, which skips every policy. The owner itself has `rolbypassrls = true`, which I checked.
  - It has `SELECT, INSERT, UPDATE, DELETE` on the five business tables and `SELECT` on the flat sheet. It has no `TRUNCATE` and no `CREATE`.
  - Its password is set by `npm run db:app-password` (`scripts/set-app-password.ts`), never in a migration. That script fails if the role has any of `rolsuper`, `rolcreatedb`, `rolcreaterole`, `rolbypassrls` or `neon_superuser`.
- **Step 5's role:** the read-only `stockroom_reader` is turned off on this branch (`NOLOGIN`, grants revoked).

## The new tools

| Tool | What it does | Why it is shaped this way |
| --- | --- | --- |
| `list_orders` | Orders newest first: customer, city, lines, units and total. Filters are `from`, `to`, part of a customer name and part of a product name. Up to 25 per page, 10 by default. | **Keyset pagination:** the cursor is the last row's `(order_date, order_id)`, so pages never skip or repeat a row when new orders arrive, which `OFFSET` would do. I fetch `limit + 1` rows to know if there is a next page. The cursor is base64url JSON, checked strictly; a bad one gets "call again without a cursor". `%` and `_` in a filter are escaped, so they match themselves. |
| `get_sales_summary` | Total orders, units and revenue for a range, plus groups by month, product or customer (at most 24). | It reuses the SQL behind `answer_business_question`, so the two tools can never disagree. The description sends the model here instead of paging through everything, which keeps answers small. |
| `create_order` | A new order for an existing customer (by email), with 1 to 20 catalog products and quantities. An optional date, never in the future. | It is the only tool with `readOnlyHint: false` (`destructiveHint: false`, `idempotentHint: false`). Each line copies the product's current `list_price` into `unit_price`, the copy I kept on purpose in step 5, so the order keeps its price when the catalog changes. A test changes the list price afterwards and checks the old order total stays the same. |

How `create_order` stays safe:

- Zod checks the shape first: a real email, whole quantities from 1 to 10000, unique products, a real date.
- The checks against the database run **inside the write transaction**: the customer exists, every product exists. If one fails, the tool throws a recoverable error, the transaction rolls back, and the model gets a message that lists the valid customers or products to choose from.
- The order number (`SO-0152` and so on) is picked under a transaction-level advisory lock per company, so two orders created at once cannot get the same number.
- A test writes an order row, then fails on its line. It checks that no order is left behind.

## Row-level security

Migration `0007` runs this on all ten tables that carry `org_id` (the five business tables, the flat sheet and the staging tables):

```sql
ALTER TABLE … ENABLE ROW LEVEL SECURITY;
ALTER TABLE … FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON … FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
```

- **`USING`** decides which rows a query may see, update or delete. **`WITH CHECK`** decides which rows it may write.
- **`FORCE`** applies the policies to the table owner too.
- **The policy is for `PUBLIC`**, not only the connector role. So the seed script follows the same rule: `copyCompany` reads with the source company set, then writes with the target company set.
- **It fails closed.** `current_setting('app.tenant_id', true)` is `NULL` when nothing is set, and `org_id = NULL` is never true. A query with no company sees nothing and can write nothing. I checked this on the real Neon branch as `stockroom_app`:
  - no company set: 0 orders;
  - the demo company: 151;
  - an insert for another company: "new row violates row-level security policy";
  - `TRUNCATE`: "permission denied".

**`forTenant(ctx, fn)`** in `src/sales/db.ts` is the only way the tools reach the database. It does this, in order:

1. Opens a connection through Hyperdrive.
2. Runs `BEGIN`, or `BEGIN READ ONLY` for the five read tools.
3. Runs `SELECT set_config('app.tenant_id', $1, true)`, with the company from the verified token as a bind parameter. The `true` makes it last only until the end of the transaction, so a pooled connection never carries one company's setting into the next request.
4. Sets a 5 second statement timeout.
5. Runs the tool's queries, then commits, or rolls back on any error.

No tool takes a company as input.

### The gaps row-level security does not cover (lesson 19.10)

- **The company in every key.** `org_id` is in every primary and foreign key since step 5. A row cannot point at another company's row, even with the policies off.
- **Identical "not found".** `create_order` with another company's customer email gives exactly the same error as an email that exists nowhere, and lists only your own customers. Another company's product name is "not in the catalog". A test compares the two error texts word for word.
- **No `SECURITY DEFINER` function, no unsafe view, no materialized view.** A test lists every function `stockroom_app` can execute that runs as its definer, every view it can read that is not `security_invoker`, and every materialized view it can read. All three lists are empty, on the test database and on Neon. Migration `0006` also stops new functions from being callable by `PUBLIC` by default.
- **No `TRUNCATE`.** Row-level security does not apply to `TRUNCATE`. Migration `0006` revokes it from `stockroom_app`, from `PUBLIC` and from the owner itself, and a test checks `has_table_privilege(…, 'TRUNCATE')` is false for both roles on every business table.
- **Hyperdrive query caching is off**, as above.
- **No rows in logs.** On a database error the tools log only `{ event, tool, code }` (the Postgres error code, like `23505`), never the message, which can quote values. The model gets a plain "try again" message.

## Proving it: the data matrix, planted bugs and the query check

`test/tenant-matrix.ts` acts as one company with `stockroom_app` and tries every business table six ways:

1. It must see its own rows.
2. It must see no other company's rows.
3. Updating another company's rows must change nothing.
4. Deleting another company's rows must change nothing.
5. Writing a row labelled as another company must be refused by row-level security.
6. Moving one of its own rows to another company must be refused by row-level security.

It returns a list of findings, and the test expects that list to be empty. The other company's customers and products carry the marker `[other company]`. That way a leak also shows up in tool output: a second test calls every tool as a signed-in user, pages through all 151 orders, and checks that the marker never appears.

**The bugs I planted.** Each is planted inside a rolled-back transaction, so it never touches the other tests, and each test stays in the suite as proof:

| Planted bug | Caught by | What happened |
| --- | --- | --- |
| 1. A policy on `orders` whose `WITH CHECK` is `true` | The data matrix | A row labelled as the other company got past the policy and was stopped only by the primary key. The matrix reports it. Moving a row was still refused, because an `UPDATE` that reads columns in its `WHERE` also checks the new row against the `USING` of the select policy. |
| (control) A policy with no `WITH CHECK` at all | Nothing to catch | No finding. Postgres then checks new rows with `USING`, so this is not a leak. The test proves it. |
| 2. A query outside `forTenant` (no company set) | The data matrix | It fails closed: the matrix reports "cannot see its own rows" on every table. It does not leak, but the tool would return nothing. |
| 3. A tool query with no `org_id` in its `WHERE` (`list_orders` with the filter removed) | The query check only | Through `forTenant`, row-level security still hides the other company: exactly 151 orders, no marker. **The matrix cannot see this bug.** |

**The query check** catches bug 3. It runs every fixed query in `src/sales` twice: once through `forTenant` as `stockroom_app`, and once as the owner, which bypasses row-level security. If a query filters by `org_id` itself, both runs return the same rows. With bug 3, the owner's run returns both companies' orders and the marker, so the test fails. A second, static check fails if any fixed SQL that names a business table lacks `org_id = $1`; the only exception is an `INSERT` whose first value is `$1`.

**Which check catches which bug:**

- The data matrix catches a weak or missing **policy** (bug 1) and a query run **without a company** (bug 2).
- Only the query check catches a **query** that forgot its own filter (bug 3), because the policies hide that mistake. It matters anyway: the day a policy is changed, or a query runs as a role that bypasses them, that query leaks.

## Tests

`npm test` runs 64 tests in the Workers runtime against a fresh local Postgres 18. The test setup mirrors Neon:

- `stockroom_owner` is not a superuser but has `BYPASSRLS`, like `neondb_owner`, so `REVOKE TRUNCATE` really bites.
- `stockroom_app` is created by migration `0006`.
- The Worker reaches the database through a local Hyperdrive binding.

Besides the isolation tests above, they cover:

- paging through all 151 orders in 8 pages, with no row skipped or repeated, newest first;
- the date, customer and product filters, with `%` and `_` treated as plain characters;
- page size limits and a bad cursor;
- summary totals matching the monthly groups;
- `create_order`: the price copy, the new order showing first, every validation error, all-or-nothing writes, and a write refused in a read-only transaction;
- all step 4 and step 5 tests, updated for the new tools.

## Prompts to try in Claude and ChatGPT

1. "Show me my 10 most recent orders." Then: "Show me the next page."
2. "List the orders from Karachi Foods in June 2026."
3. "Give me a sales summary by product for the second half of 2026."
4. "Which customers bought the most this year?"
5. "Create an order for Karachi Foods: 4 Cooking Oil 5L and 10 Sugar 5kg." The model should confirm first, then report `SO-0152` with the prices used.

## Tested in Claude and ChatGPT

- **Claude:** I added a custom connector with the `/mcp` URL, signed in with my Stockroom account and allowed access. I asked for a sales summary by category. `get_sales_summary` groups by month, product or customer, so Claude took the product totals, which carry each product's category, and added them up. The category totals matched the overall figures: PKR 2,110,660 in revenue and 1,660 units across 151 orders (`claude.png`).
- **ChatGPT:** I asked for a sales summary by category across all dates. ChatGPT read the product totals and grouped them: Oils & Ghee first at 987,850, total 2,110,660 from 1,660 units, the same as in Claude. When I first asked for "this month" it correctly said December had no sales yet. Screenshot: `chatgpt.png`.

## Reflection

- **What I learned:** row-level security is a second lock, not the first. It stops a missing company setting and a weak policy, but it also hides a query that forgot its own filter. So I need both the data matrix and a check of the queries themselves.
- **What was hard:** making the tests prove the right thing. The first matrix flagged nothing for a `WITH CHECK (true)` move, until I learned that an `UPDATE` with a `WHERE` also checks the new row against the select policy. I also had to give the test owner `BYPASSRLS` without making it a superuser, to match Neon.
- **What I will learn next on my own:** how Hyperdrive behaves under load (pool size, and how long connections wait), measured with a small load test against the dev branch.
