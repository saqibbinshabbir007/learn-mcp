# Step 19: Generative UI Dashboard

Live MCP URL: https://learn-mcp-step-19.saqib-shabbir.workers.dev/mcp

## What I did

- **Design.** The dashboard has no page and no menu. The user says what they want, and the model picks the tools; each tool's result opens its widget. `DASHBOARD.md` maps ten example intents to the tools, skills and widgets each one needs.
- **Widget library** (`widgets/lib`). All five widgets are now built from one small library:
  - `Card` with its loading, error and message states;
  - KPI cards with a delta, sparkline and target bar;
  - `DataTable`;
  - `ColumnChart`, `BarList` and `Segmented`;
  - form fields;
  - report status pieces.

  The props style is the same everywhere. Components take plain data and never call tools themselves; only widgets do. Theming comes from the host's CSS variables, so the widgets match Claude and ChatGPT in light and dark mode. The KPI card layout follows the "Stat Card" (chatcn) and "KPI Stat Card" patterns on 21st.dev, rebuilt in plain CSS.
- **A missing tool: `get_sales_kpis`.** It answers "how are we doing?" with four numbers for a period:
  - revenue, orders, average order value and new customers;
  - each against the same stretch of the previous period;
  - a six-month revenue trend;
  - progress toward the playbook's monthly target.

  It opens the new KPI cards widget, where the user can switch between month, last month, quarter and year. The date arithmetic is in `src/dashboard/periods.ts` as pure functions with their own tests: short months, year boundaries and quarters.
- **The `monthly-sales-review` skill** now builds a small dashboard: KPI cards first, then at most one chart, the orders table only when one order explains a change, and never the order form. A test checks that every tool the skill names exists.
- **Evals.** `evals/dashboard-prompts.json` has 20 realistic intents, each with the expected tool and widget. They run through the same script as step 17, with `EVAL_SET=evals/dashboard-prompts.json npm run evals`, and `evals/dashboard-manual.md` records the run in Claude and ChatGPT.
- **Tests.** 204 tests in 19 files pass. They include the new dashboard suite and the updated widget, tool-list and tool-definition tests.

## One tool end to end: get_sales_kpis

1. "How are we doing this quarter?"
2. The model calls `get_sales_kpis` with `period: "this_quarter"`.
3. The guard checks the token and the `stockroom:read` scope, and the tenant module resolves the company.
4. One read transaction, through the tenant router with the company set, runs:
   - the totals for this quarter to date and the same days last quarter;
   - the new customers in both;
   - the six-month trend;
   - the playbook target.
5. The currency comes from the company's cached settings.
6. The result has a text summary for clients without apps, and structured data for the KPI cards.
7. The user presses "Year" in the widget. The widget calls `get_sales_kpis` again through the host, and the server checks everything again.

## One tenant-isolation decision

The widgets carry no data of their own. Every number arrives in a tool result, and every period switch, regroup, page or submit goes back through the host as a new tool call with the user's token. So the server checks the company and role on every interaction, not just the first one. The widget HTML is the same for every company, and a test checks it holds none of their data.

`test/dashboard.test.ts` checks three things:

- an empty company sees zeros and no target;
- another company's results contain none of the first company's names;
- its revenue matches a direct SQL sum over its own rows only.

## Where generative UI worked, and where a fixed UI would be better

- **Worked well:**
  - Open questions like "how are we doing?" or "prepare the monthly review". The model combines KPI cards and one chart for exactly that request, and the text summary still works where no widget shows.
  - Small follow-ups, like "now by customer", which the widget handles without a new chat turn.
- **A fixed UI would be better:**
  - **Data entry many times a day.** Staff entering twenty orders want the same form in the same place every time. Asking for it in words each time is slower than a button.
  - **Glanceable monitoring.** A sales manager who checks the same four numbers every morning would rather have a pinned page than ask.
  - **"No charts, just text".** Prompt 20 in the dashboard set asks for text only, but a tool always attaches its widget. The model can only choose not to call the tool. That is a limit of tying a widget to a tool.

So I would keep generative UI for questions and reviews, and give staff a fixed order screen.

## Deploy status

Deployed on 10 December 2026 to my second Cloudflare account, subdomain `saqib-shabbir`. My first account had reached the Workers Free plan's 10 D1 databases and 10 Hyperdrive configs, and steps 14 to 21 need 12 more D1 databases and 22 more Hyperdrive configs. `docs/costs-and-cleanup.md` allows a second account and Workers Paid, so steps 1 to 13 stay live on the first account, and I moved the second account to Workers Paid ($5 a month) so all of steps 14 to 21 fit on it. I set an email alert at $7 on Workers and on Durable Objects, without blocking usage, so the servers stay up while they are graded.

The step has its own resources, none shared with another step:

- Neon branch `step-19` in `learn-mcp-steps-14-plus`, and `step-19` in `learn-mcp-tenant-enterprise-2` for the enterprise company, both built from this step's migrations;
- Hyperdrive configs `learn-mcp-step-19` and `learn-mcp-step-19-tenant-enterprise`, query caching off, connecting as `stockroom_app` (no BYPASSRLS);
- D1 `learn-mcp-step-19-auth` with the auth migrations, and KV `learn-mcp-step-19-cache`, plus the step's queues and their dead-letter queues;
- fresh `BETTER_AUTH_SECRET` and `CONFIRMATION_SECRET` (32 random bytes each), set with `wrangler secret`.

Staging (`learn-mcp-step-19-staging`) has a second, separate set: Neon branch `step-19-staging` in `learn-mcp-steps-staging` and in `learn-mcp-tenant-enterprise-3`, its own Hyperdrive, D1 `learn-mcp-step-19-staging-auth`, KV, queues, Workflow and secrets.

**Check.** `POST /mcp` without a token answers 401, and `/.well-known/oauth-protected-resource` names this URL, on production and staging.

I checked the widgets in the local preview (`npm run preview:widgets`, sample data). The KPI cards, order form, orders table and sales chart all render. Next I take `claude.png` and `chatgpt.png`, each showing two intents producing two different widgets.

## Tested in Claude and ChatGPT

- **Claude:** I added a custom connector with the `/mcp` URL, signed in with my Stockroom account and allowed access. I asked for a sales dashboard for 2026. `get_sales_kpis` opened the KPI widget with revenue, orders, average order, new customers and a six month revenue line. The widget said no revenue target was set, so as an admin I set a monthly target of PKR 180,000 in the playbook and asked for last month. The widget then showed November at PKR 176,140, 98 percent of target (`claude.png`).
- **ChatGPT:** I asked for the November dashboard against our target. The KPI widget opened in ChatGPT: 176,140 revenue, 13 orders, average order 13,549, and 98 percent of the 180,000 target. Screenshot: `chatgpt.png`.

## Reflection

- **What I learned:** generative UI works when each widget does one job and its tool's description says clearly when to pick it. The dashboard is then just the model combining a few honest pieces.
- **What was hard:** deciding what the model should not show. My first version of the review opened every widget. Writing the rule "KPI cards first, at most one chart" into the skill made the result calmer and easier to read.
- **What I will learn next on my own:** letting a widget ask the model for a follow-up, and per-user layout preferences stored in the Durable Object.
