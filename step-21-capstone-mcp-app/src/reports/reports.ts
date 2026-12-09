// Yearly sales reports (step 13): the SQL, the page reader and the totals.
// The Workflow and the tools both use these.
import { z } from "zod";
import { PlanCode } from "../billing/plans";
import type { Queryable } from "../sales/db";

/** Orders read per Workflow step. Each page is one step, so a retry re-reads one page, not the year. */
export const ORDERS_PER_PAGE = 200;
/** A year larger than this many pages is reported as partial rather than run for ever. */
export const MAX_PAGES = 50;
export const APPROVAL_EVENT = "report-approval";
export const APPROVAL_TIMEOUT = "7 days";
/** Step 14: a range longer than this asks the user to confirm the size first (input_required). */
export const CONFIRM_ABOVE_DAYS = 366;
export const CONFIRMATION_EVENT = "size-confirmation";
export const CONFIRMATION_TIMEOUT = "1 day";
/** The longest range a report may cover. */
export const MAX_RANGE_DAYS = 3660;

const IsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((v) => !Number.isNaN(Date.parse(v)), "Not a real date");

export const ReportParams = z.object({
  envelope: z.object({ orgId: z.string().min(1).max(64), userId: z.string().min(1).max(64), requestId: z.string().min(1).max(64) }),
  /** First and last day of the report, inclusive. */
  from: IsoDate,
  to: IsoDate,
  /** Already confirmed through the two-call fallback, for clients without Tasks: skip the size question. */
  confirmed: z.boolean().optional(),
  /** The company's plan when the run started (step 20); the run stops if the company drops below it. */
  plan: PlanCode.optional(),
});
export type ReportParams = z.infer<typeof ReportParams>;

export const Approval = z.object({ approver_id: z.string().min(1).max(64), request_id: z.string().min(1).max(64) });
export type Approval = z.infer<typeof Approval>;

/** The answer to the size question, sent by tasks/update. user_id is the caller's verified ID, checked against the run's starter. */
export const Confirmation = z.object({ key: z.string().min(1).max(64), user_id: z.string().min(1).max(64), confirmed: z.boolean() });
export type Confirmation = z.infer<typeof Confirmation>;

export type PendingInput = { key: string; message: string; orders: number };

export const daysBetween = (from: string, to: string) => Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000);
/** The day after an ISO date, for an exclusive upper bound. */
export const dayAfter = (date: string) => new Date(Date.parse(date) + 86_400_000).toISOString().slice(0, 10);

export const REPORT_SQL = {
  INSERT_RUN_SQL: `
    INSERT INTO sales_reports (org_id, run_id, requested_by, year, period_from, period_to)
    VALUES ($1, $2::uuid, $3, extract(year FROM $4::date)::int, $4::date, $5::date)`,
  GET_RUN_SQL: `
    SELECT run_id::text AS run_id, requested_by, year, status, stage, summary, approved_by, refused_reason, pending_input,
           to_char(period_from, 'YYYY-MM-DD') AS period_from, to_char(period_to, 'YYYY-MM-DD') AS period_to,
           to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at,
           to_char(published_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS published_at,
           to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_at
    FROM sales_reports WHERE org_id = $1 AND run_id = $2::uuid`,
  LATEST_RUN_SQL: `
    SELECT run_id::text AS run_id FROM sales_reports WHERE org_id = $1 ORDER BY created_at DESC LIMIT 1`,
  SET_STAGE_SQL: `
    UPDATE sales_reports SET stage = $3 WHERE org_id = $1 AND run_id = $2::uuid AND status = 'running'`,
  COUNT_ORDERS_SQL: `
    SELECT count(*)::int AS orders FROM orders WHERE org_id = $1 AND order_date >= $2::date AND order_date < $3::date`,
  // input_required: only from running, and the question is stored for tasks/get to show.
  ASK_SQL: `
    UPDATE sales_reports SET status = 'awaiting_confirmation', stage = 'waiting for the user to confirm the size', pending_input = $3::jsonb
    WHERE org_id = $1 AND run_id = $2::uuid AND status = 'running'`,
  ANSWERED_SQL: `
    UPDATE sales_reports SET status = 'running', stage = 'reading orders', pending_input = NULL
    WHERE org_id = $1 AND run_id = $2::uuid AND status = 'awaiting_confirmation'`,
  CANCEL_SQL: `
    UPDATE sales_reports SET status = 'cancelled', stage = 'cancelled', pending_input = NULL, refused_reason = $3
    WHERE org_id = $1 AND run_id = $2::uuid AND status IN ('running', 'awaiting_confirmation', 'awaiting_approval')`,
  // Only from running: a retried step, or a run already ended, changes nothing.
  SAVE_SUMMARY_SQL: `
    UPDATE sales_reports SET summary = $3::jsonb, status = 'awaiting_approval', stage = 'waiting for approval'
    WHERE org_id = $1 AND run_id = $2::uuid AND status = 'running'`,
  PUBLISH_SQL: `
    UPDATE sales_reports SET status = 'published', stage = 'published', approved_by = $3, published_at = now()
    WHERE org_id = $1 AND run_id = $2::uuid AND status = 'awaiting_approval'`,
  END_RUN_SQL: `
    UPDATE sales_reports SET status = $3, stage = $3, refused_reason = $4
    WHERE org_id = $1 AND run_id = $2::uuid AND status IN ('running', 'awaiting_confirmation', 'awaiting_approval')`,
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
  range: { from: string; to: string },
  after: string,
  pageSize: number = ORDERS_PER_PAGE,
): Promise<{ partial: Partial; next: string | null }> {
  const rows = (
    await db.query<{ order_id: string; month: string; customer: string; product: string | null; quantity: number | null; amount: number | null }>(
      REPORT_SQL.ORDERS_PAGE_SQL,
      [orgId, range.from, dayAfter(range.to), after, pageSize],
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
  from: z.string(),
  to: z.string(),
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

/** Every month from the range's first to its last, as YYYY-MM. */
function monthsOf(from: string, to: string): string[] {
  const months: string[] = [];
  let [y, m] = from.split("-").map(Number) as [number, number];
  const [ty, tm] = to.split("-").map(Number) as [number, number];
  while (y < ty || (y === ty && m <= tm)) {
    months.push(`${y}-${String(m).padStart(2, "0")}`);
    if (++m === 13) {
      m = 1;
      y++;
    }
  }
  return months;
}

/** Adds the pages up into the report: every month of the range, and the top ten products and customers. */
export function mergePages(range: { from: string; to: string }, pages: Partial[], partial: boolean): ReportSummary {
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
  const allMonths = monthsOf(range.from, range.to);
  return {
    from: range.from,
    to: range.to,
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
