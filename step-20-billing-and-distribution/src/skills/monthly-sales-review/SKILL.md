---
name: monthly-sales-review
description: Prepare a company's monthly sales review from Stockroom data. Use when the user asks for a monthly review, a month-end report, how a month went, or a comparison of one month with the last.
---

# Monthly sales review

A short, honest review of one month of sales for the signed-in company, with screens where the client shows them and a summary the user can forward.
Every tool here works only on the signed-in company's data. Never ask for or pass a company ID.

## 1. Settle the month

- If the user named a month, use it. If not, use the last full calendar month and say which one you chose.
- Work out its first and last day as YYYY-MM-DD (`from` and `to`). Use the same days for every call below.
- If the company has a playbook, load the `company-playbook` skill now. It holds the company's monthly target, product terms and sign-off steps.

## 2. Pull the numbers (in this order)

1. `get_sales_kpis` with `period: "last_month"` for the last full month, or `period: "this_month"` while the month is still running. Pass `as_of` only to review an older month: any day in the month after it. It gives revenue, orders, average order value and new customers, each against the month before, the six-month trend and progress toward the playbook target. In clients that show apps this opens the KPI cards.
2. `get_sales_summary` with `by: "product"`, `limit: 5`, `from` and `to` set to the month: the top products. In clients that show apps this opens the sales chart, which the user can regroup by customer or month.
3. `get_sales_summary` with `by: "customer"`, `limit: 5`, for the same days: the top customers.
4. `list_orders` for the month, `limit: 10`, only when one order explains a big change or the user asks to see orders. In clients that show apps this opens the orders table. Do not page through every order: totals come from the KPIs and summaries.

If a call returns an error, say what failed and carry on with what you have. Do not guess numbers.

## 3. Choose the screens

The review is a small dashboard built for this request, not a fixed page:

| What the user needs | Widget | Tool |
| --- | --- | --- |
| How the month went, against last month and the target | KPI cards | `get_sales_kpis` |
| Where the revenue came from | Sales chart | `get_sales_summary` |
| The orders behind a change | Orders table | `list_orders` |
| A year's full report, approved by an admin | Report status | `generate_sales_report` |

- Show the KPI cards first, then at most one sales chart. Two charts of the same numbers add nothing.
- Show the orders table only when the user wants to see orders, or when one order explains a big change.
- Do not open the order form during a review.
- If the client shows no apps, give the numbers as a short table in text instead.

## 4. Write the review

Use the structure in `references/narrative-template.md`. Keep it under 250 words. Rules:

- Lead with revenue for the month and the change from the month before, as an amount and a percentage, from `get_sales_kpis`.
- If `get_sales_kpis` returned a target, compare revenue with it. Its currency is in the same result.
- Name the top product and top customer, and anything that moved a lot (more than 20% either way).
- Give two or three recommendations, each tied to a number you found. No generic advice.
- End with the sign-off steps from the company playbook, if it has them, as a checklist.

## 5. Check before you send

- Every number in the text came from a tool result in this conversation.
- The month and the date range are stated once, plainly.
- Nothing from another company appears (it cannot, but say so if the user asks).
