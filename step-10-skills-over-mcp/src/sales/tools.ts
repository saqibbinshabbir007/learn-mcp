import { z } from "zod";
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { widgetMeta } from "../ui/widgets";
import type { TenantContext } from "../tenant/context";
import type { TenantDb } from "../tenant/router";
import { COMPARISONS, Comparison } from "./compare";
import { errorCode } from "./db";
import {
  FIND_CUSTOMER_SQL,
  FORM_CUSTOMERS_SQL,
  FORM_PRODUCTS_SQL,
  GET_ORDER_LINES_SQL,
  GET_ORDER_SQL,
  FIND_PRODUCTS_SQL,
  INSERT_ORDER_ITEMS_SQL,
  INSERT_ORDER_SQL,
  LIST_ORDERS_SQL,
  LOCK_ORDER_NUMBERS_SQL,
  NEXT_ORDER_NO_SQL,
  SALES_TOTALS_SQL,
  SOME_CUSTOMERS_SQL,
  SOME_PRODUCTS_SQL,
  containsPattern,
} from "./orders";
import { QUESTIONS, QuestionName } from "./questions";
import { describeSchema } from "./schema";

function ok(text: string, structuredContent: Record<string, unknown>): CallToolResult {
  return {
    content: [
      { type: "text", text },
      { type: "text", text: JSON.stringify(structuredContent) },
    ],
    structuredContent,
  };
}

function fail(text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}

/** A recoverable validation error, raised inside a transaction so it rolls back. */
class InputProblem extends Error {}

const IsoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD")
  .refine((value) => !Number.isNaN(Date.parse(value)), "Not a real date");

const Row = z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]));

const DescribeSchemaOutput = z.object({
  tables: z.array(
    z.object({
      table: z.string(),
      purpose: z.string(),
      columns: z.array(z.object({ name: z.string(), type: z.string(), nullable: z.boolean() })),
      primaryKey: z.string(),
      foreignKeys: z.array(z.string()),
      uniqueKeys: z.array(z.string()),
      checks: z.array(z.string()),
    }),
  ),
});

const AnswerInput = z.object({
  question: QuestionName.describe(
    "Which question to answer: monthly_revenue, top_products, best_customers, revenue_by_category, revenue_by_city, " +
      "average_order_value, repeat_customers, slow_movers (fewest units sold), price_changes (products sold at more than one price), largest_orders.",
  ),
  from: IsoDate.optional().describe("First order date to include, YYYY-MM-DD. Leave out for all dates."),
  to: IsoDate.optional().describe("Last order date to include, YYYY-MM-DD. Leave out for all dates."),
  limit: z.number().int().min(1).max(50).default(12).describe("Maximum rows to return, 1 to 50. Default 12."),
});

const AnswerOutput = z.object({
  question: QuestionName,
  title: z.string(),
  from: z.string().nullable(),
  to: z.string().nullable(),
  rows: z.array(Row),
});

const CompareInput = z.object({
  check: Comparison.describe(
    "customer_cities: customers whose city disagrees between rows. product_categories: products filed under two categories. " +
      "total_revenue: what a simple sum over the sheet misses.",
  ),
});

const CompareOutput = z.object({
  check: Comparison,
  title: z.string(),
  flat: z.array(Row),
  normalized: z.array(Row),
  finding: z.string(),
});

const ListOrdersInput = z.object({
  from: IsoDate.optional().describe("First order date to include, YYYY-MM-DD."),
  to: IsoDate.optional().describe("Last order date to include, YYYY-MM-DD."),
  customer: z.string().trim().min(1).max(100).optional().describe("Only orders from customers whose name contains this text."),
  product: z.string().trim().min(1).max(100).optional().describe("Only orders with a product whose name contains this text."),
  limit: z.number().int().min(1).max(25).default(10).describe("Orders per page, 1 to 25. Default 10."),
  cursor: z.string().max(200).optional().describe("nextCursor from the previous page. Leave out for the first page."),
});

const OrderSummary = z.object({
  order_id: z.string(),
  order_no: z.string(),
  order_date: z.string(),
  customer: z.string(),
  city: z.string(),
  lines: z.number(),
  units: z.number(),
  total: z.number(),
});

const ListOrdersOutput = z.object({ orders: z.array(OrderSummary), nextCursor: z.string().nullable() });

const SummaryBy = z.enum(["month", "product", "customer"]);

