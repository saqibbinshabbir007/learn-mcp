// Yearly sales reports (step 13): the SQL, the page reader and the totals.
// The Workflow and the tools both use these.
import { z } from "zod";
import type { Queryable } from "../sales/db";

/** Orders read per Workflow step. Each page is one step, so a retry re-reads one page, not the year. */
export const ORDERS_PER_PAGE = 200;
/** A year larger than this many pages is reported as partial rather than run for ever. */
export const MAX_PAGES = 50;
export const APPROVAL_EVENT = "report-approval";
export const APPROVAL_TIMEOUT = "7 days";

export const ReportParams = z.object({
  envelope: z.object({ orgId: z.string().min(1).max(64), userId: z.string().min(1).max(64), requestId: z.string().min(1).max(64) }),
  year: z.number().int().min(2000).max(2100),
});
export type ReportParams = z.infer<typeof ReportParams>;

export const Approval = z.object({ approver_id: z.string().min(1).max(64), request_id: z.string().min(1).max(64) });
export type Approval = z.infer<typeof Approval>;

export const REPORT_SQL = {
  INSERT_RUN_SQL: `
    INSERT INTO sales_reports (org_id, run_id, requested_by, year) VALUES ($1, $2::uuid, $3, $4)`,
  GET_RUN_SQL: `
    SELECT run_id::text AS run_id, requested_by, year, status, stage, summary, approved_by, refused_reason,
           to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at,
           to_char(published_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS published_at
    FROM sales_reports WHERE org_id = $1 AND run_id = $2::uuid`,
  LATEST_RUN_SQL: `
    SELECT run_id::text AS run_id FROM sales_reports WHERE org_id = $1 ORDER BY created_at DESC LIMIT 1`,
  SET_STAGE_SQL: `
    UPDATE sales_reports SET stage = $3 WHERE org_id = $1 AND run_id = $2::uuid AND status = 'running'`,
  // Only from running: a retried step, or a run already ended, changes nothing.
  SAVE_SUMMARY_SQL: `
    UPDATE sales_reports SET summary = $3::jsonb, status = 'awaiting_approval', stage = 'waiting for approval'
    WHERE org_id = $1 AND run_id = $2::uuid AND status = 'running'`,
  PUBLISH_SQL: `
    UPDATE sales_reports SET status = 'published', stage = 'published', approved_by = $3, published_at = now()
    WHERE org_id = $1 AND run_id = $2::uuid AND status = 'awaiting_approval'`,
  END_RUN_SQL: `
    UPDATE sales_reports SET status = $3, stage = $3, refused_reason = $4
    WHERE org_id = $1 AND run_id = $2::uuid AND status IN ('running', 'awaiting_approval')`,
  // One page of orders after a cursor, with their lines. LEFT JOIN keeps an order with no lines, so the cursor still moves past it.
  ORDERS_PAGE_SQL: `
    WITH page AS (
      SELECT o.order_id, o.order_date, o.customer_id FROM orders o
      WHERE o.org_id = $1 AND o.order_date >= $2::date AND o.order_date < $3::date AND o.order_id > $4::bigint
      ORDER BY o.order_id LIMIT $5
    )
    SELECT page.order_id::text AS order_id, to_char(page.order_date, 'YYYY-MM') AS month, cu.name AS customer,
           p.name AS product, oi.quantity::int AS quantity, (oi.quantity * oi.unit_price)::float8 AS amount
    FROM page
    JOIN customers cu ON cu.org_id = $1 AND cu.customer_id = page.customer_id
    LEFT JOIN order_items oi ON oi.org_id = $1 AND oi.order_id = page.order_id
    LEFT JOIN products p ON p.org_id = $1 AND p.product_id = oi.product_id
    ORDER BY page.order_id`,
} as const;

type Totals = { orders: number; revenue: number };
/** What one page adds up to. Small, because it is saved as the step's result. */
export type Partial = {
  orders: number;
  revenue: number;
  months: Record<string, Totals>;
  products: Record<string, { quantity: number; revenue: number }>;
  customers: Record<string, Totals>;
};

const cents = (n: number) => Math.round(n * 100) / 100;

