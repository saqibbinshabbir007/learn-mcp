import { z } from "zod";
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import type { Identity } from "../auth/identity";
import { COMPARISONS, Comparison } from "./compare";
import { withReadOnlyDatabase, type Queryable } from "./db";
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

/** Database errors are logged in full but reported to the model in plain words. */
function databaseFailure(tool: string, error: unknown): CallToolResult {
  console.error(JSON.stringify({ event: "tool_database_error", tool, message: (error as Error).message }));
  return fail("The sales database did not answer just now. Try the same call again in a moment.");
}

/**
 * Sales tools over Neon. All three are read-only and every query is fixed SQL
 * in this project. None takes a company or user: the company is the one in the
 * verified token, passed to every query as its first parameter.
 */
export function registerSalesTools(server: McpServer, databaseUrl: string, identity: Identity): void {
  const run = <T>(work: (db: Queryable) => Promise<T>) => withReadOnlyDatabase(databaseUrl, work);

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
        const tables = await run(describeSchema);
        return ok(`The sales database has ${tables.length} tables: ${tables.map((t) => t.table).join(", ")}.`, { tables });
      } catch (error) {
        return databaseFailure("describe_schema", error);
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
        const { rows } = await run((db) => db.query(sql, [identity.orgId, from ?? null, to ?? null, limit]));
        const range = from || to ? ` (${from ?? "start"} to ${to ?? "today"})` : "";
        const summary =
          rows.length === 0
            ? `${title}${range}: no sales data found for your company.`
            : `${title}${range}: ${rows.length} row(s).`;
        return ok(summary, { question, title, from: from ?? null, to: to ?? null, rows });
      } catch (error) {
        return databaseFailure("answer_business_question", error);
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
        const [flat, normalized] = await run(async (db) => {
          const a = await db.query(comparison.flatSql, [identity.orgId]);
          const b = await db.query(comparison.normalizedSql, [identity.orgId]);
          return [a.rows, b.rows];
        });
        const finding = comparison.explain(flat, normalized);
        return ok(finding, { check, title: comparison.title, flat, normalized, finding });
      } catch (error) {
        return databaseFailure("compare_designs", error);
      }
    },
  );
}
