-- Update anomaly: one customer, two cities in the flat sheet
SELECT customer_name, customer_city, count(*) AS rows
FROM staging.flat_sales
WHERE customer_email = 'orders@karachifoods.pk'
GROUP BY customer_name, customer_city
ORDER BY rows DESC;

-- Update anomaly: one product, two categories
SELECT product_name, product_category, count(*) AS rows
FROM staging.flat_sales
WHERE product_name = 'Green Tea 100 bags'
GROUP BY product_name, product_category;

-- 1NF break: several products in one cell
SELECT order_no, product_name, quantity
FROM staging.flat_sales
WHERE product_name LIKE '%,%';

-- Insert anomaly: a new product with no sales has no row to live in, because every row is an order line
SELECT count(*) AS rows_for_pink_salt
FROM staging.flat_sales
WHERE product_name = 'Pink Salt 800g';

-- Delete anomaly: Quetta Mart exists on one row only, so deleting that order deletes the customer
SELECT order_no, customer_name, customer_email
FROM staging.flat_sales
WHERE customer_name = 'Quetta Mart';

-- Row counts at each stage
SELECT (SELECT count(*) FROM staging.flat_sales) AS flat_rows,
       (SELECT count(*) FROM staging.sales_1nf) AS rows_1nf,
       (SELECT count(*) FROM orders) AS orders,
       (SELECT count(*) FROM order_items) AS order_items,
       (SELECT count(*) FROM customers) AS customers,
       (SELECT count(*) FROM products) AS products,
       (SELECT count(*) FROM categories) AS categories;

-- After 3NF: Karachi Foods has one city
SELECT name, city FROM customers WHERE name = 'Karachi Foods';

-- The copy on purpose: catalog price against the prices actually charged
SELECT p.name, p.list_price, min(oi.unit_price) AS lowest_sold, max(oi.unit_price) AS highest_sold
FROM products p
JOIN order_items oi ON oi.org_id = p.org_id AND oi.product_id = p.product_id
WHERE p.name IN ('Cooking Oil 5L', 'Sugar 5kg')
GROUP BY p.name, p.list_price;