export async function readOrdersPage(
  db: Queryable,
  orgId: string,
  year: number,
  after: string,
  pageSize: number = ORDERS_PER_PAGE,
): Promise<{ partial: Partial; next: string | null }> {
  const rows = (
    await db.query<{ order_id: string; month: string; customer: string; product: string | null; quantity: number | null; amount: number | null }>(
      REPORT_SQL.ORDERS_PAGE_SQL,
      [orgId, `${year}-01-01`, `${year + 1}-01-01`, after, pageSize],
    )
  ).rows;
  const partial: Partial = { orders: 0, revenue: 0, months: {}, products: {}, customers: {} };
  const seen = new Set<string>();
  let last = after;
  for (const row of rows) {
    const amount = row.amount ?? 0;
    const firstLine = !seen.has(row.order_id);
    if (firstLine) {
      seen.add(row.order_id);
      partial.orders += 1;
      last = row.order_id;
    }
    partial.revenue += amount;
    const month = (partial.months[row.month] ??= { orders: 0, revenue: 0 });
    const customer = (partial.customers[row.customer] ??= { orders: 0, revenue: 0 });
    if (firstLine) {
      month.orders += 1;
      customer.orders += 1;
    }
    month.revenue += amount;
    customer.revenue += amount;
    if (row.product) {
      const product = (partial.products[row.product] ??= { quantity: 0, revenue: 0 });
      product.quantity += row.quantity ?? 0;
      product.revenue += amount;
    }
  }
  return { partial, next: seen.size === pageSize ? last : null };
}

export const ReportSummary = z.object({
  year: z.number(),
  orders: z.number(),
  revenue: z.number(),
  partial: z.boolean(),
  months: z.array(z.object({ month: z.string(), orders: z.number(), revenue: z.number() })),
  top_products: z.array(z.object({ product: z.string(), quantity: z.number(), revenue: z.number() })),
  top_customers: z.array(z.object({ customer: z.string(), orders: z.number(), revenue: z.number() })),
  products_sold: z.number(),
  customers_buying: z.number(),
});
export type ReportSummary = z.infer<typeof ReportSummary>;

/** Adds the pages up into the report: every month of the year, and the top ten products and customers. */
export function mergePages(year: number, pages: Partial[], partial: boolean): ReportSummary {
  const months: Record<string, Totals> = {};
  const products: Record<string, { quantity: number; revenue: number }> = {};
  const customers: Record<string, Totals> = {};
  let orders = 0;
  let revenue = 0;
  for (const page of pages) {
    orders += page.orders;
    revenue += page.revenue;
    for (const [k, v] of Object.entries(page.months)) {
      const m = (months[k] ??= { orders: 0, revenue: 0 });
      m.orders += v.orders;
      m.revenue += v.revenue;
    }
    for (const [k, v] of Object.entries(page.products)) {
      const p = (products[k] ??= { quantity: 0, revenue: 0 });
      p.quantity += v.quantity;
      p.revenue += v.revenue;
    }
    for (const [k, v] of Object.entries(page.customers)) {
      const c = (customers[k] ??= { orders: 0, revenue: 0 });
      c.orders += v.orders;
      c.revenue += v.revenue;
    }
  }
  const allMonths = Array.from({ length: 12 }, (_, i) => `${year}-${String(i + 1).padStart(2, "0")}`);
  return {
    year,
    orders,
    revenue: cents(revenue),
    partial,
    months: allMonths.map((month) => ({ month, orders: months[month]?.orders ?? 0, revenue: cents(months[month]?.revenue ?? 0) })),
    top_products: Object.entries(products)
      .sort((a, b) => b[1].revenue - a[1].revenue || a[0].localeCompare(b[0]))
      .slice(0, 10)
      .map(([product, v]) => ({ product, quantity: v.quantity, revenue: cents(v.revenue) })),
    top_customers: Object.entries(customers)
      .sort((a, b) => b[1].revenue - a[1].revenue || a[0].localeCompare(b[0]))
      .slice(0, 10)
      .map(([customer, v]) => ({ customer, orders: v.orders, revenue: cents(v.revenue) })),
    products_sold: Object.keys(products).length,
    customers_buying: Object.keys(customers).length,
  };
}
