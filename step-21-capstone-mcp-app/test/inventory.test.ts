import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { connect } from "./auth-flow";
import { call } from "./mcp-client";
import { onHand, seedDemoData } from "./inventory-db";
import { newPerson, type Person } from "./tenancy/people";

// The inventory tools against the demo data of one company. The demo data
// (scripts/lib/demo-inventory.ts) leaves 12 products: 7 at or below their
// reorder point, 2 of those out of stock, and one order of A4 paper on its way.

let sana: Person; // manager (owner) of the company
let staffToken: string; // Tariq, staff in Sana's company

const text = (reply: Awaited<ReturnType<typeof call>>) => reply.result?.content?.[0]?.text ?? "";

beforeAll(async () => {
  sana = await newPerson("Sana Saeed");
  const tariq = await newPerson("Tariq Tahir");
  await seedDemoData(sana.orgId);
  const tariqId = (await env.DB.prepare(`SELECT "id" FROM "user" WHERE "email" = ?1`).bind(tariq.email).first<{ id: string }>())!.id;
  await env.DB.prepare(`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?1, ?2, ?3, 'member', ?4)`)
    .bind(crypto.randomUUID(), sana.orgId, tariqId, new Date().toISOString())
    .run();
  staffToken = (await connect(tariq.browser, tariq.clientId, sana.orgId)).accessToken;
});

describe("stock levels", () => {
  it("lists every product with its status, and counts what is low and out", async () => {
    const all = await call(sana.token, "list_stock", {});
    expect(all.result?.structuredContent?.counts).toEqual({ products: 12, low: 7, out: 2 });
    const rows = all.result?.structuredContent?.rows as { sku: string; on_hand: number; status: string; on_order: number }[];
    expect(rows.find((r) => r.sku === "BOX-S")).toMatchObject({ on_hand: 8, status: "low", on_order: 0 });
    expect(rows.find((r) => r.sku === "BLEACH-5")).toMatchObject({ on_hand: 31, status: "ok" });
    expect(rows.find((r) => r.sku === "A4-80")).toMatchObject({ on_hand: 13, status: "ok", on_order: 25 });
  });

  it("filters to low and out, and finds by part of a name or supplier", async () => {
    const low = (await call(sana.token, "list_stock", { filter: "low" })).result?.structuredContent?.rows as { sku: string }[];
    expect(low.map((r) => r.sku)).toEqual(["BOX-S", "CUTTER-18", "GLOVE-L", "PEN-BLUE", "SCREW-35", "SOAP-HW", "TAPE-48"]);
    const out = (await call(sana.token, "list_stock", { filter: "out" })).result?.structuredContent?.rows as { sku: string }[];
    expect(out.map((r) => r.sku)).toEqual(["PEN-BLUE", "TAPE-48"]);
    const boxes = (await call(sana.token, "list_stock", { search: "shipping box" })).result?.structuredContent?.rows as { sku: string }[];
    expect(boxes.map((r) => r.sku)).toEqual(["BOX-L", "BOX-S"]);
    const ravi = (await call(sana.token, "list_stock", { supplier: "ravi" })).result?.structuredContent?.rows as { sku: string }[];
    expect(ravi.map((r) => r.sku)).toEqual(["BLEACH-5", "MOP-PRO", "SOAP-HW"]);
    // A search for a LIKE wildcard finds that character, not everything.
    expect((await call(sana.token, "list_stock", { search: "%" })).result?.structuredContent?.rows).toEqual([]);
  });

  it("pages through products with a cursor", async () => {
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await call(sana.token, "list_stock", cursor ? { cursor } : {});
      seen.push(...(page.result?.structuredContent?.rows as { sku: string }[]).map((r) => r.sku));
      cursor = (page.result?.structuredContent?.next_cursor as string | null) ?? undefined;
    } while (cursor);
    expect(seen).toHaveLength(12);
    expect(new Set(seen).size).toBe(12);
  });

  it("shows one product with its suppliers and recent movements, and a clear error for an unknown SKU", async () => {
    const box = await call(sana.token, "get_product", { sku: "box-s" });
    expect(box.result?.structuredContent).toMatchObject({ sku: "BOX-S", on_hand: 8, suppliers: [{ supplier: "Mehran Packaging", unit_cost: 950, preferred: true }] });
    expect((box.result?.structuredContent?.recent_movements as unknown[]).length).toBe(5);
    const missing = await call(sana.token, "get_product", { sku: "NOPE-1" });
    expect(missing.result?.isError).toBe(true);
    expect(text(missing)).toContain("No product with SKU NOPE-1");
  });

  it("gives the dashboard's numbers from the same data", async () => {
    const kpis = (await call(sana.token, "get_inventory_kpis")).result?.structuredContent as Record<string, unknown>;
    expect(kpis).toMatchObject({ stock_value: 242320, products: 12, low_stock: 7, out_of_stock: 2, open_orders: 1, open_order_value: 135000, awaiting_approval: 0, overdue_orders: 0, currency: "PKR" });
    const weeks = kpis.issued_by_week as { units: number }[];
    expect(weeks).toHaveLength(8);
    expect(weeks.reduce((sum, w) => sum + w.units, 0)).toBe(171);
    expect((kpis.top_issued as { sku: string }[])[0]!.sku).toBe("BOX-S");
  });
});

