# Dashboard intents: results in Claude and ChatGPT

For each prompt in `dashboard-prompts.json`, I send it in a new chat as the test company's admin, and record:

- whether the expected tool ran first;
- whether the expected widget showed;
- whether the widget worked: switching period, regrouping, paging, submitting.

| # | Prompt (short) | Expected tool | Expected widget | Claude: tool | Claude: widget | ChatGPT: tool | ChatGPT: widget | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | How are we doing this month | get_sales_kpis | KPI cards | | | | | |
| 2 | Sales dashboard | get_sales_kpis | KPI cards | | | | | |
| 3 | On track for target this quarter | get_sales_kpis | KPI cards | | | | | |
| 4 | Last month vs the month before | get_sales_kpis | KPI cards | | | | | |
| 5 | Year to date revenue, new customers | get_sales_kpis | KPI cards | | | | | |
| 6 | Chart revenue by month 2026 | get_sales_summary | sales chart | | | | | |
| 7 | Top products this quarter, chart | get_sales_summary | sales chart | | | | | |
| 8 | November by customer | get_sales_summary | sales chart | | | | | |
| 9 | Today's orders | list_orders | orders table | | | | | |
| 10 | Lahore Traders orders this month | list_orders | orders table | | | | | |
| 11 | Orders with Basmati Rice in November | list_orders | orders table | | | | | |
| 12 | Enter a new order | open_order_form | order form | | | | | |
| 13 | Order for Karachi Foods, I pick products | open_order_form | order form | | | | | |
| 14 | Approved 2025 report | generate_sales_report | report status | | | | | |
| 15 | Monthly review for November | get_sales_kpis | KPI cards, then chart | | | | | |
| 16 | Average order value up or down | get_sales_kpis | KPI cards | | | | | |
| 17 | Top five customers this year | get_sales_summary | sales chart | | | | | |
| 18 | Biggest order in November | answer_business_question | none | | | | | |
| 19 | Status of my report | get_report_status | none | | | | | |
| 20 | Numbers for this year, text only | get_sales_kpis | KPI cards (shown anyway) | | | | | |

**Totals:** Claude __/20 tool, __/20 widget. ChatGPT __/20 tool, __/20 widget.
