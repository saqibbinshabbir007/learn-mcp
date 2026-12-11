// Inventory tools: stock levels, products, stock movements and suppliers.
// Staff can read everything and record movements; managers (company admins)
// also change the catalog, reorder rules and supplier prices.
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "../tenant/context";
import type { TenantDb } from "../tenant/router";
import { widgetMeta } from "../ui/widgets";
import {
  MOVEMENT_KINDS,
  STOCK_FILTERS,
  addProduct,
  addSupplier,
  getProduct,
  getSupplier,
  inventoryKpis,
  listStock,
  listSuppliers,
  recordMovement,
  setReorderRule,
  setSupplierPrice,
} from "./inventory";
import { failure, fail, managersOnly, ok, was } from "./results";

const Sku = z
  .string()
  .trim()
  .min(2)
  .max(32)
  .regex(/^[A-Za-z0-9][A-Za-z0-9-]*$/, "A SKU is letters, digits and dashes, for example BOX-S")
  .describe("The product's SKU, for example BOX-S. list_stock shows them.");
const SupplierName = z.string().trim().min(1).max(120).describe("The supplier's name as list_suppliers shows it (any case; a unique part of it also works).");
const Note = z.string().trim().max(500);

const StockRow = z.object({
  sku: z.string(),
  name: z.string(),
  unit: z.string(),
  on_hand: z.number(),
  reorder_point: z.number(),
  reorder_qty: z.number(),
  on_order: z.number(),
  status: z.enum(["ok", "low", "out"]),
  supplier: z.string().nullable(),
  unit_cost: z.number().nullable(),
});

const ListStockOutput = z.object({
  filter: z.enum(STOCK_FILTERS),
  search: z.string().nullable(),
  rows: z.array(StockRow),
  next_cursor: z.string().nullable(),
  counts: z.object({ products: z.number(), low: z.number(), out: z.number() }),
  currency: z.string(),
});

const ProductOutput = StockRow.extend({
  suppliers: z.array(z.object({ supplier: z.string(), unit_cost: z.number(), preferred: z.boolean(), lead_time_days: z.number() })),
  recent_movements: z.array(z.object({ at: z.string(), kind: z.string(), quantity: z.number(), note: z.string().nullable(), po_id: z.string().nullable() })),
});

const MovementOutput = z.object({
  sku: z.string(),
  name: z.string(),
  kind: z.enum(MOVEMENT_KINDS),
  change: z.number(),
  on_hand: z.number(),
  status: z.enum(["ok", "low", "out"]),
  reorder_point: z.number(),
  reorder_qty: z.number(),
});

const SupplierSummary = z.object({
  name: z.string(),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  lead_time_days: z.number(),
  products: z.number(),
  open_orders: z.number(),
});

const KpisOutput = z.object({
  as_of: z.string(),
  currency: z.string(),
  stock_value: z.number(),
  products: z.number(),
  low_stock: z.number(),
  out_of_stock: z.number(),
  open_orders: z.number(),
  open_order_value: z.number(),
  overdue_orders: z.number(),
  awaiting_approval: z.number(),
  spend_this_month: z.number(),
  spend_last_month: z.number(),
  issued_by_week: z.array(z.object({ week: z.string(), units: z.number() })),
  top_issued: z.array(z.object({ sku: z.string(), name: z.string(), units: z.number() })),
});

const READ = { readOnlyHint: true, openWorldHint: false } as const;
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false } as const;

