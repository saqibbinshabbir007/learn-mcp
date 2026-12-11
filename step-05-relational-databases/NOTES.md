# Step 05: Relational Databases and Normal Forms with Neon

Live MCP URL: https://learn-mcp-step-05.saqibshabbir.workers.dev/mcp

## What I built

The step 04 server now has a real business database. Sign-in stays in D1; the KV notes are gone, and sales data lives in Neon Postgres.

- **Neon:** a `step-05` branch for this step (made from the project's main branch) and a `step-05-dev` branch to try things on. Later steps get their own branches, so a later migration can never break this one while it is graded.
- **Driver:** node-postgres (`pg`), the driver Neon recommends for Workers once Hyperdrive sits in front of it (step 6). Each tool call opens one connection, runs inside a `READ ONLY` transaction with a 5 second statement timeout, and closes it. Every client has an error listener, so a dropped connection is logged instead of crashing the request.
- **Migrations:** numbered SQL files in `db/migrations/`, applied by `npm run db:migrate` (`scripts/migrate.ts`). Each file runs in a transaction together with the row that records it in `schema_migrations`, and an advisory lock stops two runners from applying the same file twice.
- **Three read-only tools:** `describe_schema`, `answer_business_question` (ten named questions) and `compare_designs`. Every query is fixed SQL in `src/sales/`, with the company as parameter `$1`. The model picks a question from an enum; it can never send SQL.
- **A read-only database role:** the Worker connects as `stockroom_reader`, which may only `SELECT` from the five sales tables and the flat sheet. I created it with SQL rather than in the Neon console, because console roles join `neon_superuser`. The script checks that the role has no superuser, create-database, create-role or bypass-RLS power. The owner's connection string is used only by the scripts, from the git-ignored `.env`.

## Tables, rows and keys, using what we built

- A **table** holds one kind of thing: `customers` holds customers. A **row** is one of them: Karachi Foods.
- A **primary key** names one row. In `orders` it is `(org_id, order_id)`: the company plus the order's number inside that company.
- A **foreign key** points at a row in another table. `orders (org_id, customer_id)` must match a row in `customers`, so an order can never name a customer who does not exist.
- **One-to-many:** one customer has many orders. **Many-to-many:** an order has many products and a product is on many orders, so `order_items` sits between them, one row per product on an order.

## The flat spreadsheet and its anomalies

Migration `0001` loads `staging.flat_sales`: 296 rows, one per order line, for 151 orders from December 2025 to November 2026. The customer's name, email and city and the product's name, category and price are repeated on every row, and every column is text, as a spreadsheet import gives you. I ran these against the `step-05-dev` branch (`db/queries/anomalies.sql`):

| Anomaly | What the query showed |
| --- | --- |
| **Update** | Karachi Foods is in Karachi on 34 rows and in Hyderabad on 3. Someone edited some rows and not the others. |
| **Update** | Green Tea 100 bags is filed under "Beverages" on 13 rows and "Tea" on 1. A report by category splits its sales in two. |
| **Insert** | A new product, Pink Salt 800g, has 0 rows. Every row is an order line, so a product with no sales has nowhere to live. |
| **Delete** | Quetta Mart is on one row only (SO-0151). Deleting that order would delete everything we know about the customer. |
| **1NF break** | SO-0011, SO-0047 and SO-0089 hold three products in one cell, with quantities like "7, 10, 3". |

## Normalizing, one form at a time

### 1NF (`0002_first_normal_form.sql`)

- **Rule:** every cell holds one value, and there are no repeating groups.
- **What broke it:** `product_name`, `product_category`, `unit_price` and `quantity` sometimes held a list.
- **Fix:** `staging.sales_1nf` splits each list into one row per product, keeping the four lists in step by position with a multi-argument `unnest`. Every column gets its real type (`date`, `numeric(12,2)`, `integer`) with checks. The 296 rows become 302, and the key is `(org_id, order_no, product_name)`.

### 2NF (`0003_second_normal_form.sql`)

- **Rule:** with a composite key, every other column depends on the whole key, not on part of it.
- **What broke it:** `order_date` and the customer columns depend on `order_no` alone, and `product_category` depends on `product_name` alone. Only `quantity` and `unit_price` depend on the whole key.
- **Fix:** three tables: `orders_2nf` (one row per order), `products_2nf` (one row per product) and `order_lines_2nf` (the lines). Where Green Tea had two categories, I kept the one most rows use, because the other was a typing error.

### 3NF (`0004_third_normal_form.sql`)

- **Rule:** no column depends on another non-key column.
- **What broke it:** in `orders_2nf`, `customer_name` and `customer_city` depend on `customer_email`, which is not the key. That is exactly how Karachi Foods got two cities. A category is also a thing of its own: it can be renamed once and can exist before it has products.
- **Fix:** `customers` and `categories` become tables, and `orders` and `products` point to them. Where Karachi Foods' city disagreed, I took the city from their most recent order (Karachi).

### The final design

Five tables: `customers`, `categories`, `products`, `orders` and `order_items`. Each one:

- has `org_id`, the company from step 4, in its primary key and in every foreign key, so a row can never point at another company's row (book lesson 19.7);
- has `NOT NULL` on every column;
- has `CHECK` constraints: prices above zero, quantities above zero, name lengths, and an email shape;
- has `UNIQUE` keys per company: a customer's email, a product's name and an order number.

I added indexes for the joins the questions use. The demo data loads into the company `org_demo_stockroom`, and `npm run db:seed -- <company ID>` copies it into a real company with the same IDs, in one transaction.

```mermaid
erDiagram
    customers ||--o{ orders : places
    orders ||--|{ order_items : contains
    products ||--o{ order_items : "sold as"
    categories ||--o{ products : groups

    customers {
        text org_id PK
        bigint customer_id PK
        text name
        text email "unique per company"
        text city
    }
    categories {
        text org_id PK
        bigint category_id PK
        text name "unique per company"
    }
    products {
        text org_id PK
        bigint product_id PK
        bigint category_id FK
        text name "unique per company"
        numeric list_price "today's price"
    }
    orders {
        text org_id PK
        bigint order_id PK
        text order_no "unique per company"
        bigint customer_id FK
        date order_date
    }
    order_items {
        text org_id PK
        bigint order_id PK
        bigint product_id PK
        integer quantity
        numeric unit_price "price on the day of sale"
    }
```

## The copy I kept on purpose

`order_items.unit_price` repeats a price that `products.list_price` also holds, which looks like it breaks 3NF. It does not repeat the same fact, though. `list_price` is today's catalog price; `unit_price` is what this customer paid on this day. Cooking Oil went from 2,900 to 3,150 and Sugar from 750 to 820 in June. If the order lines read the catalog price, every old invoice would change by itself. The `price_changes` question shows both prices side by side.

## The tools

| Tool | What it does |
| --- | --- |
| `describe_schema` | Reads the live catalog (`information_schema` and `pg_constraint`) for the five tables: columns, primary, foreign and unique keys, checks, plus a one-line purpose per table. |
| `answer_business_question` | One of: `monthly_revenue`, `top_products`, `best_customers`, `revenue_by_category`, `revenue_by_city`, `average_order_value`, `repeat_customers`, `slow_movers`, `price_changes`, `largest_orders`. Optional `from` and `to` dates and a `limit` up to 50. |
| `compare_designs` | `customer_cities`, `product_categories` or `total_revenue`: the same question asked of the flat sheet and the 3NF tables, with the finding in plain words. A sum over the flat sheet comes out short, because it cannot read the three list cells. |

None of them takes a company or user. The company comes from the verified token, and the tests check that no tool's input schema has an org, company, tenant or user field.

## Tests

`npm test` runs 34 tests against a real Postgres, not a mock. `vitest.config.ts` starts a fresh local Postgres 18 cluster in a temporary folder, creates `stockroom_reader`, applies the same migrations, and points the Worker at it as that role. The cluster is deleted when the run ends. The tests check:

- every question returns rows;
- the months run from 2025-12 to 2026-11, and the date filter works;
- monthly revenue adds up to the total;
- Cooking Oil and Sugar are the only price changes;
- a backwards range and an unknown question are refused, and so is a limit over 50;
- Karachi Foods and Green Tea show up in `compare_designs`;
- no list is left in any cell after 1NF;
- the migrations are recorded in order;
- a cross-company foreign key is rejected;
- the Worker's role cannot `DELETE` or read `schema_migrations`;
- the auth and company tests from step 4, with sales data instead of notes.

I also checked once that the Workers runtime reaches Neon over TLS as `stockroom_reader`.

## Prompts to try in Claude and ChatGPT

1. "Explain how my Stockroom sales database is organised and why."
2. "Who were my three best customers this year?"
3. "Which product categories brought in the most revenue between June and November 2026?"
4. "Which products did we sell at more than one price, and why does the database keep the old price?"
5. "Why did the old spreadsheet show Karachi Foods in two different cities?"

## Tested in Claude and ChatGPT

- **Claude:** I added a custom connector with the `/mcp` URL, signed in with my Stockroom account and allowed access. I asked which three products brought in the most revenue. Claude called `answer_business_question` and listed Cooking Oil 5L (PKR 586,350), Banaspati Ghee 5kg (PKR 401,500) and Sella Rice 5kg (PKR 376,200) from the demo sales data (`claude.png`).
- **ChatGPT:** I asked for our top 3 products by revenue. ChatGPT called answer_business_question and showed Cooking Oil 5L first at PKR 586,350, then Banaspati Ghee 5kg and Sella Rice 5kg, the same figures as in Claude. Screenshot: `chatgpt.png`.

## Reflection

- **What I learned:** normal forms are not paperwork. Each anomaly in the sheet became a real wrong answer, and each form removed one kind of it. The one copy I kept, the sale price, is a decision, not a mistake.
- **What was hard:** splitting the list cells without losing which quantity goes with which product, and testing against real Postgres from inside the Workers runtime. A multi-argument `unnest` solved the first, and a throwaway local cluster per test run solved the second.
- **What I will learn next on my own:** Postgres row-level security, so the database itself enforces the company filter that my queries apply today.
