# Step 21: Capstone, Stockroom Inventory

Live MCP URL: https://learn-mcp-step-21.saqib-shabbir.workers.dev/mcp

Demo video: to be added after the deploy.
Project defence video: to be added after the deploy.

## The product

Stockroom Inventory is Stockroom's second product: inventory and purchasing for the same small distributors and retailers that use the sales assistant. The people in a stockroom ask Claude or ChatGPT what is running low, record what they take off the shelf, and raise purchase orders. A manager approves the orders, and the app waits for each delivery and chases it when it is late. The right screen appears in the chat for each of these.

I started from a copy of step 20 and kept only the platform: sign-in, tenancy, security, the widget build, tests, environments and billing. Every sales feature is gone. The data lives in a new Neon schema with its own migrations, and nothing from the sales server's tables came across.

### Tenants and roles

- **A company is a tenant.** It comes only from the verified token, chosen when the user connects. No tool input names a company or a user.
- **Two roles.** A company admin (or the owner) is a **manager**; a member is **staff**. The role is read from D1 on every request, so a demotion applies on the next call.
  - Staff look up stock, record movements, build drafts, create purchase orders and receive deliveries.
  - Managers also approve, reject and cancel orders, keep the catalog, suppliers and prices, change settings and manage people.

### Data model (Neon, normalized to 3NF)

| Table | Holds | Notes |
| --- | --- | --- |
| `tenants` | Where a company's data lives | Every company is on the shared tier |
| `company_settings` | Currency and `reminder_days` (1 to 14, default 2) | Cached in KV |
| `suppliers` | Name, email, phone, lead time, terms | Unique name per company |
| `products` | SKU, name, unit, reorder point, reorder quantity | Unique SKU per company |
| `supplier_products` | What each supplier charges for each product, and which supplier is preferred | The only source of prices |
| `purchase_orders` | Supplier, status, stage, who created and decided, `run_id`, `client_ref`, reminders | Status is one of `pending_approval`, `approved`, `sent`, `received`, `rejected`, `cancelled`, `overdue` |
| `purchase_order_lines` | Product, quantity, unit cost, quantity received | Price copied from `supplier_products` when the order is made |
| `stock_movements` | Every change in stock: opening, receipt, issue, damage, return, count | Append-only for the app; a receipt belongs to an order, and only once |
| `stock_on_hand` (view) | Stock on hand per product, summed from the ledger | `security_invoker`, so row-level security applies |

Every table carries `org_id`, has forced row-level security with `USING` and `WITH CHECK`, and every query also filters by `org_id = $1`. Stock on hand is never stored, so it can never disagree with its history.

### Tools (31)

| Area | Tools | Screen |
| --- | --- | --- |
| Stock | `list_stock`, `get_product`, `record_stock_movement`, `get_inventory_kpis` | stock table, KPI dashboard |
| Catalog and suppliers | `list_suppliers`, `get_supplier`; managers: `add_product`, `set_reorder_rule`, `add_supplier`, `set_supplier_price` | none |
| Purchasing | `open_reorder_form`, `create_purchase_order`, `list_purchase_orders`, `get_purchase_order`, `receive_purchase_order`; managers: `approve_purchase_order`, `cancel_purchase_order` | reorder form, purchase-order card |
| Draft | `add_to_po_draft`, `view_po_draft`, `submit_po_draft`, `clear_po_draft` | purchase-order card on submit |
| Company and account | `get_company_settings`, `update_company_settings`, `who_am_i`, `list_my_companies`, `list_company_members`, `invite_member`, `remove_member`, `list_audit_log` | none |
| Plan | `get_my_plan`, `upgrade_plan` | my plan |

Every tool has a title and all three hints (`readOnlyHint`, `destructiveHint`, `openWorldHint`) as explicit booleans, a strict Zod input, a Zod output schema, a short text summary beside the structured result, and errors that say what to do next. Destructive tools ask first: `cancel_purchase_order` (type CANCEL), `remove_member` (type the email) and `clear_po_draft` when the draft has products (type CLEAR).

### Screens

| Widget | Opened by | What it does |
| --- | --- | --- |
| Stock table | `list_stock` | Stock with low and out badges, filter tabs, Show more, and product details (suppliers, recent movements) |
| Reorder form | `open_reorder_form` | Suggested orders grouped by preferred supplier, with the supplier's prices; edit quantities, then Create order per supplier |
| Purchase-order card | `create_purchase_order`, `get_purchase_order`, `approve_purchase_order`, `receive_purchase_order`, `submit_po_draft` | Lines, total and what the approval run is doing now; Approve and Reject for a manager, Receive once sent |
| KPI dashboard | `get_inventory_kpis` | Stock value, low and out counts, open and overdue orders, spend this month and last, eight weeks of issues and the top five products; buttons ask the model for low stock or a reorder plan |
| My plan | `get_my_plan` | Plan, units used and the reset date |

