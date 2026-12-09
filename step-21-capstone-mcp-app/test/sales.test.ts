import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { Browser, connect, registerClient, signUp } from "./auth-flow";
import { call, mcp } from "./mcp-client";
import { seedDemoData, withAdmin, withApp } from "./sales-db";

let token: string;

beforeAll(async () => {
  const clientId = await registerClient();
  const browser = new Browser();
  const email = `sales-${crypto.randomUUID()}@example.com`;
  await signUp(browser, "Sana Iqbal", email);
  token = (await connect(browser, clientId)).accessToken;
  const row = await env.DB.prepare(
    `SELECT m."organizationId" AS orgId FROM "member" m JOIN "user" u ON u."id" = m."userId" WHERE u."email" = ?1`,
  )
    .bind(email)
    .first<{ orgId: string }>();
  await seedDemoData(row!.orgId);
});

const rowsOf = (reply: Awaited<ReturnType<typeof call>>) =>
  (reply.result?.structuredContent?.rows ?? []) as Record<string, string | number>[];

describe("the tool list", () => {
  it("offers the sales, account and company tools, with only the four writing tools not read-only", async () => {
    const reply = await mcp(token, "tools/list");
    const tools = reply.result?.tools ?? [];
    expect(tools.map((tool) => tool.name).sort()).toEqual(
      [
        "add_policy_document", "add_to_draft", "answer_business_question", "approve_report", "bulk_import_orders", "compare_designs", "create_order", "clear_draft", "describe_schema", "find_products", "generate_sales_report", "get_company_playbook", "get_company_settings", "get_import_status", "get_report_status", "list_audit_log", "list_recent_events",
        "get_order", "get_sales_kpis", "get_sales_summary", "invite_member", "list_company_members", "list_my_companies", "list_orders", "open_order_form",
        "remove_member", "search_sales_policy", "start_sales_report", "submit_draft", "update_company_playbook", "update_company_settings", "view_draft", "who_am_i",
        "get_my_plan", "upgrade_plan",
      ].sort(),
    );
    const writers = ["add_policy_document", "add_to_draft", "approve_report", "bulk_import_orders", "clear_draft", "create_order", "generate_sales_report", "invite_member", "remove_member", "start_sales_report", "submit_draft", "update_company_playbook", "update_company_settings", "upgrade_plan"];
    for (const tool of tools) expect(tool.annotations?.readOnlyHint, tool.name).toBe(!writers.includes(tool.name));
    const remove = tools.find((tool) => tool.name === "remove_member")!;
    expect(remove.annotations?.destructiveHint).toBe(true);
  });
});

describe("describe_schema", () => {
  it("describes the five tables with company-scoped keys", async () => {
    const reply = await call(token, "describe_schema");
    const tables = reply.result?.structuredContent?.tables as { table: string; primaryKey: string; foreignKeys: string[] }[];
    expect(tables.map((t) => t.table)).toEqual(["customers", "categories", "products", "orders", "order_items"]);
    const orders = tables.find((t) => t.table === "orders")!;
    expect(orders.primaryKey).toBe("PRIMARY KEY (org_id, order_id)");
    expect(orders.foreignKeys).toContain("FOREIGN KEY (org_id, customer_id) REFERENCES customers(org_id, customer_id)");
    const items = tables.find((t) => t.table === "order_items")!;
    expect(items.primaryKey).toBe("PRIMARY KEY (org_id, order_id, product_id)");
  });
});

