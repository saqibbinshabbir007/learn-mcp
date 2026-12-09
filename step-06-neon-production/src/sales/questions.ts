/**
 * The ten business questions answer_business_question can run.
 *
 * Every query is written here, reviewed, and never built from model text.
 * Every query takes the same four parameters, in this order:
 *   $1 org_id   the caller's company, from the verified token
 *   $2 from     first order date to include, or null
 *   $3 to       last order date to include, or null
 *   $4 limit    maximum rows to return
 * Each one filters every table by $1, so a company only ever sees its own rows.
 * Money is summed as numeric and rounded to two places before it leaves Postgres.
 */
import { z } from "zod";

export const QuestionName = z.enum([
  "monthly_revenue",
  "top_products",
  "best_customers",
  "revenue_by_category",
  "revenue_by_city",
  "average_order_value",
  "repeat_customers",
  "slow_movers",
  "price_changes",
  "largest_orders",
]);
export type QuestionName = z.infer<typeof QuestionName>;

interface Question {
  title: string;
  sql: string;
}

// Shared pieces. Each is a fixed string; only the $n parameters vary.
const IN_RANGE = `($2::date IS NULL OR o.order_date >= $2::date) AND ($3::date IS NULL OR o.order_date <= $3::date)`;
const LINE_TOTAL = `oi.quantity * oi.unit_price`;

export const QUESTIONS: Record<QuestionName, Question> = {
  monthly_revenue: {
    title: "Revenue by month",
    sql: `
      SELECT to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
             count(DISTINCT o.order_id)::int AS orders,
             round(sum(${LINE_TOTAL}), 2)::float8 AS revenue
      FROM orders o
      JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE o.org_id = $1 AND ${IN_RANGE}
      GROUP BY 1
      ORDER BY 1
      LIMIT $4`,
  },
  top_products: {
    title: "Top products by revenue",
    sql: `
      SELECT p.name AS product, c.name AS category,
             sum(oi.quantity)::int AS units,
             round(sum(${LINE_TOTAL}), 2)::float8 AS revenue
      FROM order_items oi
      JOIN orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
      JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
      JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE oi.org_id = $1 AND ${IN_RANGE}
      GROUP BY p.name, c.name
      ORDER BY revenue DESC, product
      LIMIT $4`,
  },
  best_customers: {
    title: "Best customers by revenue",
    sql: `
      SELECT cu.name AS customer, cu.city,
             count(DISTINCT o.order_id)::int AS orders,
             round(sum(${LINE_TOTAL}), 2)::float8 AS revenue
      FROM orders o
      JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
      JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE o.org_id = $1 AND ${IN_RANGE}
      GROUP BY cu.name, cu.city
      ORDER BY revenue DESC, customer
      LIMIT $4`,
  },
  revenue_by_category: {
    title: "Revenue by product category",
    sql: `
      SELECT c.name AS category,
             sum(oi.quantity)::int AS units,
             round(sum(${LINE_TOTAL}), 2)::float8 AS revenue
      FROM order_items oi
      JOIN orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
      JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
      JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE oi.org_id = $1 AND ${IN_RANGE}
      GROUP BY c.name
      ORDER BY revenue DESC, category
      LIMIT $4`,
  },
  revenue_by_city: {
    title: "Revenue by customer city",
    sql: `
      SELECT cu.city,
             count(DISTINCT cu.customer_id)::int AS customers,
             round(sum(${LINE_TOTAL}), 2)::float8 AS revenue
      FROM orders o
      JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
      JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE o.org_id = $1 AND ${IN_RANGE}
      GROUP BY cu.city
      ORDER BY revenue DESC, city
      LIMIT $4`,
  },
  average_order_value: {
    title: "Average order value by month",
    sql: `
      SELECT to_char(date_trunc('month', t.order_date), 'YYYY-MM') AS month,
             count(*)::int AS orders,
             round(avg(t.total), 2)::float8 AS average_order_value
      FROM (
        SELECT o.order_id, o.order_date, sum(${LINE_TOTAL}) AS total
        FROM orders o
        JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
        WHERE o.org_id = $1 AND ${IN_RANGE}
        GROUP BY o.order_id, o.order_date
      ) t
      GROUP BY 1
      ORDER BY 1
      LIMIT $4`,
  },
  repeat_customers: {
    title: "Customers who ordered more than once",
    sql: `
      SELECT cu.name AS customer, cu.city,
             count(*)::int AS orders,
             to_char(min(o.order_date), 'YYYY-MM-DD') AS first_order,
             to_char(max(o.order_date), 'YYYY-MM-DD') AS last_order
      FROM orders o
      JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
      WHERE o.org_id = $1 AND ${IN_RANGE}
      GROUP BY cu.name, cu.city
      HAVING count(*) > 1
      ORDER BY orders DESC, customer
      LIMIT $4`,
  },
  slow_movers: {
    title: "Products that sold the fewest units",
    // A LEFT JOIN keeps products with no sales in the range; they show 0 units.
    sql: `
      SELECT p.name AS product, c.name AS category,
             coalesce(sum(oi.quantity) FILTER (WHERE o.order_id IS NOT NULL), 0)::int AS units
      FROM products p
      JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
      LEFT JOIN order_items oi ON oi.org_id = p.org_id AND oi.product_id = p.product_id
      LEFT JOIN orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id AND ${IN_RANGE}
      WHERE p.org_id = $1
      GROUP BY p.name, c.name
      ORDER BY units, product
      LIMIT $4`,
  },
  price_changes: {
    title: "Products sold at more than one price",
    // This is why order_items keeps its own unit_price: the catalog shows today's
    // price, while each sale keeps the price the customer actually paid.
    sql: `
      SELECT p.name AS product,
             p.list_price::float8 AS current_list_price,
             min(oi.unit_price)::float8 AS lowest_price_sold,
             max(oi.unit_price)::float8 AS highest_price_sold,
             count(*) FILTER (WHERE oi.unit_price <> p.list_price)::int AS lines_at_old_price
      FROM order_items oi
      JOIN orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
      JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
      WHERE oi.org_id = $1 AND ${IN_RANGE}
      GROUP BY p.name, p.list_price
      HAVING min(oi.unit_price) <> max(oi.unit_price)
      ORDER BY product
      LIMIT $4`,
  },
  largest_orders: {
    title: "Largest orders by value",
    sql: `
      SELECT o.order_no, to_char(o.order_date, 'YYYY-MM-DD') AS order_date, cu.name AS customer,
             count(*)::int AS lines,
             round(sum(${LINE_TOTAL}), 2)::float8 AS total
      FROM orders o
      JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
      JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE o.org_id = $1 AND ${IN_RANGE}
      GROUP BY o.order_no, o.order_date, cu.name
      ORDER BY total DESC, order_no
      LIMIT $4`,
  },
};
