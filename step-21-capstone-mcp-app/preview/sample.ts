// Sample answers in the shapes the real tools return. Made-up numbers.
type Result = { content: { type: "text"; text: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean };

const customers = [
  { name: "Karachi Foods", email: "orders@karachifoods.pk", city: "Karachi" },
  { name: "Hyderabad Superstore", email: "supply@hydsuperstore.pk", city: "Hyderabad" },
  { name: "Rawal Mart", email: "purchase@rawalmart.pk", city: "Rawalpindi" },
];
const products = [
  { name: "Basmati Rice 5kg", list_price: 2450 },
  { name: "Cooking Oil 5L", list_price: 3150 },
  { name: "Maida 5kg", list_price: 980 },
  { name: "Sugar 5kg", list_price: 820 },
];
const orders = Array.from({ length: 23 }, (_, i) => {
  const c = customers[i % 3]!;
  const day = 28 - (i % 28);
  return { order_id: String(200 - i), order_no: `SO-${String(200 - i).padStart(4, "0")}`, order_date: `2026-11-${String(day).padStart(2, "0")}`, customer: c.name, city: c.city, lines: 1 + (i % 3), units: 5 + i * 3, total: 4200 + i * 1730.5 };
});
const months = ["2026-06", "2026-07", "2026-08", "2026-09", "2026-10", "2026-11"];

function ok(text: string, structuredContent: Record<string, unknown>): Result {
  return { content: [{ type: "text", text }], structuredContent };
}

export function sampleCall(name: string, args: Record<string, unknown>): Result {
  switch (name) {
    case "list_orders": {
      const start = args.cursor ? Number(args.cursor) : 0;
      const limit = Number(args.limit ?? 10);
      const page = orders.slice(start, start + limit);
      return ok(`${page.length} order(s).`, { orders: page, nextCursor: start + limit < orders.length ? String(start + limit) : null });
    }
    case "get_order": {
      const order = orders.find((o) => o.order_no === args.order_no)!;
      return ok(`Order ${order.order_no}.`, { ...order, items: [{ product: "Basmati Rice 5kg", quantity: 2, unit_price: 2450, line_total: 4900 }, { product: "Sugar 5kg", quantity: 3, unit_price: 820, line_total: 2460 }], total: 7360 });
    }
    case "get_sales_summary": {
      const by = (args.by as string) ?? "month";
      const groups =
        by === "month"
          ? months.map((m, i) => ({ month: m, orders: 20 + i * 3, revenue: 180000 + i * 41000 + (i % 2) * 25000 }))
          : by === "product"
            ? products.map((p, i) => ({ product: p.name, units: 90 - i * 15, revenue: 320000 - i * 70000 }))
            : customers.map((c, i) => ({ customer: c.name, city: c.city, orders: 40 - i * 9, revenue: 410000 - i * 120000 }));
      return ok(`Grouped by ${by}.`, { by, from: null, to: null, totals: { orders: 141, units: 2380, revenue: 1406000 }, groups });
    }
    case "open_order_form":
      return ok("Opened the order form.", { customers, products, prefill: { customer_email: "orders@karachifoods.pk", items: [{ product: "Basmati Rice 5kg", quantity: 4 }] } });
    case "create_order":
      return ok("Created order SO-0201.", { order_id: "201", order_no: "SO-0201", order_date: "2026-12-09", customer: "Karachi Foods", items: (args.items as unknown[]) ?? [], total: 9800 });
    case "get_sales_kpis": {
      const period = (args.period as string) ?? "this_month";
      const scale = { this_month: 1, last_month: 1.1, this_quarter: 3, this_year: 11 }[period] ?? 1;
      const label = { this_month: "This month to date", last_month: "Last month", this_quarter: "This quarter to date", this_year: "This year to date" }[period] ?? period;
      const revenue = Math.round(392000 * scale);
      return ok(`${label}: revenue ${revenue} PKR.`, {
        period,
        label,
        from: "2026-12-01",
        to: "2026-12-09",
        previous_from: "2026-11-01",
        previous_to: "2026-11-09",
        compared_to: "the same days last month",
        currency: "PKR",
        kpis: [
          { key: "revenue", label: "Revenue", value: revenue, previous: Math.round(revenue / 1.124), change_pct: 12.4, good_when: "up", format: "money" },
          { key: "orders", label: "Orders", value: Math.round(31 * scale), previous: Math.round(33 * scale), change_pct: -6.1, good_when: "up", format: "count" },
          { key: "average_order_value", label: "Average order", value: 12645.16, previous: 10571.2, change_pct: 19.6, good_when: "up", format: "money" },
          { key: "new_customers", label: "New customers", value: Math.round(4 * scale), previous: Math.round(4 * scale), change_pct: 0, good_when: "up", format: "count" },
        ],
        target: { amount: 1500000 * (scale > 2 ? Math.round(scale) : 1), achieved_pct: 26.1 },
        trend: months.map((m, i) => ({ month: m, revenue: 180000 + i * 41000 + (i % 2) * 25000 })),
      });
    }
    default:
      return { content: [{ type: "text", text: `Unknown tool ${name}` }], isError: true };
  }
}

export const SAMPLE = {
  "orders-table": { tool: "list_orders", input: { limit: 10 } },
  "sales-chart": { tool: "get_sales_summary", input: { by: "month" } },
  "order-form": { tool: "open_order_form", input: { customer_email: "orders@karachifoods.pk" } },
  "kpi-cards": { tool: "get_sales_kpis", input: { period: "this_month" } },
} as const;