describe("answer_business_question", () => {
  it("answers every one of the ten questions with rows", async () => {
    const questions = [
      "monthly_revenue", "top_products", "best_customers", "revenue_by_category", "revenue_by_city",
      "average_order_value", "repeat_customers", "slow_movers", "price_changes", "largest_orders",
    ];
    for (const question of questions) {
      const reply = await call(token, "answer_business_question", { question });
      expect(reply.result?.isError, question).toBeFalsy();
      expect(rowsOf(reply).length, question).toBeGreaterThan(0);
    }
  });

  it("covers a year of sales, December 2025 to November 2026", async () => {
    const months = rowsOf(await call(token, "answer_business_question", { question: "monthly_revenue", limit: 50 }));
    expect(months.map((row) => row.month)).toEqual([
      "2025-12", "2026-01", "2026-02", "2026-03", "2026-04", "2026-05",
      "2026-06", "2026-07", "2026-08", "2026-09", "2026-10", "2026-11",
    ]);
  });

  it("filters by date range", async () => {
    const march = rowsOf(
      await call(token, "answer_business_question", { question: "monthly_revenue", from: "2026-03-01", to: "2026-03-31" }),
    );
    expect(march.map((row) => row.month)).toEqual(["2026-03"]);
  });

  it("agrees with itself: monthly revenue adds up to the total in compare_designs", async () => {
    const months = rowsOf(await call(token, "answer_business_question", { question: "monthly_revenue", limit: 50 }));
    const sum = months.reduce((total, row) => total + Number(row.revenue), 0);
    const compare = await call(token, "compare_designs", { check: "total_revenue" });
    const normalized = compare.result?.structuredContent?.normalized[0].revenue as number;
    expect(Math.round(sum * 100)).toBe(Math.round(normalized * 100));
  });

  it("finds the two products whose price went up in June", async () => {
    const rows = rowsOf(await call(token, "answer_business_question", { question: "price_changes" }));
    expect(rows.map((row) => row.product)).toEqual(["Cooking Oil 5L", "Sugar 5kg"]);
    expect(rows[0]).toMatchObject({ current_list_price: 3150, lowest_price_sold: 2900, highest_price_sold: 3150 });
  });

  it("returns a clear error when the range is backwards", async () => {
    const reply = await call(token, "answer_business_question", { question: "top_products", from: "2026-05-01", to: "2026-01-01" });
    expect(reply.result?.isError).toBe(true);
    expect(reply.result?.content?.[0]?.text).toContain("Swap them");
  });

  it("refuses a question that is not one of the ten, and a limit over 50", async () => {
    const unknown = await mcp(token, "tools/call", {
      name: "answer_business_question",
      arguments: { question: "SELECT * FROM customers" },
    });
    expect(unknown.error ?? unknown.result?.isError).toBeTruthy();
    const tooMany = await mcp(token, "tools/call", {
      name: "answer_business_question",
      arguments: { question: "top_products", limit: 500 },
    });
    expect(tooMany.error ?? tooMany.result?.isError).toBeTruthy();
  });
});

describe("compare_designs", () => {
  it("shows the customer with two cities in the flat sheet and one after 3NF", async () => {
    const reply = await call(token, "compare_designs", { check: "customer_cities" });
    const flat = reply.result?.structuredContent?.flat as { customer: string; cities: string }[];
    expect(flat).toEqual([{ customer: "Karachi Foods", cities: "Hyderabad, Karachi", city_count: 2 }]);
    const normalized = reply.result?.structuredContent?.normalized as { customer: string; city: string }[];
    expect(normalized.find((row) => row.customer === "Karachi Foods")?.city).toBe("Karachi");
    expect(reply.result?.structuredContent?.finding).toContain("Update anomaly");
  });

  it("shows the product filed under two categories", async () => {
    const reply = await call(token, "compare_designs", { check: "product_categories" });
    expect(reply.result?.structuredContent?.flat).toEqual([
      { product: "Green Tea 100 bags", categories: "Beverages, Tea", category_count: 2 },
    ]);
  });

  it("shows that a sum over the flat sheet misses the cells with several products", async () => {
    const reply = await call(token, "compare_designs", { check: "total_revenue" });
    const flat = reply.result?.structuredContent?.flat[0] as { revenue: number; rows_skipped: number };
    const normalized = reply.result?.structuredContent?.normalized[0] as { revenue: number };
    expect(flat.rows_skipped).toBe(3);
    expect(normalized.revenue).toBeGreaterThan(flat.revenue);
  });
});

describe("the database", () => {
  it("records each migration once, in order", async () => {
    const versions = await withAdmin(async (client) => {
      const { rows } = await client.query<{ version: string }>("SELECT version FROM schema_migrations ORDER BY version");
      return rows.map((row) => row.version);
    });
    expect(versions).toEqual([
      "0001_staging_flat_sales.sql",
      "0002_first_normal_form.sql",
      "0003_second_normal_form.sql",
      "0004_third_normal_form.sql",
      "0005_reader_role_grants.sql",
      "0006_connector_role.sql",
      "0007_row_level_security.sql",
      "0008_tenancy.sql",
      "0009_semantic_search.sql",
      "0010_company_playbook.sql",
      "0011_order_client_ref.sql",
      "0012_order_imports.sql",
      "0013_sales_reports.sql",
      "0014_report_tasks.sql",
      "0015_events.sql",
      "0016_audit_log.sql",
      "0017_billing.sql",
    ]);
  });

  it("leaves no list in any cell after 1NF", async () => {
    const lists = await withAdmin(async (client) => {
      const { rows } = await client.query("SELECT count(*)::int AS n FROM staging.sales_1nf WHERE product_name LIKE '%,%'");
      return rows[0].n as number;
    });
    expect(lists).toBe(0);
  });

  it("refuses an order line that points at another company's order", async () => {
    await expect(
      withAdmin((client) =>
        client.query(
          "INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ('org_someone_else', 1, 1, 1, 100)",
        ),
      ),
    ).rejects.toThrow(/foreign key/);
  });

  it("keeps the connector role away from the migration records", async () => {
    await expect(withApp((client) => client.query("SELECT version FROM schema_migrations"))).rejects.toThrow(/permission denied/);
  });
});