const SummaryInput = z.object({
  by: SummaryBy.describe("Group the totals by month, product or customer."),
  from: IsoDate.optional().describe("First order date to include, YYYY-MM-DD."),
  to: IsoDate.optional().describe("Last order date to include, YYYY-MM-DD."),
  limit: z.number().int().min(1).max(24).default(12).describe("Maximum groups, 1 to 24. Default 12 (largest first for product and customer)."),
});

const SummaryOutput = z.object({
  by: SummaryBy,
  from: z.string().nullable(),
  to: z.string().nullable(),
  totals: z.object({ orders: z.number(), units: z.number(), revenue: z.number() }),
  groups: z.array(Row),
});

const CreateOrderInput = z.object({
  customer_email: z.email().max(254).describe("The customer's email address, exactly as stored for the customer."),
  items: z
    .array(
      z.object({
        product: z.string().trim().min(1).max(200).describe("The product's exact name from the catalog, for example \"Basmati Rice 5kg\"."),
        quantity: z.number().int().min(1).max(10000).describe("How many units, 1 to 10000."),
      }),
    )
    .min(1)
    .max(20)
    .describe("One entry per product, 1 to 20 products."),
  order_date: IsoDate.optional().describe("The order date, YYYY-MM-DD. Leave out for today."),
});

const CreateOrderOutput = z.object({
  order_id: z.string(),
  order_no: z.string(),
  order_date: z.string(),
  customer: z.string(),
  items: z.array(z.object({ product: z.string(), quantity: z.number(), unit_price: z.number(), line_total: z.number() })),
  total: z.number(),
});

const OpenOrderFormInput = z.object({
  customer_email: z.email().max(254).optional().describe("The customer's email, if the user named the customer."),
  items: z
    .array(z.object({ product: z.string().trim().min(1).max(200), quantity: z.number().int().min(1).max(10000) }))
    .max(20)
    .optional()
    .describe("Products and quantities the user already mentioned, by catalog name."),
});

const OpenOrderFormOutput = z.object({
  customers: z.array(z.object({ name: z.string(), email: z.string(), city: z.string() })),
  products: z.array(z.object({ name: z.string(), list_price: z.number() })),
  prefill: z.object({
    customer_email: z.string().nullable(),
    items: z.array(z.object({ product: z.string(), quantity: z.number() })),
  }),
});

// Summary groups reuse the business questions' SQL, so both tools always agree.
const SUMMARY_QUESTION: Record<z.infer<typeof SummaryBy>, QuestionName> = {
  month: "monthly_revenue",
  product: "top_products",
  customer: "best_customers",
};