describe("stock movements", () => {
  it("lets staff issue stock, and says when a product reaches its reorder point", async () => {
    const reply = await call(staffToken, "record_stock_movement", { sku: "BOX-L", kind: "issue", quantity: 3, note: "Job 42" });
    expect(reply.result?.isError, text(reply)).toBeFalsy();
    expect(reply.result?.structuredContent).toMatchObject({ change: -3, on_hand: 15, status: "low" });
    expect(text(reply)).toContain("open_reorder_form");
    expect(await onHand(sana.orgId, "BOX-L")).toBe(15);
  });

  it("refuses to take out more than is on hand, and changes nothing", async () => {
    const reply = await call(staffToken, "record_stock_movement", { sku: "CUTTER-18", kind: "damage", quantity: 5 });
    expect(reply.result?.isError).toBe(true);
    expect(text(reply)).toContain("Only 4 each of CUTTER-18 are on hand");
    expect(await onHand(sana.orgId, "CUTTER-18")).toBe(4);
  });

  it("records a shelf count as the difference, and nothing when it matches", async () => {
    const counted = await call(staffToken, "record_stock_movement", { sku: "MOP-PRO", kind: "count", quantity: 5 });
    expect(counted.result?.structuredContent).toMatchObject({ change: -2, on_hand: 5, status: "low" });
    const same = await call(staffToken, "record_stock_movement", { sku: "MOP-PRO", kind: "count", quantity: 5 });
    expect(same.result?.structuredContent).toMatchObject({ change: 0, on_hand: 5 });
    expect(text(same)).toContain("matches");
    const returned = await call(staffToken, "record_stock_movement", { sku: "MOP-PRO", kind: "return", quantity: 1 });
    expect(returned.result?.structuredContent).toMatchObject({ change: 1, on_hand: 6, status: "ok" });
  });

  it("does not take deliveries: those go through a purchase order", async () => {
    const reply = await call(staffToken, "record_stock_movement", { sku: "BOX-S", kind: "receipt", quantity: 5 });
    expect(reply.error ?? reply.result?.isError).toBeTruthy();
    expect(await onHand(sana.orgId, "BOX-S")).toBe(8);
  });
});

describe("catalog, suppliers and prices", () => {
  it("lists suppliers and finds one by a unique part of its name, asking when several match", async () => {
    const list = (await call(staffToken, "list_suppliers")).result?.structuredContent?.suppliers as { name: string; products: number; open_orders: number }[];
    expect(list.map((s) => s.name)).toEqual(["Indus Hardware Supply", "Khyber Office Mart", "Mehran Packaging", "Ravi Cleaning Products"]);
    expect(list.find((s) => s.name === "Khyber Office Mart")).toMatchObject({ products: 2, open_orders: 1 });
    const ravi = await call(staffToken, "get_supplier", { supplier: "cleaning" });
    expect(ravi.result?.structuredContent).toMatchObject({ name: "Ravi Cleaning Products", terms: expect.stringContaining("Net 7") });
    const several = await call(staffToken, "get_supplier", { supplier: "a" });
    expect(text(several)).toContain("More than one supplier matches");
  });

  it("lets only a manager add a supplier, a product and a price", async () => {
    const refused = await call(staffToken, "add_supplier", { name: "Quetta Traders" });
    expect(refused.result?.isError).toBe(true);
    expect(text(refused)).toContain("Only managers");

    expect((await call(sana.token, "add_supplier", { name: "Quetta Traders", email: "sales@quetta.pk", lead_time_days: 6 })).result?.isError).toBeFalsy();
    const dup = await call(sana.token, "add_supplier", { name: "quetta traders" });
    expect(text(dup)).toContain("already a supplier");

    const product = await call(sana.token, "add_product", { sku: "rope-10", name: "Nylon rope 10m", unit: "each", reorder_point: 5, reorder_qty: 20, supplier: "Quetta", unit_cost: 320, opening_stock: 12 });
    expect(product.result?.structuredContent).toMatchObject({ sku: "ROPE-10", on_hand: 12, status: "ok", supplier: "Quetta Traders", unit_cost: 320 });
    expect(text(await call(sana.token, "add_product", { sku: "ROPE-10", name: "Again", reorder_point: 1, reorder_qty: 1 }))).toContain("already in the catalog");

    // A second supplier for an existing product, made the preferred one.
    const price = await call(sana.token, "set_supplier_price", { supplier: "Quetta", sku: "GLOVE-L", unit_cost: 1100, preferred: true });
    expect(price.result?.structuredContent).toMatchObject({ supplier: "Quetta Traders", preferred: true, previous_cost: null, was_preferred: false });
    // The reply says what changed, so the model does not claim a change that did not happen.
    expect(text(price)).toContain("now charges PKR 1,100 for GLOVE-L Work gloves large (new to their catalog). It is now the preferred supplier.");
    const again = await call(sana.token, "set_supplier_price", { supplier: "Quetta", sku: "GLOVE-L", unit_cost: 1100, preferred: true });
    expect(text(again)).toContain("PKR 1,100 for GLOVE-L Work gloves large (unchanged). It was already the preferred supplier.");
    const glove = await call(sana.token, "get_product", { sku: "GLOVE-L" });
    expect((glove.result?.structuredContent?.suppliers as { supplier: string; preferred: boolean }[]).map((s) => [s.supplier, s.preferred])).toEqual([
      ["Quetta Traders", true],
      ["Indus Hardware Supply", false],
    ]);
  });

  it("changes a reorder rule, and the stock status follows it", async () => {
    expect(text(await call(staffToken, "set_reorder_rule", { sku: "WRAP-50", reorder_point: 20 }))).toContain("Only managers");
    const changed = await call(sana.token, "set_reorder_rule", { sku: "WRAP-50", reorder_point: 20 });
    expect(changed.result?.structuredContent).toMatchObject({ reorder_point: 20, reorder_qty: 20, status: "low" });
    expect(text(changed)).toContain("WRAP-50 now reorders at 20 (was 8), 20 at a time (unchanged)");
    const again = await call(sana.token, "set_reorder_rule", { sku: "WRAP-50", reorder_point: 20 });
    expect(text(again)).toContain("now reorders at 20 (unchanged)");
  });
});
