// The dashboard's KPI cards (step 19). get_sales_kpis answers "how are we
// doing?" with a few numbers, each against the previous period, a six-month
// revenue trend and progress toward the playbook's monthly target. It shows
// the kpi-cards widget, which can switch the period by calling it again.
//
// Like every tool it reaches the data only through the tenant router, with the
// company from the verified token, and takes no company or user as input.
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getSettings } from "../company/settings";
import { PLAYBOOK_SQL } from "../skills/playbook";
import type { TenantContext } from "../tenant/context";
import type { TenantDb } from "../tenant/router";
import { widgetMeta } from "../ui/widgets";
import { changePct, periodRanges, PERIODS, trendMonths } from "./periods";

//   $1 org  $2 from  $3 to
export const KPI_TOTALS_SQL = `
  SELECT count(DISTINCT o.order_id)::int AS orders,
         round(coalesce(sum(oi.quantity * oi.unit_price), 0), 2)::float8 AS revenue
  FROM orders o
  JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
  WHERE o.org_id = $1 AND o.order_date BETWEEN $2::date AND $3::date`;

// Customers whose first ever order falls in the range.
export const KPI_NEW_CUSTOMERS_SQL = `
  SELECT count(*)::int AS new_customers
  FROM (SELECT customer_id, min(order_date) AS first_order FROM orders WHERE org_id = $1 GROUP BY customer_id) f
  WHERE f.first_order BETWEEN $2::date AND $3::date`;

//   $1 org  $2 first month's first day  $3 to
export const KPI_TREND_SQL = `
  SELECT to_char(o.order_date, 'YYYY-MM') AS month,
         round(sum(oi.quantity * oi.unit_price), 2)::float8 AS revenue
  FROM orders o
  JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
  WHERE o.org_id = $1 AND o.order_date BETWEEN $2::date AND $3::date
  GROUP BY 1 ORDER BY 1`;

const IsoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD")
  .refine((value) => !Number.isNaN(Date.parse(value)), "Not a real date");

const KpiInput = z.object({
  period: z
    .enum(PERIODS)
    .default("this_month")
    .describe("this_month and this_quarter and this_year run to today; last_month is the whole previous month. Default this_month."),
  as_of: IsoDate.optional().describe("Measure as if today were this day, YYYY-MM-DD. Leave out for today."),
});

const Kpi = z.object({
  key: z.enum(["revenue", "orders", "average_order_value", "new_customers"]),
  label: z.string(),
  value: z.number(),
  previous: z.number().nullable(),
  change_pct: z.number().nullable(),
  good_when: z.enum(["up", "down"]),
  format: z.enum(["money", "count"]),
});

const KpiOutput = z.object({
  period: z.enum(PERIODS),
  label: z.string(),
  from: z.string(),
  to: z.string(),
  previous_from: z.string(),
  previous_to: z.string(),
  compared_to: z.string(),
  currency: z.string(),
  kpis: z.array(Kpi),
  target: z.object({ amount: z.number(), achieved_pct: z.number() }).nullable(),
  trend: z.array(z.object({ month: z.string(), revenue: z.number() })),
});

function ok(text: string, structuredContent: Record<string, unknown>): CallToolResult {
  return { content: [{ type: "text", text }, { type: "text", text: JSON.stringify(structuredContent) }], structuredContent };
}

