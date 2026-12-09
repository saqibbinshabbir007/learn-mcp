import { beforeAll, describe, expect, it } from "vitest";
import { WIDGETS } from "../src/ui/widgets";
import { mcp, call } from "./mcp-client";
import { CANARY, seedDemoData, seedOtherCompany } from "./sales-db";
import { newPerson, type Person } from "./tenancy/people";

// MCP Apps: the ui:// resources, the tools that point to them, and the tools
// the widgets call back. The server cannot see whether a call came from the
// model or from a widget, so every one is checked against the caller's company.

type Tool = { name: string; _meta?: { ui?: { resourceUri?: string }; "ui/resourceUri"?: string } };
const MIME = "text/html;profile=mcp-app";

let own: Person;
let other: Person;

beforeAll(async () => {
  own = await newPerson("Hina Haider");
  other = await newPerson("Kamran Khan");
  await seedDemoData(own.orgId);
  await seedOtherCompany(other.orgId);
});

describe("widget resources", () => {
  it("lists the three widgets as ui:// resources", async () => {
    const reply = await mcp(own.token, "resources/list");
    const uris = (reply.result?.resources ?? []).map((r) => r.uri).filter((uri) => uri.startsWith("ui://"));
    expect(uris.sort()).toEqual(Object.values(WIDGETS).map((w) => w.uri).sort());
  });

  it("serves each widget as one self-contained HTML file with the MCP Apps MIME type", async () => {
    for (const widget of Object.values(WIDGETS)) {
      const reply = await mcp(own.token, "resources/read", { uri: widget.uri });
      const [content] = reply.result?.contents ?? [];
      expect(content?.mimeType, widget.uri).toBe(MIME);
      expect(content?.text).toMatch(/^<!doctype html>/i);
      expect(content?.text).toContain('<div id="root">');
      // Scripts and styles are inlined: the iframe may not fetch anything.
      expect(content?.text).not.toMatch(/<script[^>]+src=|<link[^>]+stylesheet/);
    }
  });

  it("serves the same HTML to every company, with no company data in it", async () => {
    const mine = await mcp(own.token, "resources/read", { uri: WIDGETS.orderForm.uri });
    const theirs = await mcp(other.token, "resources/read", { uri: WIDGETS.orderForm.uri });
    expect(mine.result?.contents?.[0]?.text).toBe(theirs.result?.contents?.[0]?.text);
    expect(mine.result?.contents?.[0]?.text).not.toContain(CANARY);
    expect(mine.result?.contents?.[0]?.text).not.toContain("Karachi Foods");
  });
});

describe("tools that show a widget", () => {
  it("point list_orders, get_sales_summary, get_sales_kpis, open_order_form, get_my_plan and the report tools at their widgets, and nothing else", async () => {
    const tools = ((await mcp(own.token, "tools/list")).result?.tools ?? []) as Tool[];
    const linked = Object.fromEntries(tools.filter((t) => t._meta?.ui?.resourceUri).map((t) => [t.name, t._meta!.ui!.resourceUri]));
    expect(linked).toEqual({
      list_orders: WIDGETS.ordersTable.uri,
      get_sales_summary: WIDGETS.salesChart.uri,
      get_sales_kpis: WIDGETS.kpiCards.uri,
      open_order_form: WIDGETS.orderForm.uri,
      generate_sales_report: WIDGETS.taskStatus.uri,
      start_sales_report: WIDGETS.taskStatus.uri,
      get_my_plan: WIDGETS.myPlan.uri,
    });
    // The older flat key carries the same URI, for hosts that still read it.
    for (const tool of tools.filter((t) => t._meta?.ui)) expect(tool._meta?.["ui/resourceUri"]).toBe(tool._meta?.ui?.resourceUri);
  });

  it("still return a text summary, so a client without MCP Apps shows something useful", async () => {
    const reply = await call(own.token, "get_sales_summary", { by: "month" });
    expect(reply.result?.content?.[0]?.text).toMatch(/order\(s\).*revenue/);
    expect(reply.result?.structuredContent?.groups.length).toBeGreaterThan(0);
  });
});

describe("open_order_form", () => {
  it("lists only the caller's customers and products, and fills in what matches", async () => {
    const reply = await call(own.token, "open_order_form", {
      customer_email: "ORDERS@KARACHIFOODS.PK",
      items: [{ product: "basmati rice 5kg", quantity: 4 }, { product: "Phone charger", quantity: 1 }],
    });
    const form = reply.result?.structuredContent as {
      customers: { name: string; email: string }[];
      products: { name: string; list_price: number }[];
      prefill: { customer_email: string | null; items: { product: string; quantity: number }[] };
    };
    expect(form.customers.length).toBeGreaterThan(0);
    expect(form.products.length).toBe(12);
    expect(JSON.stringify(form)).not.toContain(CANARY);
    expect(form.prefill.items).toEqual([{ product: "Basmati Rice 5kg", quantity: 4 }]);
    expect(reply.result?.content?.[0]?.text).toContain("did not match");
  });

  it("drops another company's customer from the prefill", async () => {
    const theirs = await call(other.token, "open_order_form");
    const theirEmail = (theirs.result?.structuredContent?.customers as { email: string }[])[0]!.email;
    const reply = await call(own.token, "open_order_form", { customer_email: theirEmail });
    expect(reply.result?.structuredContent?.prefill.customer_email).toBeNull();
  });

  it("creates nothing by itself", async () => {
    const before = (await call(own.token, "list_orders", { limit: 1 })).result?.structuredContent?.orders[0].order_no;
    await call(own.token, "open_order_form", { customer_email: "orders@karachifoods.pk", items: [{ product: "Sugar 5kg", quantity: 2 }] });
    const after = (await call(own.token, "list_orders", { limit: 1 })).result?.structuredContent?.orders[0].order_no;
    expect(after).toBe(before);
  });
});

describe("tools the widgets call back", () => {
  it("the table's Show more: a cursor from one company gives another company only its own orders", async () => {
    const first = await call(own.token, "list_orders", { limit: 5 });
    const cursor = first.result?.structuredContent?.nextCursor as string;
    expect(cursor).toBeTruthy();
    const page = await call(other.token, "list_orders", { limit: 25, cursor });
    for (const order of page.result?.structuredContent?.orders as { customer: string }[]) expect(order.customer).toContain(CANARY);
  });

  it("the table's order details: another company's order number is not found", async () => {
    const mine = (await call(own.token, "list_orders", { limit: 1 })).result?.structuredContent?.orders[0].order_no as string;
    const reply = await call(other.token, "get_order", { order_no: mine });
    // Both companies have this number (the same demo data), so the other company sees its own order.
    expect(JSON.stringify(reply.result?.structuredContent ?? {})).not.toContain("Karachi Foods\"");
  });

  it("the form's Create order: a customer of another company is refused", async () => {
    const theirEmail = ((await call(other.token, "open_order_form")).result?.structuredContent?.customers as { email: string }[])[0]!.email;
    const reply = await call(own.token, "create_order", { customer_email: theirEmail, items: [{ product: "Sugar 5kg", quantity: 1 }] });
    expect(reply.result?.isError).toBe(true);
    expect(reply.result?.content?.[0]?.text).toContain(`No customer has the email ${theirEmail}`);
    expect(reply.result?.content?.[0]?.text).not.toContain(CANARY);
  });
});
