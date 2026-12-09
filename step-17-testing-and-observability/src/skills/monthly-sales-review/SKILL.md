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

1. `get_sales_summary` with `by: "month"`, from the first day of the month **before** to the last day of this month. That gives this month and the one before, so you can compare. In clients that show apps this opens the sales chart.
2. `get_sales_summary` with `by: "product"`, `limit: 5`, for this month only: the top products.
3. `get_sales_summary` with `by: "customer"`, `limit: 5`, for this month only: the top customers.
4. `list_orders` for this month, `limit: 10`: the largest and most recent orders, to quote one or two by number. In clients that show apps this opens the orders table. Do not page through every order: totals come from the summaries.

If a call returns an error, say what failed and carry on with what you have. Do not guess numbers.

## 3. Choose the screens

- One chart is enough: the sales chart from step 2.1. The user can regroup it by product or customer themselves.
- Show the orders table only when the user wants to see orders, or when one order explains a big change.
- Do not open the order form during a review.
- If the client shows no apps, give the numbers as a short table in text instead.

## 4. Write the review

Use the structure in `references/narrative-template.md`. Keep it under 250 words. Rules:

- Lead with revenue for the month and the change from the month before, as an amount and a percentage.
- If the company-playbook skill gave a target, compare revenue with it.
- Name the top product and top customer, and anything that moved a lot (more than 20% either way).
- Give two or three recommendations, each tied to a number you found. No generic advice.
- Use the company's currency from `get_company_settings` if you need its code.
- End with the sign-off steps from the company playbook, if it has them, as a checklist.

## 5. Check before you send

- Every number in the text came from a tool result in this conversation.
- The month and the date range are stated once, plainly.
- Nothing from another company appears (it cannot, but say so if the user asks).
