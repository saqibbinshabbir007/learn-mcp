import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../src/sales/db";
import { Browser, connect, registerClient, signUp } from "./auth-flow";
import { call, mcp } from "./mcp-client";
import { seedDemoData, withAdmin } from "./sales-db";

let token: string;
let orgId: string;
let customerEmail: string;

beforeAll(async () => {
  const clientId = await registerClient();
  const browser = new Browser();
  const email = `orders-${crypto.randomUUID()}@example.com`;
  await signUp(browser, "Usman Tariq", email);
  token = (await connect(browser, clientId)).accessToken;
  const row = await env.DB.prepare(
    `SELECT m."organizationId" AS orgId FROM "member" m JOIN "user" u ON u."id" = m."userId" WHERE u."email" = ?1`,
  )
    .bind(email)
    .first<{ orgId: string }>();
  orgId = row!.orgId;
  await seedDemoData(orgId);
  customerEmail = await withAdmin(async (client) =>
    (await client.query("SELECT email FROM customers WHERE org_id = $1 AND name = 'Karachi Foods'", [orgId])).rows[0].email,
  );
});

type Order = { order_id: string; order_no: string; order_date: string; customer: string; total: number };
const ordersOf = (reply: Awaited<ReturnType<typeof call>>) => (reply.result?.structuredContent?.orders ?? []) as Order[];
const cursorOf = (reply: Awaited<ReturnType<typeof call>>) => reply.result?.structuredContent?.nextCursor as string | null;

describe("list_orders", () => {
  it("pages through every order once, newest first, without skipping or repeating", async () => {
    const seen: Order[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const reply = await call(token, "list_orders", { limit: 20, ...(cursor ? { cursor } : {}) });
      expect(reply.result?.isError).toBeFalsy();
      seen.push(...ordersOf(reply));
      cursor = cursorOf(reply);
      pages++;
    } while (cursor && pages < 20);
    expect(pages).toBe(8);
    expect(seen.length).toBe(151);
    expect(new Set(seen.map((o) => o.order_id)).size).toBe(151);
    const keys = seen.map((o) => `${o.order_date}|${o.order_id.padStart(10, "0")}`);
    expect(keys).toEqual([...keys].sort().reverse());
  });

  it("keeps each page small: 10 orders by default and never more than 25", async () => {
    expect(ordersOf(await call(token, "list_orders")).length).toBe(10);
    const tooMany = await mcp(token, "tools/call", { name: "list_orders", arguments: { limit: 500 } });
    expect(tooMany.error ?? tooMany.result?.isError).toBeTruthy();
  });

  it("filters by date range, customer and product", async () => {
    const june = ordersOf(await call(token, "list_orders", { from: "2026-06-01", to: "2026-06-30", limit: 25 }));
    expect(june.length).toBeGreaterThan(0);
    expect(june.every((o) => o.order_date.startsWith("2026-06"))).toBe(true);

    const karachi = ordersOf(await call(token, "list_orders", { customer: "karachi", limit: 25 }));
    expect(karachi.length).toBeGreaterThan(0);
    expect(karachi.every((o) => o.customer === "Karachi Foods")).toBe(true);

    const withTea = await call(token, "list_orders", { product: "Green Tea", limit: 25 });
    expect(ordersOf(withTea).length).toBe(14);
  });

  it("treats % and _ in a filter as plain characters, not wildcards", async () => {
    expect(ordersOf(await call(token, "list_orders", { customer: "%" }))).toEqual([]);
    expect(ordersOf(await call(token, "list_orders", { product: "_" }))).toEqual([]);
  });

  it("refuses a cursor it did not make, with a way to recover", async () => {
    const reply = await call(token, "list_orders", { cursor: "not-a-cursor" });
    expect(reply.result?.isError).toBe(true);
    expect(reply.result?.content?.[0]?.text).toContain("without a cursor");
  });
});

describe("get_sales_summary", () => {
  it("groups by month, product or customer, with totals that agree with list_orders", async () => {
    const byMonth = await call(token, "get_sales_summary", { by: "month", limit: 24 });
    const totals = byMonth.result?.structuredContent?.totals as { orders: number; units: number; revenue: number };
    expect(totals.orders).toBe(151);
    const groups = byMonth.result?.structuredContent?.groups as { revenue: number }[];
    expect(groups.length).toBe(12);
    expect(Math.round(groups.reduce((sum, g) => sum + Number(g.revenue), 0))).toBe(Math.round(totals.revenue));

    const byProduct = await call(token, "get_sales_summary", { by: "product", limit: 3 });
    expect((byProduct.result?.structuredContent?.groups as unknown[]).length).toBe(3);
    const byCustomer = await call(token, "get_sales_summary", { by: "customer" });
    expect((byCustomer.result?.structuredContent?.groups as unknown[]).length).toBe(9);
  });

  it("totals a date range", async () => {
    const june = await call(token, "get_sales_summary", { by: "month", from: "2026-06-01", to: "2026-06-30" });
    const groups = june.result?.structuredContent?.groups as { month: string }[];
    expect(groups.map((g) => g.month)).toEqual(["2026-06"]);
  });
});