export function registerInventoryTools(server: McpServer, ctx: TenantContext, db: TenantDb, currency: () => Promise<string>): void {
  const isManager = ctx.role === "admin";

  server.registerTool(
    "list_stock",
    {
      title: "Stock levels",
      description:
        "Shows the company's stock: each product's quantity on hand, reorder point, quantity already on order, status (ok, low, out) and preferred supplier. " +
        "Use it for 'what's in stock', 'what's running low' (filter low) or 'what's out' (filter out), or to find a SKU by name. " +
        "Opens the stock table in clients that show apps. 25 rows a page; pass next_cursor back as cursor for the next page.",
      inputSchema: z.object({
        filter: z.enum(STOCK_FILTERS).default("all").describe("all products, low (at or below the reorder point, including out) or out (none on hand)."),
        search: z.string().trim().min(1).max(60).optional().describe("Part of a SKU or product name."),
        supplier: z.string().trim().min(1).max(120).optional().describe("Only products whose preferred supplier's name contains this."),
        cursor: z.string().max(40).optional().describe("next_cursor from the previous page."),
      }),
      outputSchema: ListStockOutput,
      annotations: READ,
      _meta: widgetMeta("stockTable"),
    },
    async ({ filter, search, supplier, cursor }) => {
      try {
        const page = await db.read((q) => listStock(q, ctx.orgId, { filter, search, supplier, after: cursor }));
        const shown = page.rows.map((r) => `${r.sku} ${r.name}: ${r.on_hand} ${r.unit}${r.status === "ok" ? "" : ` (${r.status})`}`).join("; ");
        const text =
          `${page.counts.products} products, ${page.counts.low} at or below their reorder point, ${page.counts.out} out of stock. ` +
          (page.rows.length ? `Showing ${page.rows.length}: ${shown}.` : "No products match.") +
          (page.next ? " More on the next page." : "");
        return ok(text, { filter, search: search ?? null, rows: page.rows, next_cursor: page.next, counts: page.counts, currency: await currency() });
      } catch (error) {
        return failure("list_stock", ctx.requestId, error);
      }
    },
  );

  server.registerTool(
    "get_product",
    {
      title: "Product details",
      description:
        "Shows one product by SKU: stock on hand, reorder rule, quantity on order, every supplier that sells it with their price and lead time, and its last 10 stock movements. " +
        "Use it before ordering or adjusting a product.",
      inputSchema: z.object({ sku: Sku }),
      outputSchema: ProductOutput,
      annotations: READ,
    },
    async ({ sku }) => {
      try {
        const p = await db.read((q) => getProduct(q, ctx.orgId, sku));
        const cur = await currency();
        const sellers = p.suppliers.map((s) => `${s.supplier} at ${cur} ${s.unit_cost.toLocaleString("en-US")}${s.preferred ? " (preferred)" : ""}`).join(", ") || "no supplier yet";
        return ok(
          `${p.sku} ${p.name}: ${p.on_hand} ${p.unit} on hand (${p.status}), reorder at ${p.reorder_point}, order ${p.reorder_qty} at a time, ${p.on_order} on order. Sold by ${sellers}.`,
          p,
        );
      } catch (error) {
        return failure("get_product", ctx.requestId, error);
      }
    },
  );

  server.registerTool(
    "record_stock_movement",
    {
      title: "Record a stock movement",
      description:
        "Records stock leaving or returning, or a shelf count. kind issue: taken out for use or sale; damage: written off; return: put back; " +
        "count: the quantity actually counted on the shelf (the difference is recorded). Deliveries are not recorded here: use receive_purchase_order. " +
        "Refuses to take out more than is on hand. Says when the product is now at or below its reorder point, so you can offer to reorder.",
      inputSchema: z.object({
        sku: Sku,
        kind: z.enum(MOVEMENT_KINDS),
        quantity: z.number().int().min(0).max(1_000_000).describe("How many. For count, the total counted on the shelf (0 allowed); otherwise at least 1."),
        note: Note.optional().describe("Why, for example 'issued to job 42' or 'water damage'."),
      }),
      outputSchema: MovementOutput,
      annotations: { ...WRITE, idempotentHint: false },
    },
    async ({ sku, kind, quantity, note }) => {
      if (kind !== "count" && quantity === 0) return fail("Give a quantity of at least 1. Use kind count to record a shelf count of 0.");
      try {
        const result = await db.write((q) => recordMovement(q, ctx.orgId, ctx.userId, { sku, kind, quantity, note }));
        const changed = result.change === 0 ? "The count matches the records; nothing changed." : `${result.change > 0 ? "+" : ""}${result.change} recorded.`;
        const warn =
          result.status === "ok"
            ? ""
            : ` ${result.sku} is now ${result.status === "out" ? "out of stock" : "at or below its reorder point"} (${result.on_hand} left, reorder point ${result.reorder_point}). Offer to reorder it with open_reorder_form.`;
        return ok(`${result.sku} ${result.name}: ${changed} ${result.on_hand} on hand.${warn}`, result);
      } catch (error) {
        return failure("record_stock_movement", ctx.requestId, error);
      }
    },
  );

  server.registerTool(
    "add_product",
    {
      title: "Add a product (managers)",
      description:
        "Adds a product to the catalog with its reorder rule, and optionally its supplier, that supplier's unit cost and the opening stock. Managers only; staff get a permission error, so do not retry.",
      inputSchema: z.object({
        sku: Sku,
        name: z.string().trim().min(1).max(120),
        unit: z.enum(["each", "box", "carton", "bag", "kg", "litre", "metre"]).default("each"),
        reorder_point: z.number().int().min(0).max(1_000_000).describe("Reorder when stock on hand falls to this or below."),
        reorder_qty: z.number().int().min(1).max(100_000).describe("How many to order each time."),
        supplier: SupplierName.optional(),
        unit_cost: z.number().min(0).max(10_000_000).optional().describe("What the supplier charges per unit, in the company's currency. Needed with supplier."),
        opening_stock: z.number().int().min(0).max(1_000_000).optional(),
      }),
      outputSchema: StockRow,
      annotations: { ...WRITE, idempotentHint: false },
    },
    async (input) => {
      if (!isManager) return managersOnly("add products");
      try {
        const row = await db.write((q) => addProduct(q, ctx.orgId, ctx.userId, input));
        return ok(`Added ${row.sku} ${row.name}: ${row.on_hand} ${row.unit} on hand, reorder at ${row.reorder_point}.`, row);
      } catch (error) {
        return failure("add_product", ctx.requestId, error);
      }
    },
  );

  server.registerTool(
    "set_reorder_rule",
    {
      title: "Change a reorder rule (managers)",
      description: "Changes a product's reorder point or reorder quantity. Fields left out keep their value. Managers only.",
      inputSchema: z.object({
        sku: Sku,
        reorder_point: z.number().int().min(0).max(1_000_000).optional(),
        reorder_qty: z.number().int().min(1).max(100_000).optional(),
      }),
      outputSchema: StockRow,
      annotations: { ...WRITE, idempotentHint: true },
    },
    async (input) => {
      if (!isManager) return managersOnly("change reorder rules");
      if (input.reorder_point === undefined && input.reorder_qty === undefined) return fail("Give a new reorder_point, reorder_qty or both.");
      try {
        const { row, before } = await db.write((q) => setReorderRule(q, ctx.orgId, input));
        return ok(
          `${row.sku} now reorders at ${row.reorder_point}${was(row.reorder_point, before.reorder_point)}, ` +
            `${row.reorder_qty} at a time${was(row.reorder_qty, before.reorder_qty)} (${row.on_hand} ${row.unit} on hand, ${row.status}).`,
          row,
        );
      } catch (error) {
        return failure("set_reorder_rule", ctx.requestId, error);
      }
    },
  );

  server.registerTool(
    "list_suppliers",
    {
      title: "Suppliers",
      description: "Lists the company's suppliers with contact details, lead time in days, how many products each sells and how many orders are open with each.",
      inputSchema: z.object({}),
      outputSchema: z.object({ suppliers: z.array(SupplierSummary) }),
      annotations: READ,
    },
    async () => {
      try {
        const suppliers = await db.read((q) => listSuppliers(q, ctx.orgId));
        const text = suppliers.map((s) => `${s.name} (${s.lead_time_days} days, ${s.products} products, ${s.open_orders} open orders)`).join("; ");
        return ok(suppliers.length ? `${suppliers.length} suppliers: ${text}.` : "No suppliers yet. A manager can add one with add_supplier.", { suppliers });
      } catch (error) {
        return failure("list_suppliers", ctx.requestId, error);
      }
    },
  );

  server.registerTool(
    "get_supplier",
    {
      title: "Supplier details",
      description: "Shows one supplier: contact details, lead time, their written terms (payment and delivery) and the products they sell with prices.",
      inputSchema: z.object({ supplier: SupplierName }),
      outputSchema: SupplierSummary.extend({ terms: z.string().nullable(), catalog: z.array(z.object({ sku: z.string(), name: z.string(), unit_cost: z.number() })) }),
      annotations: READ,
    },
    async ({ supplier }) => {
      try {
        const s = await db.read((q) => getSupplier(q, ctx.orgId, supplier));
        return ok(
          `${s.name}: ${s.email ?? "no email"}, lead time ${s.lead_time_days} days, ${s.catalog.length} products, ${s.open_orders} open orders. Terms: ${s.terms ?? "none recorded"}.`,
          s,
        );
      } catch (error) {
        return failure("get_supplier", ctx.requestId, error);
      }
    },
  );

  server.registerTool(
    "add_supplier",
    {
      title: "Add a supplier (managers)",
      description: "Adds a supplier with contact details, lead time and terms. Add their prices afterwards with set_supplier_price. Managers only.",
      inputSchema: z.object({
        name: z.string().trim().min(1).max(120),
        email: z.string().trim().email().max(254).optional(),
        phone: z.string().trim().max(40).optional(),
        lead_time_days: z.number().int().min(0).max(120).optional().describe("Usual days from order to delivery. Default 3."),
        terms: z.string().trim().max(2000).optional().describe("Payment and delivery terms, as the supplier states them."),
      }),
      outputSchema: SupplierSummary,
      annotations: { ...WRITE, idempotentHint: false },
    },
    async (input) => {
      if (!isManager) return managersOnly("add suppliers");
      try {
        const s = await db.write((q) => addSupplier(q, ctx.orgId, input));
        return ok(`Added supplier ${s.name}. Add what they charge with set_supplier_price.`, s);
      } catch (error) {
        return failure("add_supplier", ctx.requestId, error);
      }
    },
  );

  server.registerTool(
    "set_supplier_price",
    {
      title: "Set a supplier's price (managers)",
      description:
        "Sets what one supplier charges for one product, adding the product to their catalog if needed. preferred true also makes them the product's default supplier for reorders. Managers only.",
      inputSchema: z.object({
        supplier: SupplierName,
        sku: Sku,
        unit_cost: z.number().min(0).max(10_000_000).describe("Price per unit in the company's currency."),
        preferred: z.boolean().optional(),
      }),
      outputSchema: z.object({
        supplier: z.string(),
        sku: z.string(),
        name: z.string(),
        unit_cost: z.number(),
        previous_cost: z.number().nullable(),
        preferred: z.boolean(),
        was_preferred: z.boolean(),
      }),
      annotations: { ...WRITE, idempotentHint: true },
    },
    async (input) => {
      if (!isManager) return managersOnly("change supplier prices");
      try {
        const r = await db.write((q) => setSupplierPrice(q, ctx.orgId, input));
        const cur = await currency();
        const money = (n: number) => `${cur} ${n.toLocaleString("en-US")}`;
        const price = r.previous_cost === null ? " (new to their catalog)" : was(money(r.unit_cost), money(r.previous_cost));
        const preferred = r.preferred ? (r.was_preferred ? " It was already the preferred supplier." : " It is now the preferred supplier.") : "";
        return ok(`${r.supplier} now charges ${money(r.unit_cost)} for ${r.sku} ${r.name}${price}.${preferred}`, r);
      } catch (error) {
        return failure("set_supplier_price", ctx.requestId, error);
      }
    },
  );

  server.registerTool(
    "get_inventory_kpis",
    {
      title: "Inventory dashboard",
      description:
        "The stockroom at a glance: stock value, products low or out of stock, open and overdue purchase orders, orders waiting for approval, purchasing spend this month against last, " +
        "units issued per week for eight weeks and the most-issued products. Use it for 'how is the stockroom doing', 'dashboard' or 'overview'. " +
        "Opens the KPI dashboard in clients that show apps.",
      inputSchema: z.object({}),
      outputSchema: KpisOutput,
      annotations: READ,
      _meta: widgetMeta("kpiDashboard"),
    },
    async () => {
      try {
        const k = await db.read((q) => inventoryKpis(q, ctx.orgId));
        const cur = await currency();
        return ok(
          `Stock value ${cur} ${k.stock_value.toLocaleString("en-US")} across ${k.products} products; ${k.low_stock} low (${k.out_of_stock} out). ` +
            `${k.open_orders} open purchase order${k.open_orders === 1 ? "" : "s"} worth ${cur} ${k.open_order_value.toLocaleString("en-US")}, ${k.awaiting_approval} waiting for approval, ${k.overdue_orders} overdue. ` +
            `Spend this month ${cur} ${k.spend_this_month.toLocaleString("en-US")} (last month ${k.spend_last_month.toLocaleString("en-US")}), counting orders sent to suppliers in that month; orders waiting for approval are not spend yet.`,
          { ...k, currency: cur },
        );
      } catch (error) {
        return failure("get_inventory_kpis", ctx.requestId, error);
      }
    },
  );
}
