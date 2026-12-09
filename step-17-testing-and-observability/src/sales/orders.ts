/**
 * Fixed SQL for the order tools: list_orders, get_sales_summary's totals and
 * create_order. Like every query in this server, each one filters by
 * org_id = $1 even though row-level security filters again underneath.
 */

// Keyset pagination: the next page starts after the last (order_date, order_id)
// of this page, so pages never skip or repeat a row when new orders arrive.
//   $1 org  $2 from  $3 to  $4 customer pattern  $5 product pattern
//   $6 cursor date  $7 cursor order_id  $8 page size + 1
export const LIST_ORDERS_SQL = `
  SELECT o.order_id::text AS order_id, o.order_no,
         to_char(o.order_date, 'YYYY-MM-DD') AS order_date,
         cu.name AS customer, cu.city,
         count(oi.product_id)::int AS lines,
         sum(oi.quantity)::int AS units,
         round(sum(oi.quantity * oi.unit_price), 2)::float8 AS total
  FROM orders o
  JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
  JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
  WHERE o.org_id = $1
    AND ($2::date IS NULL OR o.order_date >= $2::date)
    AND ($3::date IS NULL OR o.order_date <= $3::date)
    AND ($4::text IS NULL OR cu.name ILIKE $4::text ESCAPE '\\')
    AND ($5::text IS NULL OR EXISTS (
          SELECT 1
          FROM order_items x
          JOIN products p ON p.org_id = x.org_id AND p.product_id = x.product_id
          WHERE x.org_id = $1 AND x.order_id = o.order_id AND p.name ILIKE $5::text ESCAPE '\\'))
    AND ($6::date IS NULL OR (o.order_date, o.order_id) < ($6::date, $7::bigint))
  GROUP BY o.order_id, o.order_no, o.order_date, cu.name, cu.city
  ORDER BY o.order_date DESC, o.order_id DESC
  LIMIT $8`;

//   $1 org  $2 from  $3 to
export const SALES_TOTALS_SQL = `
  SELECT count(DISTINCT o.order_id)::int AS orders,
         coalesce(sum(oi.quantity), 0)::int AS units,
         round(coalesce(sum(oi.quantity * oi.unit_price), 0), 2)::float8 AS revenue
  FROM orders o
  JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
  WHERE o.org_id = $1
    AND ($2::date IS NULL OR o.order_date >= $2::date)
    AND ($3::date IS NULL OR o.order_date <= $3::date)`;

// create_order, step by step. $1 is always the company.
export const FIND_CUSTOMER_SQL = `
  SELECT customer_id::text AS customer_id, name, city
  FROM customers
  WHERE org_id = $1 AND lower(email) = lower($2)`;

export const SOME_CUSTOMERS_SQL = `
  SELECT name, email FROM customers WHERE org_id = $1 ORDER BY name LIMIT 20`;

export const FIND_PRODUCTS_SQL = `
  SELECT product_id::text AS product_id, name, list_price::float8 AS list_price
  FROM products
  WHERE org_id = $1 AND lower(name) = ANY($2::text[])`;

// The order form's pick lists. 100 each keeps the widget's payload small.
export const FORM_CUSTOMERS_SQL = `
  SELECT name, email, city FROM customers WHERE org_id = $1 ORDER BY name LIMIT 100`;

export const FORM_PRODUCTS_SQL = `
  SELECT name, list_price::float8 AS list_price FROM products WHERE org_id = $1 ORDER BY name LIMIT 100`;

export const SOME_PRODUCTS_SQL = `
  SELECT name FROM products WHERE org_id = $1 ORDER BY name LIMIT 30`;

// Two orders created at once for the same company would pick the same number;
// this lock (held until the transaction ends) makes them take turns.
export const LOCK_ORDER_NUMBERS_SQL = `
  SELECT pg_advisory_xact_lock(hashtext('stockroom_order_no:' || $1::text))`;

export const NEXT_ORDER_NO_SQL = `
  SELECT 'SO-' || lpad((coalesce(max(substring(order_no FROM 4)::int), 0) + 1)::text, 4, '0') AS order_no
  FROM orders
  WHERE org_id = $1 AND order_no ~ '^SO-[0-9]+$'`;

export const INSERT_ORDER_SQL = `
  INSERT INTO orders (org_id, order_no, customer_id, order_date, client_ref)
  VALUES ($1, $2, $3::bigint, $4::date, $5)
  RETURNING order_id::text AS order_id`;

// An order already made from this draft (step 11), with its lines, to answer a retried submit.
export const ORDER_BY_CLIENT_REF_SQL = `
  SELECT o.order_id::text AS order_id, o.order_no, to_char(o.order_date, 'YYYY-MM-DD') AS order_date, cu.name AS customer
  FROM orders o JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
  WHERE o.org_id = $1 AND o.client_ref = $2`;

// unit_price is copied from the product's current list price: the copy kept on
// purpose in step 5, so this sale keeps its price when the catalog changes.
//   $1 org  $2 order_id  $3 product_ids  $4 quantities
export const INSERT_ORDER_ITEMS_SQL = `
  INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
  SELECT $1, $2::bigint, p.product_id, item.quantity, p.list_price
  FROM unnest($3::bigint[], $4::int[]) AS item(product_id, quantity)
  JOIN products p ON p.org_id = $1 AND p.product_id = item.product_id
  RETURNING product_id::text AS product_id, quantity, unit_price::float8 AS unit_price`;

/** Turns free text into a safe ILIKE "contains" pattern: %, _ and \ match themselves. */
export function containsPattern(text: string): string {
  return `%${text.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
}

// get_order: one order by its number, then its lines. $1 org  $2 order_no / order_id
export const GET_ORDER_SQL = `
  SELECT o.order_id::text AS order_id, o.order_no,
         to_char(o.order_date, 'YYYY-MM-DD') AS order_date,
         cu.name AS customer, cu.city
  FROM orders o
  JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
  WHERE o.org_id = $1 AND o.order_no = $2`;

export const GET_ORDER_LINES_SQL = `
  SELECT p.name AS product, oi.quantity, oi.unit_price::float8 AS unit_price,
         round(oi.quantity * oi.unit_price, 2)::float8 AS line_total
  FROM order_items oi
  JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
  WHERE oi.org_id = $1 AND oi.order_id = $2::bigint
  ORDER BY p.name`;
