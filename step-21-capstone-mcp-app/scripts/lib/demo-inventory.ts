// Demo inventory for a sample company: suppliers, products with reorder rules,
// supplier prices, opening stock, a few weeks of issues, one received purchase
// order and one waiting for delivery. Used by the tests (two sample companies)
// and by npm run db:seed for a real company signed in from Claude or ChatGPT.
//
// Runs as the owner role inside one transaction with the company set, so the
// rows go through the same row-level security policies as the Worker's.
import type pg from "pg";

type Client = Pick<pg.Client, "query">;

/** Two sample companies. The second one's names carry a marker, so a test can spot a leak at a glance. */
export const DEMO_COMPANIES = {
  karachi: { label: "", city: "Karachi" },
  lahore: { label: " [other company]", city: "Lahore" },
} as const;

const SUPPLIERS = [
  { key: "mehran", name: "Mehran Packaging", email: "orders@mehranpack.pk", lead: 3, terms: "Net 30. Free delivery above PKR 50,000." },
  { key: "indus", name: "Indus Hardware Supply", email: "sales@indushardware.pk", lead: 5, terms: "Advance payment for first order, then Net 15." },
  { key: "ravi", name: "Ravi Cleaning Products", email: "trade@ravicleaning.pk", lead: 2, terms: "Net 7. Returns of sealed cartons within 14 days." },
  { key: "khyber", name: "Khyber Office Mart", email: "b2b@khyberoffice.pk", lead: 4, terms: "Net 30. Prices fixed until 31 March." },
] as const;

// sku, name, unit, reorder point, reorder qty, supplier, unit cost, opening stock, issued over the last weeks
const PRODUCTS = [
  ["BOX-S", "Shipping box small", "carton", 20, 50, "mehran", 950, 60, 52],
  ["BOX-L", "Shipping box large", "carton", 15, 40, "mehran", 1450, 40, 22],
  ["TAPE-48", "Packing tape 48mm", "box", 10, 30, "mehran", 1800, 25, 25],
  ["WRAP-50", "Stretch wrap 50cm", "box", 8, 20, "mehran", 2600, 18, 6],
  ["SCREW-35", "Wood screws 3.5x35", "box", 12, 40, "indus", 650, 30, 21],
  ["GLOVE-L", "Work gloves large", "box", 10, 25, "indus", 1200, 12, 4],
  ["CUTTER-18", "Box cutter 18mm", "each", 6, 20, "indus", 280, 4, 0],
  ["BLEACH-5", "Bleach 5 litre", "carton", 10, 30, "ravi", 2100, 35, 14],
  ["SOAP-HW", "Hand wash 500ml", "carton", 8, 24, "ravi", 3200, 20, 13],
  ["MOP-PRO", "Mop head professional", "each", 5, 15, "ravi", 450, 9, 2],
  ["A4-80", "A4 paper 80gsm", "carton", 10, 25, "khyber", 5400, 22, 9],
  ["PEN-BLUE", "Ballpoint pen blue", "box", 6, 20, "khyber", 380, 3, 3],
] as const;

export async function seedDemoInventory(client: Client, orgId: string, company: keyof typeof DEMO_COMPANIES = "karachi"): Promise<number> {
  const { label } = DEMO_COMPANIES[company];
  let rows = 0;
  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const supplierIds: Record<string, string> = {};
    for (const s of SUPPLIERS) {
      const id = (await client.query<{ id: string }>(
        "INSERT INTO suppliers (org_id, name, email, lead_time_days, terms) VALUES ($1, $2, $3, $4, $5) RETURNING supplier_id::text AS id",
        [orgId, `${s.name}${label}`, s.email, s.lead, s.terms],
      )).rows[0]!.id;
      supplierIds[s.key] = id;
      rows++;
    }
    const productIds: Record<string, string> = {};
    for (const [sku, name, unit, point, qty, supplier, cost, opening, issued] of PRODUCTS) {
      const id = (await client.query<{ id: string }>(
        `INSERT INTO products (org_id, sku, name, unit, reorder_point, reorder_qty, preferred_supplier_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING product_id::text AS id`,
        [orgId, sku, `${name}${label}`, unit, point, qty, supplierIds[supplier]],
      )).rows[0]!.id;
      productIds[sku] = id;
      await client.query("INSERT INTO supplier_products (org_id, supplier_id, product_id, unit_cost) VALUES ($1, $2, $3, $4)", [orgId, supplierIds[supplier], id, cost]);
      await client.query(
        "INSERT INTO stock_movements (org_id, product_id, quantity, kind, note, created_by, created_at) VALUES ($1, $2, $3, 'opening', 'Opening count', 'seed', now() - interval '40 days')",
        [orgId, id, opening],
      );
      // Issues spread over the last four weeks, so the dashboard has a trend.
      for (let week = 0; week < 4 && issued > 0; week++) {
        const amount = Math.floor(issued / 4) + (week < issued % 4 ? 1 : 0);
        if (amount === 0) continue;
        await client.query(
          "INSERT INTO stock_movements (org_id, product_id, quantity, kind, created_by, created_at) VALUES ($1, $2, $3, 'issue', 'seed', now() - make_interval(days => $4))",
          [orgId, id, -amount, 3 + week * 7],
        );
      }
      rows += 3;
    }
    // A received order from Ravi, three weeks ago.
    const received = (await client.query<{ id: string }>(
      `INSERT INTO purchase_orders (org_id, supplier_id, status, stage, created_by, approved_by, created_at, decided_at, sent_at, received_at)
       VALUES ($1, $2, 'received', 'received', 'seed', 'seed', now() - interval '25 days', now() - interval '25 days', now() - interval '25 days', now() - interval '22 days')
       RETURNING po_id::text AS id`,
      [orgId, supplierIds.ravi],
    )).rows[0]!.id;
    await client.query("INSERT INTO purchase_order_lines (org_id, po_id, line_no, product_id, quantity, unit_cost, received_qty) VALUES ($1, $2, 1, $3, 10, 2100, 10)", [orgId, received, productIds["BLEACH-5"]]);
    await client.query(
      "INSERT INTO stock_movements (org_id, product_id, quantity, kind, po_id, created_by, created_at) VALUES ($1, $2, 10, 'receipt', $3, 'seed', now() - interval '22 days')",
      [orgId, productIds["BLEACH-5"], received],
    );
    // An order sent to Khyber, still waiting for delivery.
    const waiting = (await client.query<{ id: string }>(
      `INSERT INTO purchase_orders (org_id, supplier_id, status, stage, note, created_by, approved_by, created_at, decided_at, sent_at)
       VALUES ($1, $2, 'sent', 'waiting for delivery', 'Deliver to the back gate.', 'seed', 'seed', now() - interval '2 days', now() - interval '2 days', now() - interval '2 days')
       RETURNING po_id::text AS id`,
      [orgId, supplierIds.khyber],
    )).rows[0]!.id;
    await client.query("INSERT INTO purchase_order_lines (org_id, po_id, line_no, product_id, quantity, unit_cost) VALUES ($1, $2, 1, $3, 25, 5400)", [orgId, waiting, productIds["A4-80"]]);
    rows += 5;
    await client.query("COMMIT");
    return rows;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
}
