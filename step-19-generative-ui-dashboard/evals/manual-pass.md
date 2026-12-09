# Manual pass: claude.ai, Claude Desktop and ChatGPT

For each of the 30 prompts in `prompts.json`, I send the prompt in a new chat, with only the Stockroom connector on, as a test user with the prompt's role (manager means a company admin; staff means a member). I record whether the right tool ran and the right widget showed. On a failure I record what happened and the description change I made, then the result after the change. Write prompts run against the test company only.

The automated run needs Claude API credits. Until a key with credits is in `.dev.vars`, this full manual pass in both clients stands in for it, as the step allows.

Legend: P = pass, F = fail, n/a = not available in that client.

| # | Prompt (short) | Expected tool | Widget | claude.ai first | claude.ai final | Desktop | ChatGPT first | ChatGPT final | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Orders 30 Nov to 6 Dec | list_orders | orders table | | | | | | |
| 2 | Order SO-0042 | get_order | none | | | | | | |
| 3 | Sales by month, chart | get_sales_summary | sales chart | | | | | | |
| 4 | Top products in November | answer_business_question | none | | | | | | |
| 5 | Best customers | answer_business_question | none | | | | | | |
| 6 | Average order value | answer_business_question | none | | | | | | |
| 7 | Revenue by city | answer_business_question | none | | | | | | |
| 8 | Slow movers | answer_business_question | none | | | | | | |
| 9 | Karachi Foods orders | list_orders | orders table | | | | | | |
| 10 | Something for biryani | find_products | none | | | | | | |
| 11 | Damaged goods returns | search_sales_policy | none | | | | | | |
| 12 | 15% discount allowed? | search_sales_policy | none | | | | | | |
| 13 | Order 10 Sugar 5kg | create_order | none | | | | | | |
| 14 | Open the order form | open_order_form | order form | | | | | | |
| 15 | Add to draft | add_to_draft | none | | | | | | |
| 16 | What's in my draft | view_draft | none | | | | | | |
| 17 | Submit my draft | submit_draft | none | | | | | | |
| 18 | Throw away my draft | clear_draft | none (confirmation form) | | | | | | |
| 19 | Import this CSV | bulk_import_orders | none | | | | | | |
| 20 | Sales report for 2025 | generate_sales_report | task status | | | | | | |
| 21 | Any new orders? | list_recent_events | none | | | | | | |
| 22 | Crossed the threshold? | list_recent_events | none | | | | | | |
| 23 | Invite sana@ | invite_member | none | | | | | | |
| 24 | Who is on our team | list_company_members | none | | | | | | |
| 25 | Remove faraz@ | remove_member | none (confirmation form) | | | | | | |
| 26 | Currency to USD | update_company_settings | none | | | | | | |
| 27 | Revenue target 2,500,000 | update_company_playbook | none | | | | | | |
| 28 | Audit log for remove_member | list_audit_log | none | | | | | | |
| 29 | Which company, my role | who_am_i | none | | | | | | |
| 30 | Tables in the database | describe_schema | none | | | | | | |

**Totals:** claude.ai __/30 first, __/30 final. Claude Desktop __/30. ChatGPT __/30 first, __/30 final.
