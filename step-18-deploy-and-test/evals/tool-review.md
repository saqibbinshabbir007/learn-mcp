# Tool set review

This reviews the whole tool set (32 tools), not one tool at a time. It looks for tools that overlap, or that a model could confuse, for each prompt in `prompts.json`. Each row is a proposal. I decide it, and nothing here is applied until I do. Prompts that list `also` in `prompts.json` are the places where two tools are both reasonable today.

| # | Tools | Overlap | Proposal | Decision |
| --- | --- | --- | --- | --- |
| 1 | `list_recent_events`, `list_orders` | "What's new?" could mean new orders, which both can answer. | Keep both. Say in `list_recent_events` that it is for "since I last checked" and threshold alerts, and in `list_orders` that it is for a date range or a customer. | Pending |
| 2 | `get_sales_summary`, `answer_business_question` | Top products and best customers can come from either. | Keep both. `get_sales_summary` is the chart. Point its description at "show a chart", and `answer_business_question` at a one-line answer. | Pending |
| 3 | `generate_sales_report`, `start_sales_report` | Both start the same Workflow. One is a task, the other a run ID for clients without Tasks. | Merge later. When both clients support Tasks, remove `start_sales_report` and keep `get_report_status` for the run-ID path. Until then keep both, and say in `start_sales_report` "use only if generate_sales_report is not available". | Pending |
| 4 | `create_order`, `open_order_form`, `add_to_draft` with `submit_draft` | Three ways to make an order. | Keep all three, and make the descriptions name the case: everything known, then `create_order`; the user wants to fill it in, then `open_order_form`; building it over several messages, then the draft. | Pending |
| 5 | `who_am_i`, `list_my_companies` | Both answer "which company am I in?" | Rename `list_my_companies` to `list_companies_i_can_join`? It lists every company the user belongs to, for reconnecting to another. | Pending |
| 6 | `search_sales_policy`, `get_company_playbook` | Discount rules could be in either. | Keep both. The playbook holds targets and how the company sells, and policies hold rules. Add "for rules and limits, use search_sales_policy" to the playbook's description. | Pending |
| 7 | `describe_schema`, `compare_designs` | Both are database-design teaching tools from step 5, and staff never need them. | Hide both from members, or remove them in step 18's production tool set. | Pending |
