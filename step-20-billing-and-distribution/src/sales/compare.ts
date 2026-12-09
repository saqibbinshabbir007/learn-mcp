/**
 * compare_designs: the same question asked of the flat spreadsheet
 * (staging.flat_sales) and of the normalized tables, side by side.
 *
 * Like the business questions, every query is fixed and takes the caller's
 * company as $1.
 */
import { z } from "zod";

export const Comparison = z.enum(["customer_cities", "product_categories", "total_revenue"]);
export type Comparison = z.infer<typeof Comparison>;

interface ComparisonQueries {
  title: string;
  flatSql: string;
  normalizedSql: string;
  /** Explains what the difference shows, given both result sets. */
  explain(flat: Record<string, unknown>[], normalized: Record<string, unknown>[]): string;
}

export const COMPARISONS: Record<Comparison, ComparisonQueries> = {
  customer_cities: {
    title: "Which city is each customer in?",
    flatSql: `
      SELECT customer_name AS customer, string_agg(DISTINCT customer_city, ', ') AS cities,
             count(DISTINCT customer_city)::int AS city_count
      FROM staging.flat_sales
      WHERE org_id = $1
      GROUP BY customer_name
      HAVING count(DISTINCT customer_city) > 1
      ORDER BY customer`,
    normalizedSql: `
      SELECT name AS customer, city
      FROM customers
      WHERE org_id = $1
      ORDER BY customer`,
    explain(flat) {
      if (flat.length === 0) return "Every customer has one city in both designs.";
      const names = flat.map((row) => `${row.customer} (${row.cities})`).join("; ");
      return (
        `Update anomaly: in the flat sheet the city is repeated on every row, so editing some rows and not others ` +
        `left ${names}. In the normalized design the city is stored once, on the customer row, so it cannot disagree with itself.`
      );
    },
  },
  product_categories: {
    title: "Which category is each product in?",
    flatSql: `
      SELECT product_name AS product, string_agg(DISTINCT product_category, ', ') AS categories,
             count(DISTINCT product_category)::int AS category_count
      FROM staging.flat_sales
      WHERE org_id = $1 AND product_name NOT LIKE '%,%'
      GROUP BY product_name
      HAVING count(DISTINCT product_category) > 1
      ORDER BY product`,
    normalizedSql: `
      SELECT p.name AS product, c.name AS category
      FROM products p
      JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE p.org_id = $1
      ORDER BY product`,
    explain(flat) {
      if (flat.length === 0) return "Every product has one category in both designs.";
      const names = flat.map((row) => `${row.product} (${row.categories})`).join("; ");
      return (
        `Update anomaly: the flat sheet types the category on every order line, so ${names}. ` +
        `A report grouped by category would split that product's sales in two. In the normalized design a product points to one category row.`
      );
    },
  },
  total_revenue: {
    title: "What was total revenue?",
    // A naive sum over the sheet cannot read cells that hold a list ("2, 3"),
    // so it has to skip those rows and silently undercounts.
    flatSql: `
      SELECT round(coalesce(sum(unit_price::numeric * quantity::int) FILTER (WHERE product_name NOT LIKE '%,%'), 0), 2)::float8 AS revenue,
             count(*) FILTER (WHERE product_name LIKE '%,%')::int AS rows_skipped
      FROM staging.flat_sales
      WHERE org_id = $1`,
    normalizedSql: `
      SELECT round(coalesce(sum(quantity * unit_price), 0), 2)::float8 AS revenue,
             count(*)::int AS order_lines
      FROM order_items
      WHERE org_id = $1`,
    explain(flat, normalized) {
      const flatRevenue = Number(flat[0]?.revenue ?? 0);
      const skipped = Number(flat[0]?.rows_skipped ?? 0);
      const normalizedRevenue = Number(normalized[0]?.revenue ?? 0);
      const gap = Math.round((normalizedRevenue - flatRevenue) * 100) / 100;
      if (skipped === 0 && gap === 0) return "Both designs give the same total.";
      return (
        `1NF problem: ${skipped} row(s) in the flat sheet hold several products in one cell, so a simple SUM cannot read them ` +
        `and the flat total is short by ${gap}. In the normalized design every product on an order is its own order_items row, so the total is complete.`
      );
    },
  },
};
