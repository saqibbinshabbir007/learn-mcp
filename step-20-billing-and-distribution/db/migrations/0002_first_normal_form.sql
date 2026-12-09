-- 0002: first normal form (1NF).
--
-- Rule: every cell holds one value, and there are no repeating groups.
-- What breaks it in staging.flat_sales: product_name, product_category,
-- unit_price and quantity sometimes hold a list ("Basmati Rice 5kg, Sugar 5kg").
-- Fix: split each list into one row per product, keeping the values in step by
-- position, and give every column its real type. The key becomes
-- (org_id, order_no, product_name): one row per product on an order.

CREATE TABLE staging.sales_1nf (
  org_id           text NOT NULL,
  order_no         text NOT NULL,
  order_date       date NOT NULL,
  customer_name    text NOT NULL,
  customer_email   text NOT NULL,
  customer_city    text NOT NULL,
  product_name     text NOT NULL,
  product_category text NOT NULL,
  unit_price       numeric(12, 2) NOT NULL CHECK (unit_price >= 0),
  quantity         integer NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (org_id, order_no, product_name)
);

INSERT INTO staging.sales_1nf
SELECT f.org_id, f.order_no, f.order_date::date, f.customer_name, f.customer_email, f.customer_city,
       trim(item.product_name), trim(item.product_category),
       trim(item.unit_price)::numeric, trim(item.quantity)::integer
FROM staging.flat_sales f
CROSS JOIN LATERAL unnest(
  string_to_array(f.product_name, ','),
  string_to_array(f.product_category, ','),
  string_to_array(f.unit_price, ','),
  string_to_array(f.quantity, ',')
) AS item(product_name, product_category, unit_price, quantity);