/** A cursor is the last row's sort key, base64url JSON. Anything else is refused. */
function encodeCursor(orderDate: string, orderId: string): string {
  return btoa(JSON.stringify({ d: orderDate, id: orderId })).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeCursor(cursor: string): { d: string; id: string } | null {
  try {
    const parsed = JSON.parse(atob(cursor.replace(/-/g, "+").replace(/_/g, "/"))) as { d?: unknown; id?: unknown };
    if (typeof parsed.d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(parsed.d) && typeof parsed.id === "string" && /^\d{1,18}$/.test(parsed.id)) {
      return { d: parsed.d, id: parsed.id };
    }
  } catch {
    // fall through
  }
  return null;
}

/** Database errors are logged by code only (never rows or values) and reported in plain words. */
function databaseFailure(tool: string, error: unknown, requestId?: string): CallToolResult {
  console.error(JSON.stringify({ event: "tool_database_error", tool, code: errorCode(error), requestId }));
  return fail("The sales database did not answer just now. Try the same call again in a moment.");
}

const GetOrderInput = z.object({
  order_no: z
    .string()
    .trim()
    .regex(/^SO-\d{4,6}$/i, "An order number looks like SO-0042")
    .transform((value) => value.toUpperCase())
    .describe("The order number, for example SO-0042, as list_orders shows it."),
});

const GetOrderOutput = z.object({
  order_no: z.string(),
  order_date: z.string(),
  customer: z.string(),
  city: z.string(),
  items: z.array(z.object({ product: z.string(), quantity: z.number(), unit_price: z.number(), line_total: z.number() })),
  total: z.number(),
});

const today = () => new Date().toISOString().slice(0, 10);

/**
 * Sales tools over Neon, through Hyperdrive. Every tool reaches the database
 * only through the tenant router, which runs forTenant() with the company from
 * the verified token on the shared or the company's own database. No tool
 * knows which one, and none takes a company or user as input.
 */
export function registerSalesTools(server: McpServer, ctx: TenantContext, database: TenantDb): void {
  // The router decides which database; the tools only say whether they read or write.
  const read = database.read;
  const write = database.write;

  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "Lists the sales database's tables (customers, categories, products, orders, order_items) with their columns, " +
        "primary keys, foreign keys, unique keys and checks, and what each table is for. " +
        "Use it to explain how the data is organised or why it is designed this way, before answering a design question.",
      inputSchema: z.object({}),
      outputSchema: DescribeSchemaOutput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const tables = await read(describeSchema);
        return ok(`The sales database has ${tables.length} tables: ${tables.map((t) => t.table).join(", ")}.`, { tables });
      } catch (error) {
        return databaseFailure("describe_schema", error, ctx.requestId);
      }
    },
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales question",
      description:
        "Answers one of ten fixed sales questions from the signed-in user's company data, optionally for a date range. " +
        "Use it for revenue, best customers, top or slow products, categories, cities, order values and price changes. " +
        "Pick the closest question; it cannot run other queries. Amounts are in the company's currency (PKR for the demo data).",
      inputSchema: AnswerInput,
      outputSchema: AnswerOutput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ question, from, to, limit }) => {
      if (from && to && from > to) return fail(`"from" (${from}) is after "to" (${to}). Swap them and try again.`);
      const { title, sql } = QUESTIONS[question];
      try {
        const { rows } = await read((db) => db.query(sql, [ctx.orgId, from ?? null, to ?? null, limit]));
        const range = from || to ? ` (${from ?? "start"} to ${to ?? "today"})` : "";
        const summary =
          rows.length === 0 ? `${title}${range}: no sales data found for your company.` : `${title}${range}: ${rows.length} row(s).`;
        return ok(summary, { question, title, from: from ?? null, to: to ?? null, rows });
      } catch (error) {
        return databaseFailure("answer_business_question", error, ctx.requestId);
      }
    },
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare the flat sheet with the normalized design",
      description:
        "Asks the same question of the original flat sales spreadsheet and of the normalized tables, and explains the difference. " +
        "Use it when the user asks why the data was normalized, why the old sheet gave a customer two cities, or why totals disagreed.",
      inputSchema: CompareInput,
      outputSchema: CompareOutput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ check }) => {
      const comparison = COMPARISONS[check];
      try {
        const [flat, normalized] = await read(async (db) => {
          const a = await db.query(comparison.flatSql, [ctx.orgId]);
          const b = await db.query(comparison.normalizedSql, [ctx.orgId]);
          return [a.rows, b.rows];
        });
        const finding = comparison.explain(flat, normalized);
        return ok(finding, { check, title: comparison.title, flat, normalized, finding });
      } catch (error) {
        return databaseFailure("compare_designs", error, ctx.requestId);
      }
    },
  );

  server.registerTool(
    "list_orders",
    {
      title: "List orders",
      description:
        "Lists the company's orders, newest first, one page at a time, with each order's customer, number of lines, units and total. " +
        "Filter by date range, by part of a customer's name or by part of a product's name. " +
        "If nextCursor is not null there are more orders: call again with that cursor and the same filters to get the next page. " +
        "For totals, use get_sales_summary instead of paging through everything. " +
        "Shows the orders as an interactive table where the user can load more and open an order's products, so use it when the user wants to see or browse orders.",
      inputSchema: ListOrdersInput,
      outputSchema: ListOrdersOutput,
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: widgetMeta("ordersTable"),
    },
    async ({ from, to, customer, product, limit, cursor }) => {
      if (from && to && from > to) return fail(`"from" (${from}) is after "to" (${to}). Swap them and try again.`);
      const after = cursor ? decodeCursor(cursor) : null;
      if (cursor && !after) return fail("That cursor is not valid. Call list_orders again without a cursor to start from the first page.");
      try {
        const { rows } = await read((db) =>
          db.query<z.infer<typeof OrderSummary>>(LIST_ORDERS_SQL, [
            ctx.orgId,
            from ?? null,
            to ?? null,
            customer ? containsPattern(customer) : null,
            product ? containsPattern(product) : null,
            after?.d ?? null,
            after?.id ?? null,
            limit + 1, // one extra row tells us whether another page exists
          ]),
        );
        const page = rows.slice(0, limit);
        const last = page[page.length - 1];
        const nextCursor = rows.length > limit && last ? encodeCursor(last.order_date, last.order_id) : null;
        const summary =
          page.length === 0
            ? "No orders match."
            : `${page.length} order(s), ${page[0]!.order_date} back to ${last!.order_date}.` +
              (nextCursor ? " More orders are available: call list_orders again with nextCursor." : " That is the last page.");
        return ok(summary, { orders: page, nextCursor });
      } catch (error) {
        return databaseFailure("list_orders", error, ctx.requestId);
      }
    },
  );

  server.registerTool(
    "get_sales_summary",
    {
      title: "Summarize sales",
      description:
        "Totals the company's sales (orders, units, revenue) for an optional date range, grouped by month, product or customer. " +
        "Use it for questions like 'how did we do this quarter' or 'which customers bought most in June'. It returns totals, not individual orders. " +
        "Shows a chart of revenue, which the user can regroup by month, product or customer, so use it when the user asks for a chart, a trend or a breakdown.",
      inputSchema: SummaryInput,
      outputSchema: SummaryOutput,
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: widgetMeta("salesChart"),
    },
    async ({ by, from, to, limit }) => {
      if (from && to && from > to) return fail(`"from" (${from}) is after "to" (${to}). Swap them and try again.`);
      try {
        const [totals, groups] = await read(async (db) => {
          const t = await db.query<{ orders: number; units: number; revenue: number }>(SALES_TOTALS_SQL, [ctx.orgId, from ?? null, to ?? null]);
          const g = await db.query(QUESTIONS[SUMMARY_QUESTION[by]].sql, [ctx.orgId, from ?? null, to ?? null, limit]);
          return [t.rows[0] ?? { orders: 0, units: 0, revenue: 0 }, g.rows];
        });
        const range = from || to ? ` from ${from ?? "the start"} to ${to ?? "today"}` : "";
        return ok(`${totals.orders} order(s), ${totals.units} unit(s), revenue ${totals.revenue}${range}, grouped by ${by}.`, {
          by,
          from: from ?? null,
          to: to ?? null,
          totals,
          groups,
        });
      } catch (error) {
        return databaseFailure("get_sales_summary", error, ctx.requestId);
      }
    },
  );

  server.registerTool(
    "get_order",
    {
      title: "Show one order",
      description:
        "Shows one of the company's orders by its number (for example SO-0042): date, customer, each product with quantity, " +
        "the price charged and the line total. Use list_orders first if you do not know the number.",
      inputSchema: GetOrderInput,
      outputSchema: GetOrderOutput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ order_no }) => {
      try {
        const order = await read(async (db) => {
          const head = (await db.query<{ order_id: string; order_no: string; order_date: string; customer: string; city: string }>(GET_ORDER_SQL, [ctx.orgId, order_no])).rows[0];
          if (!head) return null;
          const items = (await db.query<{ product: string; quantity: number; unit_price: number; line_total: number }>(GET_ORDER_LINES_SQL, [ctx.orgId, head.order_id])).rows;
          return { head, items };
        });
        // The same answer whether the order does not exist or belongs to another company.
        if (!order) return fail(`There is no order ${order_no} in your company. Use list_orders to find the right number.`);
        const total = Math.round(order.items.reduce((sum, item) => sum + item.line_total, 0) * 100) / 100;
        const { order_id: _id, ...head } = order.head;
        return ok(`Order ${head.order_no} for ${head.customer} on ${head.order_date}: ${order.items.length} product(s), total ${total}.`, {
          ...head,
          items: order.items,
          total,
        });
      } catch (error) {
        return databaseFailure("get_order", error, ctx.requestId);
      }
    },
  );

  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description:
        "Records a new order for an existing customer of the signed-in user's company, with one or more catalog products and quantities. " +
        "Each line is charged the product's current list price, which is stored on the order so it never changes later. " +
        "Give the customer's email and each product's exact catalog name; if one is not found, the error lists the valid ones to choose from. " +
        "Confirm the customer, products and quantities with the user before calling it, because it creates a real order.",
      inputSchema: CreateOrderInput,
      outputSchema: CreateOrderOutput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ customer_email, items, order_date }) => {
      const date = order_date ?? today();
      if (date > today()) return fail(`The order date ${date} is in the future. Use today's date or an earlier one.`);
      const names = items.map((item) => item.product.toLowerCase());
      if (new Set(names).size !== names.length) {
        return fail("The same product appears twice. List each product once, with the total quantity.");
      }
      try {
        const order = await write(async (db) => {
          // All validation runs inside the transaction, so nothing is written unless everything checks out.
          const customer = (await db.query<{ customer_id: string; name: string }>(FIND_CUSTOMER_SQL, [ctx.orgId, customer_email])).rows[0];
          if (!customer) {
            const known = (await db.query<{ name: string; email: string }>(SOME_CUSTOMERS_SQL, [ctx.orgId])).rows;
            throw new InputProblem(
              `No customer has the email ${customer_email}. Customers: ${known.map((c) => `${c.name} <${c.email}>`).join(", ") || "none yet"}. Ask the user which one they mean.`,
            );
          }
          const products = (await db.query<{ product_id: string; name: string; list_price: number }>(FIND_PRODUCTS_SQL, [ctx.orgId, names])).rows;
          const byName = new Map(products.map((p) => [p.name.toLowerCase(), p]));
          const missing = items.filter((item) => !byName.has(item.product.toLowerCase())).map((item) => item.product);
          if (missing.length > 0) {
            const catalog = (await db.query<{ name: string }>(SOME_PRODUCTS_SQL, [ctx.orgId])).rows.map((p) => p.name);
            throw new InputProblem(`Not in the catalog: ${missing.join(", ")}. Products: ${catalog.join(", ") || "none yet"}.`);
          }

          await db.query(LOCK_ORDER_NUMBERS_SQL, [ctx.orgId]);
          const orderNo = (await db.query<{ order_no: string }>(NEXT_ORDER_NO_SQL, [ctx.orgId])).rows[0]!.order_no;
          const orderId = (await db.query<{ order_id: string }>(INSERT_ORDER_SQL, [ctx.orgId, orderNo, customer.customer_id, date])).rows[0]!.order_id;
          const lines = items.map((item) => ({ product: byName.get(item.product.toLowerCase())!, quantity: item.quantity }));
          const inserted = await db.query<{ product_id: string; quantity: number; unit_price: number }>(INSERT_ORDER_ITEMS_SQL, [
            ctx.orgId,
            orderId,
            lines.map((line) => line.product.product_id),
            lines.map((line) => line.quantity),
          ]);
          if (inserted.rows.length !== lines.length) throw new Error("order_items insert count mismatch");

          const result = lines.map((line) => {
            const unitPrice = inserted.rows.find((row) => row.product_id === line.product.product_id)!.unit_price;
            return { product: line.product.name, quantity: line.quantity, unit_price: unitPrice, line_total: Math.round(unitPrice * line.quantity * 100) / 100 };
          });
          const total = Math.round(result.reduce((sum, line) => sum + line.line_total, 0) * 100) / 100;
          return { order_id: orderId, order_no: orderNo, order_date: date, customer: customer.name, items: result, total };
        });
        return ok(`Created order ${order.order_no} for ${order.customer}: ${order.items.length} product(s), total ${order.total}.`, order);
      } catch (error) {
        if (error instanceof InputProblem) return fail(error.message);
        return databaseFailure("create_order", error, ctx.requestId);
      }
    },
  );

  server.registerTool(
    "open_order_form",
    {
      title: "Open the order form",
      description:
        "Opens an interactive order form with the company's customers and products, where the user picks a customer, products and quantities, " +
        "sees the total, and creates the order with a button. Use it when the user wants to enter or place an order and the details are not all settled. " +
        "Pass what the user already said (a customer's email, products and quantities) to fill the form in. It does not create anything itself: " +
        "the user presses Create order. If the user has already confirmed every detail in the chat, call create_order directly instead.",
      inputSchema: OpenOrderFormInput,
      outputSchema: OpenOrderFormOutput,
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: widgetMeta("orderForm"),
    },
    async ({ customer_email, items }) => {
      try {
        const [customers, products] = await read(async (db) => [
          (await db.query<{ name: string; email: string; city: string }>(FORM_CUSTOMERS_SQL, [ctx.orgId])).rows,
          (await db.query<{ name: string; list_price: number }>(FORM_PRODUCTS_SQL, [ctx.orgId])).rows,
        ]);
        // Only keep prefilled values that exist in this company, matched without case.
        const email = customers.find((c) => c.email.toLowerCase() === customer_email?.toLowerCase())?.email ?? null;
        const byName = new Map(products.map((p) => [p.name.toLowerCase(), p.name]));
        const prefill = (items ?? []).flatMap((item) => {
          const name = byName.get(item.product.toLowerCase());
          return name ? [{ product: name, quantity: item.quantity }] : [];
        });
        const skipped = (items ?? []).length - prefill.length + (customer_email && !email ? 1 : 0);
        return ok(
          `Opened the order form with ${customers.length} customer(s) and ${products.length} product(s).` +
            (skipped > 0 ? ` ${skipped} prefilled value(s) did not match this company's customers or products and were left out.` : "") +
            " The user creates the order from the form.",
          { customers, products, prefill: { customer_email: email, items: prefill } },
        );
      } catch (error) {
        return databaseFailure("open_order_form", error, ctx.requestId);
      }
    },
  );
}
