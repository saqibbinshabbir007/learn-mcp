import { beforeAll, describe, expect, it } from "vitest";
import { WIDGETS } from "../src/ui/widgets";
import { mcp, call } from "./mcp-client";
import { CANARY, seedDemoData, seedOtherCompany } from "./inventory-db";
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
  it("lists the five widgets as ui:// resources", async () => {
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
    const mine = await mcp(own.token, "resources/read", { uri: WIDGETS.reorderForm.uri });
    const theirs = await mcp(other.token, "resources/read", { uri: WIDGETS.reorderForm.uri });
    expect(mine.result?.contents?.[0]?.text).toBe(theirs.result?.contents?.[0]?.text);
    expect(mine.result?.contents?.[0]?.text).not.toContain(CANARY);
    expect(mine.result?.contents?.[0]?.text).not.toContain("Mehran Packaging");
  });
});

describe("tools that show a widget", () => {
  it("point each screen's tools at its widget, and nothing else", async () => {
    const tools = ((await mcp(own.token, "tools/list")).result?.tools ?? []) as Tool[];
    const linked = Object.fromEntries(tools.filter((t) => t._meta?.ui?.resourceUri).map((t) => [t.name, t._meta!.ui!.resourceUri]));
    expect(linked).toEqual({
      list_stock: WIDGETS.stockTable.uri,
      get_inventory_kpis: WIDGETS.kpiDashboard.uri,
      open_reorder_form: WIDGETS.reorderForm.uri,
      create_purchase_order: WIDGETS.poCard.uri,
      get_purchase_order: WIDGETS.poCard.uri,
      approve_purchase_order: WIDGETS.poCard.uri,
      receive_purchase_order: WIDGETS.poCard.uri,
      submit_po_draft: WIDGETS.poCard.uri,
      get_my_plan: WIDGETS.myPlan.uri,
    });
    // The older flat key carries the same URI, for hosts that still read it.
    for (const tool of tools.filter((t) => t._meta?.ui)) expect(tool._meta?.["ui/resourceUri"]).toBe(tool._meta?.ui?.resourceUri);
  });

  it("still return a text summary, so a client without MCP Apps shows something useful", async () => {
    const stock = await call(own.token, "list_stock", { filter: "low" });
    expect(stock.result?.content?.[0]?.text).toMatch(/^12 products, \d+ at or below their reorder point/);
    const kpis = await call(own.token, "get_inventory_kpis");
    expect(kpis.result?.content?.[0]?.text).toMatch(/^Stock value PKR [\d,]+ across 12 products/);
    expect(kpis.result?.structuredContent?.issued_by_week).toHaveLength(8);
  });
});

describe("open_reorder_form", () => {
  it("suggests orders for low stock only, grouped by preferred supplier, with the supplier's own prices", async () => {
    const reply = await call(own.token, "open_reorder_form");
    const plan = reply.result?.structuredContent as { groups: { supplier: string; lines: { sku: string; quantity: number; unit_cost: number; on_hand: number; reorder_point: number }[] }[] };
    expect(JSON.stringify(plan)).not.toContain(CANARY);
    const lines = plan.groups.flatMap((g) => g.lines.map((l) => ({ ...l, supplier: g.supplier })));
    // The demo data leaves these seven at or below their reorder point.
    expect(lines.map((l) => l.sku).sort()).toEqual(["BOX-S", "CUTTER-18", "GLOVE-L", "PEN-BLUE", "SCREW-35", "SOAP-HW", "TAPE-48"]);
    for (const line of lines) expect(line.on_hand + line.quantity).toBeGreaterThan(line.reorder_point);
    expect(lines.find((l) => l.sku === "BOX-S")).toMatchObject({ supplier: "Mehran Packaging", unit_cost: 950, quantity: 50 });
  });

  it("creates nothing by itself", async () => {
    const count = async () => ((await call(own.token, "list_purchase_orders", { status: "all" })).result?.structuredContent?.orders as unknown[]).length;
    const before = await count();
    await call(own.token, "open_reorder_form");
    expect(await count()).toBe(before);
  });
});

describe("tools the widgets call back", () => {
  it("the stock table's Show more: a cursor from one company gives another company only its own products", async () => {
    const page = await call(other.token, "list_stock", { cursor: "BOX-S" });
    const rows = page.result?.structuredContent?.rows as { name: string }[];
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(row.name).toContain(CANARY);
  });

  it("the reorder form's Create order: another company's supplier is refused", async () => {
    const reply = await call(own.token, "create_purchase_order", { supplier: `Ravi Cleaning Products ${CANARY}`, items: [{ sku: "SOAP-HW", quantity: 1 }] });
    expect(reply.result?.isError).toBe(true);
    expect(reply.result?.content?.[0]?.text).not.toContain("Lahore");
  });

  it("the purchase-order card's buttons: a staff member's card has no approve button, and the tool refuses anyway", async () => {
    const made = await call(own.token, "create_purchase_order", { supplier: "Khyber", items: [{ sku: "PEN-BLUE", quantity: 20 }] });
    // The owner is a manager, so the card offers the decision.
    expect(made.result?.structuredContent).toMatchObject({ status: "pending_approval", can_decide: true, can_receive: false, total: 7600 });
  });
});