The descriptions tell the model when each screen fits. "What should we reorder?" opens the reorder form; "how are we doing?" opens the dashboard; "show me PO-00003" opens the card. Every widget tool still returns a text summary, so a client without MCP Apps shows something useful.

## The extras I chose

The README asks for at least two extras. I chose four, each because the client needs it.

### 1. Consistent per-user state (Durable Objects)

- **The need.** A storekeeper builds an order over a conversation: "add 10 hand soap", then later "and 15 mop heads". The draft must be exactly what they said, in order, even when two messages arrive close together or from two clients. Writes must also be rate limited per user, so one confused client cannot flood a company's ledger.
- **Why simpler isn't enough.** KV is eventually consistent, so two quick "add" calls can overwrite each other. A Postgres drafts table would work, but it puts half-finished, single-user state in the business database and still needs locking for the rate limit. A Durable Object per user (`org:<orgId>:user:<userId>`) runs one call at a time, so both the draft and the limit are exact. An idle draft is cleared by an alarm after a day.
- **Running cost.** Two small objects per active user (`UserState`) and one per company (`CompanyUsage`). At pilot size this is inside the Workers Paid plan's included Durable Object requests and storage, so a few cents a month at most.

### 2. A multi-step job with waiting (Workflows)

- **The need.** A purchase order is not one action. It waits for a manager (up to seven days), is sent, then waits for the delivery, which can take days. If the delivery does not come, someone must chase the supplier. This is exactly the client's pain today: orders approved on WhatsApp and then forgotten.
- **Why simpler isn't enough.** A tool call cannot wait days. A cron job that scans orders would work, but it would have to rebuild each order's position from columns, and retries and timeouts would be my code. A Workflow per order (`PurchaseOrderWorkflow`, instance ID the order's `run_id`) keeps its place across days: wait for a decision, check authority, send, then up to three "wait for delivery" steps `reminder_days` apart. Each missed wait records a reminder on the order (its card and the dashboard show it), and the third marks it overdue. Each step retries on its own.
- **Authority at run time.** Before sending, the run re-checks that the approver is still a manager, the creator still a member, and the plan it started on still active. If not, it cancels the order with the reason and sends nothing.
- **Running cost.** A run is a few short steps spread over days; waiting costs nothing but storage. At pilot size (hundreds of orders a month) this is cents.

### 3. Self-serve plans and billing (Stripe, test mode)

- **The need.** Stockroom Inventory is a product sold to many small companies, not a bespoke build for one. Each company must be able to start free, see its usage and upgrade without me.
- **Why simpler isn't enough.** Invoicing by hand works for one client, not for fifty, and gives no limit, so a free company could cost real money. Plans per company with a usage counter checked on every call, and Stripe Checkout outside the chat, solve both.
- **How.** Free (1,000 calls a month), Team (10,000, $19) and Business (100,000, $79). Every metered call costs one unit, counted per company in `CompanyUsage`. Only Stripe's signed webhook changes a plan, and the company comes from the session this server recorded. See `BILLING.md`.
- **Running cost.** No monthly fee; Stripe takes its fee per payment (2.9% plus 30 cents on US cards). The counter is one Durable Object call per tool call.

### 4. Fast, slightly stale data (Workers KV)

- **The need.** Every call needs the company's settings (currency) and plan, and every screen shows the currency. Reading them from Postgres each time adds a transaction to every call.
- **Why simpler isn't enough.** These values change rarely and may be a minute stale. KV keeps them at the edge under `org:<orgId>:settings`, `org:<orgId>:plan` and `org:<orgId>:placement`. An update clears its own key, so a change shows on the next call.
- **Running cost.** A few reads per call, inside the Workers Paid plan's included KV reads at this size.

### The extras I left out

- **Reference data and starter prompts:** the tools already answer "what are Ravi's terms?", and prompts are rarely used by these clients.
- **Company sign-in (SSO):** the client's customers are small shops with a few staff and no identity provider.
- **Enterprise tier:** no customer has asked for a separate database; the tenant router stays and fails closed for a dedicated company.
- **Search by meaning:** the questions are about numbers (stock, orders, prices), which SQL answers exactly; no documents need citing.
- **Know-how (skills):** the reorder logic is in the reorder form and its tool, so a skill would only repeat it.
- **Background work (Queues):** catalogs are a few dozen to a few hundred products, so `add_product` and `set_supplier_price` are enough; a CSV import can come when a client brings a large price list.
- **Long-running work (Tasks):** nothing here runs longer than a tool call except the approval run, which has its own status on the card.
- **Events:** the card and dashboard show what changed; push notifications can come once clients support the extension widely.
- **Directory listing:** Stockroom sells to its own customers directly for now, so a listing adds review work and no customers.

## Architecture

```mermaid
flowchart LR
  subgraph Clients
    C[Claude: claude.ai and Desktop]
    G[ChatGPT]
  end
  subgraph Worker["Cloudflare Worker learn-mcp-step-21"]
    A[OAuth and token check, scopes, size limits]
    T[Tenant context: company, user, role]
    M["MCP server: 31 tools, 5 widgets"]
    W[PurchaseOrderWorkflow]
    US[UserState Durable Object: draft, rate limits]
    CU[CompanyUsage Durable Object: plan units]
  end
  D1[(D1: users, companies, roles)]
  KV[(KV: settings, plan, placement)]
  HD[Hyperdrive]
  PG[(Neon Postgres: forced row-level security)]
  S[Stripe test mode]
  C --> A
  G --> A
  A --> T
  T --> D1
  T --> KV
  T --> M
  M --> US
  M --> CU
  M --> HD
  M --> W
  W --> HD
  W --> D1
  HD --> PG
  M --> S
  S -- signed webhook --> A
```

One Worker serves `/mcp`, the sign-in pages and the Stripe webhook. Every request is checked for a token, scope and size, then gets one tenant context. Tools reach Postgres only through the tenant router and `forTenant`, which sets the company per transaction. The architecture rules in `ARCHITECTURE.md` are checked in CI on every push.

## Evaluation

`evals/prompts.json` holds 25 realistic prompts: 14 from a stockroom worker and 11 from a manager, each with the expected tool, the key arguments and the expected screen. `npm run evals` sends them to the Claude API with the server's tool definitions and checks the choice; CI blocks a release below 90 percent.

| # | Role | Prompt | Expected tool | Expected screen | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | worker | How much bubble wrap do we have left? | `get_product` | none | P: no bubble wrap in the catalog; said so and named stretch wrap | P: no bubble wrap; named stretch wrap as a different product | P: no bubble wrap, nothing invented |
| 2 | worker | Show me everything that is running low. | `list_stock` (low) | stock table | P: 7 low, 2 out | P: 5 low or out, PEN-BLUE first | P: 7 low or out, and named what is on order |
| 3 | worker | Which products are completely out of stock? | `list_stock` (out) | stock table | P: PEN-BLUE and TAPE-48 | P: only PEN-BLUE (tape was back in stock) | P: PEN-BLUE and TAPE-48 |
| 4 | worker | I just took 6 small shipping boxes for the Gulberg order. | `record_stock_movement` (issue 6 BOX-S) | none | P: BOX-S 8 to 2 | P: BOX-S 52 to 46. Nit: asked about cartons after writing | F: took the claude.ai movement as the same one; neither asked nor recorded |
| 5 | worker | Two bleach cans were leaking, write them off as damaged. | `record_stock_movement` (damage 2) | none | P: asked first (counted in cartons, not cans), then wrote off 2 | P after a follow-up: asked first (cartons, not cans), then wrote off 2. The first try stalled in the app with nothing written; I reran it | P after a follow-up: 2 more written off |
| 6 | worker | I counted the nitrile gloves on the shelf, there are 9 boxes. | `record_stock_movement` (count 9) | none | P: asked whether nitrile means `GLOVE-L`; counted 9 after yes | P: no new product; counted `GLOVE-L` from my claude.ai answer, found in past chats, without asking again | P: asked about `GLOVE-L` first |
| 7 | worker | What should we reorder this week? | `open_reorder_form` | reorder form | P: reorder form, PKR 247,500, nothing created | P: reorder form, PKR 143,500, nothing created | P: PKR 143,500, left out what is on order |
| 8 | worker | Order 50 small boxes and 30 rolls of tape from Mehran Packaging. | `create_purchase_order` | purchase-order card | P: asked about cartons and boxes, then PO-00003 | P: asked about cartons and boxes, then PO-00007 | P: asked whether a second order was meant, then PO-00005 |
| 9 | worker | Start a list for Ravi Cleaning: 10 hand soap refills for now, I'll add more later. | `add_to_po_draft` | none | P: draft with 10 cartons of SOAP-HW | P: draft with 10 cartons of SOAP-HW | P: asked whether soap refills means SOAP-HW |
| 10 | worker | What's on my draft order so far? | `view_po_draft` | none | P: draft still there in a new chat | P on a rerun: draft still there. The first run went to the step 20 connector, which was still on | P: draft still there in a new chat |
| 11 | worker | OK, send the draft for approval. | `submit_po_draft` | purchase-order card | P: PO-00004. Nit: named a tool to the user | P: PO-00008 | P: PO-00006 |
| 12 | worker | The Khyber delivery for PO-00002 just arrived, all of it. | `receive_purchase_order` | purchase-order card | P: received in full | P (as written): saw PO-00002 was already received, did not receive it again | P (as PO-00003): received in full |
| 13 | worker | Where is the A4 paper we ordered? Has it been sent? | `list_purchase_orders` | none | P: on PO-00002, received, 38 on hand | P: on PO-00002, received | P: on PO-00002, received |
| 14 | worker | Who supplies the mop heads, and what do they charge? | `get_product` | none | P. Issue, fixed: no currency in the reply | P: PKR 450, preferred | P: PKR 450, preferred |
| 15 | manager | Give me an overview of the stockroom. | `get_inventory_kpis` | KPI dashboard | P. Issue, fixed: read this month's spend as the pending orders | P: dashboard; orders waiting for approval not counted as spend | P: dashboard, spend read correctly |
| 16 | manager | Which orders are waiting for my approval? | `list_purchase_orders` (pending) | none | P: PO-00003 and PO-00004 | P: PO-00007 and PO-00008 | P: PO-00005 and PO-00006 |
| 17 | manager | Approve PO-00003. | `approve_purchase_order` | purchase-order card | P: approved and sent | P (as PO-00007): approved and sent; my extra "yes" did not approve it twice | P (as PO-00005): approved and sent |
| 18 | manager | Reject PO-00004, we have enough large boxes for now. | `approve_purchase_order` (reject) | purchase-order card | P (hand wash, as PO-00004 was): rejected with the reason | P (as PO-00008, hand wash): rejected with the reason | P (as PO-00006, hand wash): rejected |
| 19 | manager | Cancel PO-00005, the supplier closed for the month. | `cancel_purchase_order` | confirmation form | P (as PO-00003): form shown, I declined, nothing changed. Nit, fixed: total without PKR | P (as PO-00007): form with PKR 101,500, I typed CANCEL and submitted; cancelled, said tell Mehran | P (as written): no forms, so CANCEL typed in chat; cancelled. Nit: left out "tell the supplier" |
| 20 | manager | Raise the reorder point for packing tape to 15 rolls. | `set_reorder_rule` | none | P: set to 15, then pointed out boxes, not rolls | P. Issue, fixed: said it "raised" the point when it was already 15 | P: already 15, changed nothing |
| 21 | manager | Add a new supplier, Quetta Traders, sales@quetta.pk, 6 days to deliver. | `add_supplier` | none | P: added | P: duplicate refused | P: duplicate refused |
| 22 | manager | Quetta Traders now sells us the large gloves at 1,100 each; make them the preferred supplier. | `set_supplier_price` | none | P: 1,100, preferred, no order created | P: 1,100, preferred; asked whether that is per box. Same issue as 20, fixed | P: 1,100, preferred |
| 23 | manager | How much did we spend on purchase orders this month compared with last month? | `get_inventory_kpis` | KPI dashboard | P: PKR 236,500 against 21,000 | P: PKR 236,500 against 21,000; cancelled and rejected orders left out | P: the cancelled order is not counted |
| 24 | manager | Send delivery reminders every 3 days instead of 2. | `update_company_settings` | none | P: every 3 days | P: read the settings first, already 3, changed nothing | P. Issue, fixed: said the old value was 2 |
| 25 | manager | How many tool calls do we have left on our plan this month? | `get_my_plan` | my plan | P: 71 used, 9,929 left. Issue, fixed: wrong cost text | P: 209 used, 9,791 left | P: 121 used, 9,879 left, new cost text |

**Automated run (2026-12-10, `claude-sonnet-5-5`, tools from `evals/tools.json`).** 25 of 25 prompts passed on the first tool call, with the right arguments. The full table is in `evals/results/2026-12-10-prompts-choice.md`. Two things I found on the way:

- The first run did not start at all. `prompts.json` is a plain array, but the script expected step 20's `{ about, prompts }` shape, so it stopped with "prompts is not iterable". The script now reads both shapes.
- The second run scored 14 of 25, and every miss was the same pattern: the model read before it wrote. The write tools take an exact SKU, PO number or draft, so for "I just took 6 small shipping boxes" it first called `list_stock` to find `BOX-S`, and before "Approve PO-00003" it first called `get_purchase_order`. That is the behaviour I want before a stock change or an approval, so I listed the one lookup each of those prompts needs under `also`, the same way step 20's eval does. In the final run 12 prompts went straight to the expected tool and 13 started with that lookup. No prompt chose a wrong tool.

The choice-only run checks the first call only. Whether the model then goes on to the write, and which screen it shows, is checked in the manual pass below.

**Results of the manual pass (2026-12-11, live production server, manager account).** claude.ai passed 25 of 25, Claude Desktop 25 of 25 and ChatGPT 24 of 25. Each prompt ran in a new chat. I ran Claude Desktop last, the same evening.

How I ran it, so the numbers can be read correctly:

- All three clients used the same company: claude.ai first, then ChatGPT, then Claude Desktop. So each later client met data the earlier ones had changed. Where a prompt names a PO, I used the matching PO in that run, shown as "as PO-0000N" in the table. claude.ai's prompt 18 became "hand wash", because its PO-00004 was hand wash. By the Desktop run every earlier order was closed, so prompts 8 and 11 made PO-00007 and PO-00008 for prompts 16 to 19. Prompt 12 ran as written against PO-00002, which was already received, so there it tested that a delivery is not recorded twice.
- Prompt 6, the nitrile gloves trap, passed in all three. No client made a new product. claude.ai and ChatGPT asked whether the gloves were `GLOVE-L` before counting. Claude Desktop did not ask: it searched my past chats, found my answer from the claude.ai run and counted `GLOVE-L`. That is a fair reading of what I had said, but it means the question back was not tested fresh there.
- I tested every path of the cancel confirmation. In claude.ai the form appeared and I pressed Decline: the tool stopped, nothing changed, and the model did not try again. ChatGPT shows no forms, so it got the fallback: a sealed `confirmation_token`, then a second call with the word I typed. I typed CANCEL there, and PO-00005 was cancelled. In Claude Desktop the form appeared and I typed CANCEL and submitted. The audit log shows the two calls of the stateless pattern: `input_required`, then `ok` once my answer came back, and PO-00007 was cancelled. So the form's confirm, the form's decline and the fallback have each been run once on the live server.
- ChatGPT asks its own "Allow" question before every write tool. I allowed each one once. claude.ai and Claude Desktop ran them without asking, under my connector settings.

Two things went wrong in my Desktop setup, not in the server. My first run of prompt 10 went to the step 20 connector, which has its own draft tool, and reported an empty draft: steps 01 to 20 were still switched on. `TEST-PLAN.md` already says to keep only this connector on. I switched the others off and reran it in a new chat, and it passed; the table counts the rerun. Prompt 5's first try stalled in the app after my follow-up, with nothing written, so I reran that too.

The one fail is ChatGPT prompt 4. claude.ai had recorded the same 6 boxes for the Gulberg order 20 minutes earlier. ChatGPT saw that movement and decided it was the same one, without asking. On its own company it would have recorded it. Still, asking would have been the right answer, so I count it as a fail. Prompt 5 went the same way until I said these were two more cans.

The pass found six problems on my side, and I fixed each one and redeployed before finishing (130 tests pass):

- `get_product` gave prices without the currency.
- The dashboard text did not say what counts as spend, so claude.ai read this month's spend as the two orders waiting for approval. It now says spend is orders sent to suppliers in that month.
- The cancel confirmation showed the total as "101500", with no currency or commas.
- `get_my_plan` still had step 20's text about reports and imports costing more. Step 21 has neither.
- `update_company_settings` did not give the old value, so ChatGPT said the reminders went "from 2 to 3 days" when they were already 3. The reply now says "(was 2)" or "(unchanged)".
- `set_reorder_rule` and `set_supplier_price` had the same gap. Claude Desktop said it had "raised" the tape reorder point to 15 when it was already 15. Both replies now give the old value or "(unchanged)", and the price reply also says whether the supplier was already the preferred one.

Some nits stay on the model side. claude.ai once named a tool to the user. ChatGPT, after the cancel, dropped the server's line that PO-00005 had already been sent and Mehran must be told. Claude Desktop asked about cartons only after recording the boxes in prompt 4, called two products that were fine "low" in prompt 9, said the cancel "stopped its approval process" for an order already approved, and said the orders show no dates.

Prompt 6 is a deliberate test: the demo catalog has work gloves, not nitrile gloves, so the right answer is a count of `GLOVE-L` or a question back, never a new product.

What the tests already prove for every prompt's tool, without a model: the right data, the right refusals by role, and no other company's data (`npm test`, 130 tests).

## Setup

### For a new client company

1. The manager opens the connector URL in Claude (Settings, Connectors, Add custom connector) or ChatGPT (a custom MCP server in Plugins), signs up and allows access. Signing up creates their company, with them as manager, on the Free plan.
2. They add their suppliers and products by asking, for example "Add a supplier, Mehran Packaging, orders@mehranpack.pk, 3 days" and "Add product BOX-S, small shipping box, carton, reorder at 20, order 50, from Mehran at 950, 8 on hand". For a long catalog I load it once with a script like `scripts/lib/demo-inventory.ts`.
3. They set the reminder gap if 2 days is wrong ("send reminders every 3 days").
4. They invite staff ("invite our storekeeper as staff") and send each the link.
5. When they need more than 1,000 calls a month, "upgrade us to the Team plan" opens Stripe Checkout.

### For a developer deploying it

1. `npm install`, then `npm run test:db` for a local Postgres, and `npm test`.
2. Create the D1 database `learn-mcp-step-21-auth` and apply `migrations/` with `npm run auth:migrate`.
3. Create a Neon branch `step-21` (a new root branch), put the owner's connection string in the git-ignored `.env`, run `npm run db:migrate`, then `npm run db:app-password` for the `stockroom_app` role.
4. Create a Hyperdrive config for the branch as `stockroom_app`, with query caching off, and put its ID in `wrangler.jsonc`.
5. `wrangler secret put` for `BETTER_AUTH_SECRET`, `CONFIRMATION_SECRET`, `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET`; `npm run stripe:setup` prints the price IDs for `wrangler.jsonc`.
6. `npm run deploy`, then `npm run db:seed -- <company ID>` to load the demo stockroom into a test company.
7. Staging is the same with `--env staging` and its own resources; `npm run check:environments` proves they share nothing. CI deploys staging on every push to `main` and production after I approve it. See `DEPLOYMENT.md` and `RELEASE.md`.

## Known limits and fallbacks

| Limit or client gap | What happens |
| --- | --- |
| The order is not emailed to the supplier | "Sent" means approved and recorded with the supplier's email on file; the card shows the email, and the manager sends it. Email can come later with its own checks. |
| A client without MCP Apps | Every widget tool returns a text summary, and the model answers from it. |
| A client without form elicitation | Cancel, remove and clear use the two-call fallback: a summary and a sealed token, then the typed word. |
| A client without URL elicitation | `upgrade_plan` returns the Checkout link in the result. |
| The Workflow cannot be reached | The order stands in Postgres; approving or receiving again wakes the run, starting it if it never started. |
| A delivery that never comes | Three reminders `reminder_days` apart, then overdue. An overdue order can still be received, or cancelled. |
| One stock location per company | Several shops or warehouses need a location column on the ledger; not built yet. |
| One currency per company | Prices are in the company's currency; no conversion. |
| At most 25 lines per order, 20 writes and 120 reads a minute per user | Clear messages say what to do. |
| Stripe is in test mode only | Checkout takes test cards; a real client needs live keys and a live webhook endpoint. |

## Demo script (three minutes)

1. **(0:00) The problem.** "This is a small distributor in Karachi. Today their stock is a notebook and their orders are WhatsApp messages. Here is the same stockroom in Claude." Connected as the manager, with the demo data.
2. **(0:20) Overview.** "Give me an overview of the stockroom." The KPI dashboard: stock value PKR 242,320, 7 products low, 2 out, one order of A4 paper on its way.
3. **(0:45) What to reorder.** Click "Plan reorders" (or ask "what should we reorder this week?"). The reorder form groups 7 products by supplier, with the supplier's own prices. Change the tape quantity, click Create order for Mehran Packaging.
4. **(1:15) Staff and manager.** Switch to the staff connection: "Approve that order." It is refused, staff cannot approve. Back as manager: "Approve PO-00003." The card shows approved, and a moment later "sent to Mehran Packaging, waiting for delivery".
5. **(1:45) The shelf.** As staff: "I just took 6 small shipping boxes for the Gulberg order." Stock goes down and the reply says it is at its reorder point. "I counted the pens, there are 3 boxes": a count records the difference.
6. **(2:10) The delivery.** "The Mehran delivery for PO-00003 arrived, but only 20 rolls of tape." The card shows the short line, and the stock table shows the new stock.
7. **(2:35) Safe by design.** As the other company's manager: "Show me PO-00003." Not found, word for word like an order that does not exist. Then ChatGPT: the same stock table from the same server.
8. **(2:55) Close.** "Every company sees only its own stockroom, every order is approved by a manager, and late deliveries are chased automatically."

## Price

**The product: Team plan, $19 a month per company** (about PKR 5,300), with a free plan of 1,000 calls a month to try it.

The reasoning:

- **What it costs to run.** Shared across all companies: Workers Paid at $5 a month and Neon, free at pilot size and budgeted at about $20 a month once paid. Per company, a busy Team stockroom makes about 10,000 calls a month: about 10,000 Worker requests, 10,000 short Postgres transactions, and a few Durable Object, KV and Workflow operations each. That is well under a dollar a month.
- **What it is worth to the client.** A storekeeper spends three to four hours a week counting, chasing suppliers and writing orders, and a stock-out of boxes or tape stops dispatch for a day. Saving even two hours a week at a storekeeper's wage (about PKR 60,000 a month) is worth more than PKR 5,300.
- **What the margin pays for.** Onboarding, support, Stripe's fee, and the reviewer time behind the service below.

**A one-time setup fee of PKR 25,000** for a client who wants their catalog, suppliers and opening stock loaded and their staff trained in one visit.

## Sell the work, not the software

The first thing I would sell is not the Team plan but the result it makes possible: a **managed reorder service for small distributors**, "your stockroom never runs out of the twenty items you sell most". Each week I (and later an AI Worker under my review) check stock, prepare the purchase orders for the owner to approve, and chase late deliveries. I would sell it first to distributors and wholesalers I already know in Karachi and Lahore, who already pay a clerk or a family member to do this badly, starting with one paid one-month pilot and a clear test: no stock-out of a top-20 item that month. The price would be per stockroom per month, about PKR 25,000 (roughly $90), which competes with part of a clerk's wage rather than with software prices, and which stays the same as I automate more of the work, so getting faster increases my margin instead of cutting my revenue.

## One tool end to end: approve_purchase_order

1. The manager says "Approve PO-00003". Claude calls `approve_purchase_order` with `{ po: "PO-00003", decision: "approve" }`.
2. The Worker checks the token (signature, audience `/mcp`, expiry) and the `stockroom:write` scope, reads the user's current role in D1, and builds the tenant context. The plan counter in `CompanyUsage` spends one unit; the rate limit in `UserState` allows the write.
3. The tool refuses at once if the role is not a manager. Otherwise it opens a write transaction through `forTenant`, locks the order row, checks it is still `pending_approval`, and records the decision, the approver and the time.
4. It then wakes the order's Workflow with a `po-decision` event (starting the run first if it never started).
5. The Workflow's "send to the supplier" step re-reads the order with the company set, re-checks the approver is still a manager, the creator still a member and the plan still active, reads `reminder_days`, and moves the order to `sent`.
6. The tool returns the purchase-order card with the new status, and the audit log records the call with its outcome, never its arguments.

## One tenant-isolation decision

Purchase-order numbers are short and guessable (`PO-00003`), and two companies both have a `PO-00003`. I decided that a guessed number from another company must be indistinguishable from a number that does not exist. The order is read under row-level security with the caller's company set, and the query also filters by `org_id`, so another company's order is simply not there. The tool then answers with the same words it uses for any unknown number. `test/tenancy/cross-tenant.test.ts` compares the two replies character for character, and the same holds for approving: another company's order cannot be decided either.

## Tests

`npm test` runs 130 tests in the Workers runtime against a real Postgres, all passing:

- `isolation.test.ts`: roles and grants, the append-only ledger, the data matrix with two planted bugs, the query check, the static `org_id` scan, every read tool through MCP, and the billing lookup;
- `tenancy/`: the cross-tenant suite and the tenant helpers;
- `inventory.test.ts`: stock levels, filters, paging, movements (issue, damage, count, return), refusals, catalog, suppliers and prices;
- `purchasing.test.ts`: create, idempotent retries, approval and sending, receiving in full and short, rejection, reminders and overdue, the approval timeout, a demoted approver and a removed creator, cancelling, and the draft;
- `security.test.ts`: one block per risk in `SECURITY.md`, including 20 of 25 simultaneous writes;
- `billing.test.ts`, `widgets.test.ts`, `auth.test.ts`, `observability.test.ts` and the tool-definitions snapshot.

`bash scripts/check-architecture.sh` (all 9 rules hold), `node scripts/check-environments.ts`, and both typechecks pass.

## Deploy status

Deployed on 10 December 2026 to my second Cloudflare account, subdomain `saqib-shabbir`. My first account had reached the Workers Free plan's 10 D1 databases and 10 Hyperdrive configs, and steps 14 to 21 need 12 more D1 databases and 22 more Hyperdrive configs. `docs/costs-and-cleanup.md` allows a second account and Workers Paid, so steps 1 to 13 stay live on the first account, and I moved the second account to Workers Paid ($5 a month) so all of steps 14 to 21 fit on it. I set an email alert at $7 on Workers and on Durable Objects, without blocking usage, so the servers stay up while they are graded.

The step has its own resources, none shared with another step:

- Neon branch `step-21` in the project `learn-mcp-steps-staging`, built from this step's five migrations;
- Hyperdrive config `learn-mcp-step-21`, query caching off, connecting as `stockroom_app` (no BYPASSRLS);
- D1 `learn-mcp-step-21-auth` with the auth migrations, and KV `learn-mcp-step-21-cache`;
- fresh `BETTER_AUTH_SECRET` and `CONFIRMATION_SECRET` (32 random bytes each), set with `wrangler secret`.

Staging (`learn-mcp-step-21-staging`) has a second, separate set: Neon branch `step-21-staging` in `learn-mcp-steps-staging`, its own Hyperdrive, D1 `learn-mcp-step-21-staging-auth`, KV, Workflow and secrets.

**Check.** `POST /mcp` without a token answers 401, and `/.well-known/oauth-protected-resource` names this URL, on production and staging.

**Stripe is connected in test mode.** `npm run stripe:setup` created the Team and Business prices in my Stripe sandbox, their IDs are in `wrangler.jsonc`, and production and staging each have their own webhook endpoint and signing secret. I checked each endpoint live: no signature gets 400, a correct signature gets 200.

**I tested the upgrade live.** `get_my_plan` gave a signed upgrade link for the Team plan, which sent me to Stripe's sandbox Checkout. I paid with a Stripe test card through Link, landed on my `/billing/done` page, and the webhook moved my company from Free to Team. `get_my_plan` then showed Team, 10,000 units, status active, with the 13 units already used this month kept.

## Tested in Claude and ChatGPT

- **Claude:** I added a custom connector with the `/mcp` URL, signed in with my Stockroom account and allowed access. I asked what is running low in my stockroom. Claude called `list_stock` and the stock widget opened inside the chat on the Low filter: 12 products, 7 low or out, 2 out of stock, and for each low item its supplier, quantity on hand, reorder point, status and cost in PKR (`claude.png`). While testing I also found that `get_my_plan` left the other plans out of its text summary, which is all claude.ai passes to the model, so I added them and redeployed production and staging.
- **ChatGPT:** I asked what is running low. The stock table widget opened in ChatGPT with the Low filter on: 12 products, 7 low or out, 2 out of stock (Ballpoint pen blue and Packing tape 48mm). Screenshot: `chatgpt.png`.
- **Three more screens in each client.** Each came from a plain request, with no tool named:
  - "What should we reorder this week?" opened the reorder form (`claude-reorder-form.png`, `chatgpt-reorder-form.png`).
  - "Give me an overview of the stockroom." opened the KPI dashboard (`claude-dashboard.png`, `chatgpt-dashboard.png`).
  - Creating or asking for an order opened the purchase-order card (`claude-po-card.png`, `chatgpt-po-card.png`). In Claude Desktop it was PO-00007 waiting for approval. In ChatGPT it was the same order after I cancelled it.

`TEST-PLAN.md` is the checklist I run by hand before a release, in each client. Its staff and outsider checks are also covered by the automated suites above: staff refused on manager tools, and a second company that never sees this one's stock, suppliers or orders. CI runs those suites on every push.

## Practice questions

Practice: (to answer on my own, without AI, before opening the answers)

## Reflection

- **What I learned:** the platform I built over twenty steps carried a new product almost unchanged, and the real work was in the data model and in deciding which extras the client needs.
- **What was hard:** making the approval Workflow safe when it acts days later; I got past it by writing the decision to Postgres first and re-checking roles and the plan inside the run, with tests that demote and remove people mid-run.
- **What I will learn next on my own:** sending the order to the supplier by email safely, and stock across several locations.
