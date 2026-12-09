# The intent-driven sales dashboard

There is no dashboard page and no menu. The user says what they want in plain language. The model picks the tools, each tool's result opens its widget, and the widgets together are the dashboard for that request. All data comes live from the company's own rows in Neon, through the tenant router.

## Ten intents and what each needs

| # | Intent (what the user says) | Tools, in order | Skill | Widgets shown |
| --- | --- | --- | --- | --- |
| 1 | "How are we doing this month?" | `get_sales_kpis` (this_month) | none | KPI cards |
| 2 | "Are we on target this quarter?" | `get_sales_kpis` (this_quarter) | `company-playbook` if the user asks what the target means | KPI cards with the target bar |
| 3 | "Prepare the monthly review for November" | `get_sales_kpis` (last_month), `get_sales_summary` by product, `get_sales_summary` by customer, `list_orders` only if one order explains a change | `monthly-sales-review`, `company-playbook` | KPI cards, then one sales chart |
| 4 | "Chart revenue by month this year" | `get_sales_summary` (by month) | none | Sales chart |
| 5 | "Which products sold most this quarter?" | `get_sales_summary` (by product, limit 5) | none | Sales chart, regroupable |
| 6 | "Show today's orders" | `list_orders` (today) | none | Orders table, with order details on click |
| 7 | "Orders from Lahore Traders this month" | `list_orders` (customer, from) | none | Orders table |
| 8 | "Enter a new order for Karachi Foods" | `open_order_form` (customer_email) | none | Order form, which calls `create_order` |
| 9 | "Run the approved 2025 report" | `generate_sales_report` (Tasks) or `start_sales_report` | none | Report status, which polls and approves |
| 10 | "What's new since this morning?" | `list_recent_events`, then `list_orders` for the new orders if the user wants them | none | none, then the orders table |

**One tool, one widget, one job.** Intent 3 is the only one that builds a multi-widget dashboard, and the `monthly-sales-review` skill says which widgets and in what order:

1. KPI cards first;
2. at most one chart;
3. the table only when it explains something;
4. never the order form.

## The widget library (`widgets/lib`)

Five kinds of component, with the same props style. Each takes plain data, never calls a tool itself, and follows the host's theme through the CSS variables in `widgets/shared/styles.css`.

| Component | What it is for | Used by |
| --- | --- | --- |
| `Card`, `Loading`, `ErrorCard`, `Notice`, `Footer` | The frame of every widget, and its loading, error and message states | all five widgets |
| `KpiGrid`, `KpiCard`, `Delta`, `Sparkline`, `GoalBar` | A number against the previous period. The delta is colored by whether the change is good news (`good_when`), not by its sign | kpi-cards |
| `DataTable` with `Column` | Rows with numeric columns aligned, optional selection by click or keyboard | orders-table, task-status |
| `ColumnChart`, `BarList`, `Segmented` | Values over time, named values largest first, and a switch for what is shown | sales-chart, kpi-cards |
| `Field`, `LineRow` | Labelled inputs and order lines | order-form |
| `StatusPill`, `ProgressTrack`, `Tiles` | Long-running work and its summary | task-status, sales-chart |

The KPI card's layout (value, change chip with arrow, comparison text, trend line, target bar) follows the "Stat Card" and "KPI Stat Card" patterns on 21st.dev (https://21st.dev/@aadixc0de/components/stat-card and https://21st.dev/@emiralbayrak038/components/kpi-stat-card). It is rebuilt in plain CSS on the host's variables, so it matches Claude's and ChatGPT's own look in light and dark mode.

**Helping the model choose.** Each widget-backed tool's description says:

- when to use it ("Use it first for 'how are we doing?'");
- what the widget lets the user do ("which the user can regroup");
- which neighbour to use instead ("for individual orders use list_orders").

The widget resources carry a one-line description too.

## Tenant isolation

- **Data.** Every widget gets its data only from a tool result, and every tool reads through the tenant router with the company from the verified token. The widget HTML is the same for every company, and a test checks that it holds no company data.
- **Calls from widgets.** When a widget switches the period, regroups the chart, pages the table or submits the form, it calls the tool again through the host. The server checks the token, the company and the role again, exactly as for the model's own calls.
- **Proof.** `test/dashboard.test.ts`:
  - an empty company sees zeros and no target;
  - another company's results hold none of the first company's names;
  - its revenue is computed from its own rows.
