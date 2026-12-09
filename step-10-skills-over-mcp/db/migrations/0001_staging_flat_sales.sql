-- 0001: the spreadsheet as it arrives.
--
-- Stockroom's demo customer, a wholesale grocery distributor, keeps a year of
-- sales in one sheet: one row per order line, with the customer's details and
-- the product's details repeated on every row. Every column is text because
-- that is what a spreadsheet import gives you. This table is the "before"
-- picture for normalization, and compare_designs reads it to show the problems.
--
-- Planted on purpose, because real sheets have them:
--   * Karachi Foods moved some rows to "Hyderabad" (someone edited only some rows).
--   * Green Tea is filed under "Tea" on one order and "Beverages" everywhere else.
--   * Three orders put several products in one cell ("A, B"), which breaks 1NF.
--   * Quetta Mart has a single order, so deleting it would delete the customer.

CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE staging.flat_sales (
  org_id           text NOT NULL,  -- the company that owns this sheet (step 4's tenant)
  row_no           integer NOT NULL,
  order_no         text NOT NULL,
  order_date       text NOT NULL,
  customer_name    text NOT NULL,
  customer_email   text NOT NULL,
  customer_city    text NOT NULL,
  product_name     text NOT NULL,  -- sometimes "Product A, Product B"
  product_category text NOT NULL,
  unit_price       text NOT NULL,  -- sometimes "1850, 2900", matching product_name
  quantity         text NOT NULL,  -- sometimes "2, 3", matching product_name
  PRIMARY KEY (org_id, row_no)
);

WITH customers(idx, name, email, city) AS (
  VALUES
    (1, 'Karachi Foods',         'orders@karachifoods.pk',     'Karachi'),
    (2, 'Lahore Traders',        'buying@lahoretraders.pk',    'Lahore'),
    (3, 'Al Noor Traders',       'accounts@alnoortraders.pk',  'Faisalabad'),
    (4, 'Rawal Mart',            'purchase@rawalmart.pk',      'Rawalpindi'),
    (5, 'Multan Wholesale',      'info@multanwholesale.pk',    'Multan'),
    (6, 'Peshawar Grocers',      'orders@peshawargrocers.pk',  'Peshawar'),
    (7, 'Sialkot Cash & Carry',  'stock@sialkotcc.pk',         'Sialkot'),
    (8, 'Hyderabad Super Store', 'supply@hydsuperstore.pk',    'Hyderabad')
),
products(idx, name, category, price_before, price_after) AS (
  -- price_after applies from 1 June 2026, when two suppliers raised prices.
  VALUES
    (1,  'Basmati Rice 5kg',        'Rice & Grains', 1850, 1850),
    (2,  'Sella Rice 5kg',          'Rice & Grains', 1650, 1650),
    (3,  'Chakki Atta 10kg',        'Flour',         1450, 1450),
    (4,  'Maida 5kg',               'Flour',          900,  900),
    (5,  'Cooking Oil 5L',          'Oils & Ghee',   2900, 3150),
    (6,  'Banaspati Ghee 5kg',      'Oils & Ghee',   2750, 2750),
    (7,  'Sugar 5kg',               'Pantry',         750,  820),
    (8,  'Iodized Salt 800g',       'Pantry',          75,   75),
    (9,  'Black Tea 950g',          'Beverages',     1250, 1250),
    (10, 'Green Tea 100 bags',      'Beverages',      520,  520),
    (11, 'Red Chilli Powder 400g',  'Spices',         380,  380),
    (12, 'Turmeric Powder 400g',    'Spices',         310,  310)
),
orders AS (
  -- 150 orders spread across December 2025 to November 2026, one to three lines each.
  SELECT g AS n,
         DATE '2025-12-01' + (g * 364 / 150) AS order_date,
         1 + ((g * 7) % 8) AS customer_idx,
         1 + (g % 3) AS line_count
  FROM generate_series(1, 150) AS g
),
lines AS (
  SELECT o.n, o.order_date, o.customer_idx, l AS line_no,
         1 + ((o.n * 5 + l * 3) % 12) AS product_idx,
         1 + (((o.n + l) * 3) % 10) AS quantity
  FROM orders o
  CROSS JOIN LATERAL generate_series(1, o.line_count) AS l
)
INSERT INTO staging.flat_sales
  (org_id, row_no, order_no, order_date, customer_name, customer_email, customer_city,
   product_name, product_category, unit_price, quantity)
SELECT 'org_demo_stockroom',
       row_number() OVER (ORDER BY li.n, li.line_no),
       'SO-' || lpad(li.n::text, 4, '0'),
       to_char(li.order_date, 'YYYY-MM-DD'),
       c.name,
       c.email,
       -- Update anomaly: two Karachi Foods orders were edited to a new city, the rest were not.
       CASE WHEN c.idx = 1 AND li.n IN (64, 96) THEN 'Hyderabad' ELSE c.city END,
       p.name,
       -- Update anomaly: one order files Green Tea under a different category.
       CASE WHEN p.idx = 10 AND li.n = 40 THEN 'Tea' ELSE p.category END,
       (CASE WHEN li.order_date >= DATE '2026-06-01' THEN p.price_after ELSE p.price_before END)::text,
       li.quantity::text
FROM lines li
JOIN customers c ON c.idx = li.customer_idx
JOIN products p ON p.idx = li.product_idx;

-- Make sure the planted Green Tea row exists: order 40 gets a Green Tea line if
-- its generated lines did not include one.
INSERT INTO staging.flat_sales
SELECT org_id, (SELECT max(row_no) + 1 FROM staging.flat_sales), order_no, order_date,
       customer_name, customer_email, customer_city,
       'Green Tea 100 bags', 'Tea', '520', '4'
FROM staging.flat_sales
WHERE order_no = 'SO-0040'
  AND NOT EXISTS (SELECT 1 FROM staging.flat_sales WHERE order_no = 'SO-0040' AND product_name = 'Green Tea 100 bags')
LIMIT 1;

-- 1NF violation: three orders were typed as one row with several products in one cell.
WITH merged AS (
  SELECT org_id, min(row_no) AS row_no, order_no, order_date, customer_name, customer_email, customer_city,
         string_agg(product_name, ', ' ORDER BY row_no) AS product_name,
         string_agg(product_category, ', ' ORDER BY row_no) AS product_category,
         string_agg(unit_price, ', ' ORDER BY row_no) AS unit_price,
         string_agg(quantity, ', ' ORDER BY row_no) AS quantity
  FROM staging.flat_sales
  WHERE order_no IN ('SO-0011', 'SO-0047', 'SO-0089')
  GROUP BY org_id, order_no, order_date, customer_name, customer_email, customer_city
),
removed AS (
  DELETE FROM staging.flat_sales WHERE order_no IN ('SO-0011', 'SO-0047', 'SO-0089') RETURNING 1
)
INSERT INTO staging.flat_sales
SELECT m.org_id, m.row_no, m.order_no, m.order_date, m.customer_name, m.customer_email, m.customer_city,
       m.product_name, m.product_category, m.unit_price, m.quantity
FROM merged m
WHERE (SELECT count(*) FROM removed) > 0;

-- Delete anomaly: Quetta Mart appears on one row only.
INSERT INTO staging.flat_sales
SELECT 'org_demo_stockroom', (SELECT max(row_no) + 1 FROM staging.flat_sales), 'SO-0151', '2026-11-28',
       'Quetta Mart', 'owner@quettamart.pk', 'Quetta',
       'Black Tea 950g', 'Beverages', '1250', '6';
