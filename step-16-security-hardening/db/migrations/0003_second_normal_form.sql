-- 0003: second normal form (2NF).
--
-- Rule: in a table with a composite key, every other column depends on the
-- whole key, not on part of it.
-- The 1NF key is (org_id, order_no, product_name). What breaks it:
--   * order_date, customer_name, customer_email and customer_city depend on
--     order_no alone (they are facts about the order, not about one line).
--   * product_category depends on product_name alone.
--   * Only quantity and unit_price depend on the whole key: how many of this
--     product, at what price, on this order.
-- Fix: split into orders, products and order lines.

CREATE TABLE staging.orders_2nf (
  org_id         text NOT NULL,
  order_no       text NOT NULL,
  order_date     date NOT NULL,
  customer_name  text NOT NULL,
  customer_email text NOT NULL,
  customer_city  text NOT NULL,
  PRIMARY KEY (org_id, order_no)
);

CREATE TABLE staging.products_2nf (
  org_id           text NOT NULL,
  product_name     text NOT NULL,
  product_category text NOT NULL,
  PRIMARY KEY (org_id, product_name)
);

CREATE TABLE staging.order_lines_2nf (
  org_id       text NOT NULL,
  order_no     text NOT NULL,
  product_name text NOT NULL,
  quantity     integer NOT NULL CHECK (quantity > 0),
  unit_price   numeric(12, 2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_no, product_name),
  FOREIGN KEY (org_id, order_no) REFERENCES staging.orders_2nf (org_id, order_no),
  FOREIGN KEY (org_id, product_name) REFERENCES staging.products_2nf (org_id, product_name)
);

-- Every line of one order carries the same order facts, so one row per order is exact.
INSERT INTO staging.orders_2nf
SELECT DISTINCT org_id, order_no, order_date, customer_name, customer_email, customer_city
FROM staging.sales_1nf;

-- A product's category disagreed between rows (Green Tea: "Beverages" and "Tea").
-- Keep the category most rows use; the stray value was a typing error.
INSERT INTO staging.products_2nf
SELECT org_id, product_name, product_category
FROM (
  SELECT org_id, product_name, product_category,
         row_number() OVER (PARTITION BY org_id, product_name ORDER BY count(*) DESC, product_category) AS pick
  FROM staging.sales_1nf
  GROUP BY org_id, product_name, product_category
) ranked
WHERE pick = 1;

INSERT INTO staging.order_lines_2nf
SELECT org_id, order_no, product_name, quantity, unit_price
FROM staging.sales_1nf;