describe("create_order", () => {
  it("is the only sales tool that writes, and says so in its annotations", async () => {
    const tools = (await mcp(token, "tools/list")).result?.tools ?? [];
    const create = tools.find((tool) => tool.name === "create_order")!;
    expect(create.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false });
    const salesWriters = tools.filter((tool) => tool.annotations?.readOnlyHint !== true).map((tool) => tool.name);
    expect(salesWriters.sort()).toEqual(["add_policy_document", "add_to_draft", "approve_report", "bulk_import_orders", "clear_draft", "create_order", "generate_sales_report", "invite_member", "remove_member", "start_sales_report", "submit_draft", "update_company_playbook", "update_company_settings", "upgrade_plan"]);
  });

  it("creates an order with its lines, charging today's list price, and lists it first", async () => {
    const reply = await call(token, "create_order", {
      customer_email: customerEmail.toUpperCase(),
      items: [
        { product: "cooking oil 5l", quantity: 4 },
        { product: "Sugar 5kg", quantity: 10 },
      ],
      order_date: "2026-12-01",
    });
    expect(reply.result?.isError).toBeFalsy();
    const order = reply.result?.structuredContent as {
      order_no: string;
      customer: string;
      items: { product: string; quantity: number; unit_price: number; line_total: number }[];
      total: number;
    };
    expect(order.order_no).toBe("SO-0152");
    expect(order.customer).toBe("Karachi Foods");
    expect(order.items).toEqual([
      { product: "Cooking Oil 5L", quantity: 4, unit_price: 3150, line_total: 12600 },
      { product: "Sugar 5kg", quantity: 10, unit_price: 820, line_total: 8200 },
    ]);
    expect(order.total).toBe(20800);

    const newest = ordersOf(await call(token, "list_orders", { limit: 1 }))[0]!;
    expect(newest).toMatchObject({ order_no: "SO-0152", order_date: "2026-12-01", total: 20800 });
  });

  it("keeps the sale price when the catalog price changes later", async () => {
    await withAdmin((client) => client.query("UPDATE products SET list_price = 3300 WHERE org_id = $1 AND name = 'Cooking Oil 5L'", [orgId]));
    const reply = await call(token, "list_orders", { customer: "Karachi Foods", from: "2026-12-01", to: "2026-12-01" });
    expect(ordersOf(reply)[0]).toMatchObject({ order_no: "SO-0152", total: 20800 });
  });

  it("returns clear, recoverable errors and writes nothing when input is wrong", async () => {
    const before = (await call(token, "get_sales_summary", { by: "month", limit: 24 })).result?.structuredContent?.totals;

    const unknownCustomer = await call(token, "create_order", { customer_email: "nobody@example.com", items: [{ product: "Sugar 5kg", quantity: 1 }] });
    expect(unknownCustomer.result?.isError).toBe(true);
    expect(unknownCustomer.result?.content?.[0]?.text).toContain("Karachi Foods <");

    const unknownProduct = await call(token, "create_order", {
      customer_email: customerEmail,
      items: [{ product: "Sugar 5kg", quantity: 1 }, { product: "Mango Juice", quantity: 2 }],
    });
    expect(unknownProduct.result?.content?.[0]?.text).toMatch(/^Not in the catalog: Mango Juice\. Products: .*Sugar 5kg/);

    const twice = await call(token, "create_order", {
      customer_email: customerEmail,
      items: [{ product: "Sugar 5kg", quantity: 1 }, { product: "sugar 5KG", quantity: 2 }],
    });
    expect(twice.result?.content?.[0]?.text).toContain("appears twice");

    const future = await call(token, "create_order", { customer_email: customerEmail, items: [{ product: "Sugar 5kg", quantity: 1 }], order_date: "2999-01-01" });
    expect(future.result?.content?.[0]?.text).toContain("in the future");

    for (const args of [
      { customer_email: "not-an-email", items: [{ product: "Sugar 5kg", quantity: 1 }] },
      { customer_email: customerEmail, items: [] },
      { customer_email: customerEmail, items: [{ product: "Sugar 5kg", quantity: 0 }] },
      { customer_email: customerEmail, items: [{ product: "Sugar 5kg", quantity: 1.5 }] },
    ]) {
      const reply = await mcp(token, "tools/call", { name: "create_order", arguments: args });
      expect(reply.error ?? reply.result?.isError, JSON.stringify(args)).toBeTruthy();
    }

    const after = (await call(token, "get_sales_summary", { by: "month", limit: 24 })).result?.structuredContent?.totals;
    expect(after).toEqual(before);
  });

  it("is all or nothing: a failure after the order row is written leaves no order behind", async () => {
    const count = () =>
      forTenant({ connectionString: (env as unknown as Env).HYPERDRIVE.connectionString, orgId }, async (db) =>
        (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId])).rows[0]!.n,
      );
    const before = await count();
    await expect(
      forTenant(
        { connectionString: (env as unknown as Env).HYPERDRIVE.connectionString, orgId },
        async (db) => {
          await db.query(
            "INSERT INTO orders (org_id, order_no, customer_id, order_date) SELECT $1, 'SO-9999', customer_id, current_date FROM customers WHERE org_id = $1 LIMIT 1",
            [orgId],
          );
          await db.query("INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, -1, -1, 1, 1)", [orgId]);
        },
        { readOnly: false },
      ),
    ).rejects.toThrow(/foreign key/);
    expect(await count()).toBe(before);
  });

  it("cannot write through a read-only tool's transaction", async () => {
    await expect(
      forTenant({ connectionString: (env as unknown as Env).HYPERDRIVE.connectionString, orgId }, (db) =>
        db.query("DELETE FROM order_items WHERE org_id = $1", [orgId]),
      ),
    ).rejects.toThrow(/read-only transaction/);
  });
});