export function registerDashboardTools(server: McpServer, ctx: TenantContext, db: TenantDb, cache: KVNamespace): void {
  server.registerTool(
    "get_sales_kpis",
    {
      title: "Sales KPIs",
      description:
        "The company's headline numbers for a period: revenue, orders, average order value and new customers, each with the change against the previous period, " +
        "a six-month revenue trend and progress toward the monthly revenue target in the company playbook. " +
        "Use it first for 'how are we doing?', 'give me the dashboard' or 'are we on target?'. Shows KPI cards the user can switch between periods. " +
        "For a breakdown by month, product or customer use get_sales_summary; for individual orders use list_orders.",
      inputSchema: KpiInput,
      outputSchema: KpiOutput,
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: widgetMeta("kpiCards"),
    },
    async ({ period, as_of }) => {
      const today = as_of ?? new Date().toISOString().slice(0, 10);
      const ranges = periodRanges(period, today);
      const months = trendMonths(ranges.current.to);
      try {
        const [cur, prev, fresh, freshBefore, trendRows, playbook] = await db.read(async (q) => {
          const totals = async (from: string, to: string) => (await q.query<{ orders: number; revenue: number }>(KPI_TOTALS_SQL, [ctx.orgId, from, to])).rows[0]!;
          const newCustomers = async (from: string, to: string) => (await q.query<{ new_customers: number }>(KPI_NEW_CUSTOMERS_SQL, [ctx.orgId, from, to])).rows[0]!.new_customers;
          return [
            await totals(ranges.current.from, ranges.current.to),
            await totals(ranges.previous.from, ranges.previous.to),
            await newCustomers(ranges.current.from, ranges.current.to),
            await newCustomers(ranges.previous.from, ranges.previous.to),
            (await q.query<{ month: string; revenue: number }>(KPI_TREND_SQL, [ctx.orgId, `${months[0]}-01`, ranges.current.to])).rows,
            (await q.query<{ monthly_revenue_target: number }>(PLAYBOOK_SQL.SELECT_PLAYBOOK_SQL, [ctx.orgId])).rows[0] ?? null,
          ] as const;
        });
        const { settings } = await getSettings(cache, ctx, db);
        const aov = (t: { orders: number; revenue: number }) => (t.orders ? Math.round((t.revenue / t.orders) * 100) / 100 : 0);
        const kpis: z.infer<typeof Kpi>[] = [
          { key: "revenue", label: "Revenue", value: cur.revenue, previous: prev.revenue, change_pct: changePct(cur.revenue, prev.revenue), good_when: "up", format: "money" },
          { key: "orders", label: "Orders", value: cur.orders, previous: prev.orders, change_pct: changePct(cur.orders, prev.orders), good_when: "up", format: "count" },
          { key: "average_order_value", label: "Average order", value: aov(cur), previous: aov(prev), change_pct: changePct(aov(cur), aov(prev)), good_when: "up", format: "money" },
          { key: "new_customers", label: "New customers", value: fresh, previous: freshBefore, change_pct: changePct(fresh, freshBefore), good_when: "up", format: "count" },
        ];
        const byMonth = new Map(trendRows.map((r) => [r.month, r.revenue]));
        const trend = months.map((month) => ({ month, revenue: byMonth.get(month) ?? 0 }));
        const amount = playbook ? playbook.monthly_revenue_target * ranges.months : 0;
        const target = amount > 0 ? { amount, achieved_pct: Math.round((cur.revenue / amount) * 1000) / 10 } : null;
        const change = kpis[0]!.change_pct;
        const text =
          `${ranges.label} (${ranges.current.from} to ${ranges.current.to}): revenue ${cur.revenue} ${settings.currency}` +
          `${change === null ? "" : `, ${change >= 0 ? "up" : "down"} ${Math.abs(change)}% against ${ranges.comparedTo}`}, ${cur.orders} order(s), ${fresh} new customer(s)` +
          `${target ? `; ${target.achieved_pct}% of the ${amount} target` : "; no revenue target in the playbook"}.`;
        return ok(text, {
          period,
          label: ranges.label,
          from: ranges.current.from,
          to: ranges.current.to,
          previous_from: ranges.previous.from,
          previous_to: ranges.previous.to,
          compared_to: ranges.comparedTo,
          currency: settings.currency,
          kpis,
          target,
          trend,
        });
      } catch (error) {
        console.error(JSON.stringify({ event: "tool_database_error", tool: "get_sales_kpis", requestId: ctx.requestId, kind: (error as Error)?.name ?? "unknown" }));
        return { isError: true, content: [{ type: "text", text: "The sales database did not answer just now. Try the same call again in a moment." }] };
      }
    },
  );
}
