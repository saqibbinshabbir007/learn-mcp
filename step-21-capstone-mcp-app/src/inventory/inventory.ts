// Inventory data: products, stock levels, stock movements and suppliers.
//
// Every function takes a Queryable from the tenant router, which has already
// opened a transaction and set app.tenant_id, so row-level security limits
// every statement to the caller's company. The org_id parameter in each query
// is a second guard and lets Postgres use the (org_id, ...) indexes.
import type { Queryable } from "../db/client";

/** A problem with the input that the user can fix. Its message is safe to show and names what to change. */
export class InputProblem extends Error {
  override name = "InputProblem";
}

export type StockStatus = "ok" | "low" | "out";
export const STOCK_FILTERS = ["all", "low", "out"] as const;
export type StockFilter = (typeof STOCK_FILTERS)[number];
export const MOVEMENT_KINDS = ["issue", "damage", "return", "count"] as const;
export type MovementKind = (typeof MOVEMENT_KINDS)[number];

export type StockRow = {
  sku: string;
  name: string;
  unit: string;
  on_hand: number;
  reorder_point: number;
  reorder_qty: number;
  on_order: number;
  status: StockStatus;
  supplier: string | null;
  unit_cost: number | null;
};

/** Open orders: lines not yet received on an order that is still going ahead. */
const ON_ORDER_SQL = `
  SELECT l.product_id, sum(l.quantity - l.received_qty)::integer AS on_order
  FROM purchase_order_lines l
  JOIN purchase_orders o ON o.org_id = l.org_id AND o.po_id = l.po_id
  WHERE l.org_id = $1 AND o.status IN ('pending_approval', 'approved', 'sent', 'overdue')
  GROUP BY l.product_id`;

const STOCK_SQL = `
  WITH on_order AS (${ON_ORDER_SQL}),
  stock AS (
    SELECT p.sku, p.name, p.unit, s.on_hand, p.reorder_point, p.reorder_qty,
           coalesce(oo.on_order, 0) AS on_order,
           CASE WHEN s.on_hand <= 0 THEN 'out' WHEN s.on_hand <= p.reorder_point THEN 'low' ELSE 'ok' END AS status,
           sup.name AS supplier, sp.unit_cost::float8 AS unit_cost
    FROM products p
    JOIN stock_on_hand s ON s.org_id = p.org_id AND s.product_id = p.product_id
    LEFT JOIN on_order oo ON oo.product_id = p.product_id
    LEFT JOIN suppliers sup ON sup.org_id = p.org_id AND sup.supplier_id = p.preferred_supplier_id
    LEFT JOIN supplier_products sp ON sp.org_id = p.org_id AND sp.supplier_id = p.preferred_supplier_id AND sp.product_id = p.product_id
    WHERE p.org_id = $1
  )
  SELECT * FROM stock`;

/** Escapes LIKE wildcards, so a search for "50%" finds that text and not everything. */
function likePattern(text: string): string {
  return `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

export const STOCK_PAGE_SIZE = 25;

export async function listStock(
  q: Queryable,
  orgId: string,
  options: { filter: StockFilter; search?: string; supplier?: string; after?: string; limit?: number },
): Promise<{ rows: StockRow[]; next: string | null; counts: { products: number; low: number; out: number } }> {
  const limit = options.limit ?? STOCK_PAGE_SIZE;
  const rows = (
    await q.query<StockRow>(
      `${STOCK_SQL}
       WHERE ($2 = 'all' OR ($2 = 'low' AND status IN ('low', 'out')) OR ($2 = 'out' AND status = 'out'))
         AND ($3::text IS NULL OR sku ILIKE $3 OR name ILIKE $3)
         AND ($4::text IS NULL OR supplier ILIKE $4)
         AND sku > $5
       ORDER BY sku
       LIMIT $6`,
      [orgId, options.filter, options.search ? likePattern(options.search) : null, options.supplier ? likePattern(options.supplier) : null, options.after ?? "", limit + 1],
    )
  ).rows;
  const counts = (
    await q.query<{ products: number; low: number; out: number }>(
      `${STOCK_SQL.replace("SELECT * FROM stock", "")}
       SELECT count(*)::integer AS products,
              count(*) FILTER (WHERE status IN ('low', 'out'))::integer AS low,
              count(*) FILTER (WHERE status = 'out')::integer AS out
       FROM stock`,
      [orgId],
    )
  ).rows[0]!;
  const page = rows.slice(0, limit);
  return { rows: page, next: rows.length > limit ? page[page.length - 1]!.sku : null, counts };
}

/** Normalizes a SKU the way they are stored: upper case, no spaces. */
export function normalizeSku(sku: string): string {
  return sku.trim().toUpperCase();
}

type ProductRow = { product_id: string; sku: string; name: string; unit: string; reorder_point: number; reorder_qty: number; preferred_supplier_id: string | null };

/** The products with these SKUs, or an InputProblem naming the ones the catalog does not have. */
export async function productsBySku(q: Queryable, orgId: string, skus: string[], lock = false): Promise<Map<string, ProductRow>> {
  const wanted = [...new Set(skus.map(normalizeSku))];
  const rows = (
    await q.query<ProductRow>(
      `SELECT product_id::text AS product_id, sku, name, unit, reorder_point, reorder_qty, preferred_supplier_id::text AS preferred_supplier_id
       FROM products WHERE org_id = $1 AND sku = ANY($2::text[]) ORDER BY sku${lock ? " FOR UPDATE" : ""}`,
      [orgId, wanted],
    )
  ).rows;
  const found = new Map(rows.map((row) => [row.sku, row]));
  const missing = wanted.filter((sku) => !found.has(sku));
  if (missing.length > 0) {
    throw new InputProblem(`No product with SKU ${missing.join(", ")} in this company's catalog. Check the SKU with list_stock (search by name).`);
  }
  return found;
}

export type ProductDetail = StockRow & {
  suppliers: { supplier: string; unit_cost: number; preferred: boolean; lead_time_days: number }[];
  recent_movements: { at: string; kind: string; quantity: number; note: string | null; po_id: string | null }[];
};

export async function getProduct(q: Queryable, orgId: string, sku: string): Promise<ProductDetail> {
  const product = (await productsBySku(q, orgId, [sku])).get(normalizeSku(sku))!;
  const stock = (await q.query<StockRow>(`${STOCK_SQL} WHERE sku = $2`, [orgId, product.sku])).rows[0]!;
  const suppliers = (
    await q.query<ProductDetail["suppliers"][number]>(
      `SELECT s.name AS supplier, sp.unit_cost::float8 AS unit_cost, (s.supplier_id::text = $3) AS preferred, s.lead_time_days
       FROM supplier_products sp JOIN suppliers s ON s.org_id = sp.org_id AND s.supplier_id = sp.supplier_id
       WHERE sp.org_id = $1 AND sp.product_id = $2 ORDER BY preferred DESC, sp.unit_cost`,
      [orgId, product.product_id, product.preferred_supplier_id ?? ""],
    )
  ).rows;
  const recent_movements = (
    await q.query<ProductDetail["recent_movements"][number]>(
      `SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS at, kind, quantity, note, po_id::text AS po_id
       FROM stock_movements WHERE org_id = $1 AND product_id = $2 ORDER BY created_at DESC, movement_id DESC LIMIT 10`,
      [orgId, product.product_id],
    )
  ).rows;
  return { ...stock, suppliers, recent_movements };
}

export type MovementResult = { sku: string; name: string; kind: MovementKind; change: number; on_hand: number; status: StockStatus; reorder_point: number; reorder_qty: number };

/**
 * Records one stock movement. Issues and damage take stock away, returns add
 * it back, and a count records the difference between the counted quantity
 * and what the ledger says. The product row is locked first, so two
 * movements for the same product cannot both read the same stock level.
 */
export async function recordMovement(
  q: Queryable,
  orgId: string,
  userId: string,
  input: { sku: string; kind: MovementKind; quantity: number; note?: string },
): Promise<MovementResult> {
  const product = (await productsBySku(q, orgId, [input.sku], true)).get(normalizeSku(input.sku))!;
  const before = (await q.query<{ on_hand: number }>("SELECT on_hand FROM stock_on_hand WHERE org_id = $1 AND product_id = $2", [orgId, product.product_id])).rows[0]!.on_hand;
  let change: number;
  if (input.kind === "count") change = input.quantity - before;
  else if (input.kind === "return") change = input.quantity;
  else change = -input.quantity;
  if (input.kind !== "count" && before + change < 0) {
    throw new InputProblem(`Only ${before} ${product.unit} of ${product.sku} are on hand, so ${input.quantity} cannot be taken out. If the shelf count is different, record a count instead.`);
  }
  if (change !== 0) {
    await q.query(
      "INSERT INTO stock_movements (org_id, product_id, quantity, kind, note, created_by) VALUES ($1, $2, $3, $4, $5, $6)",
      [orgId, product.product_id, change, input.kind, input.note ?? null, userId],
    );
  }
  const on_hand = before + change;
  const status: StockStatus = on_hand <= 0 ? "out" : on_hand <= product.reorder_point ? "low" : "ok";
  return { sku: product.sku, name: product.name, kind: input.kind, change, on_hand, status, reorder_point: product.reorder_point, reorder_qty: product.reorder_qty };
}

type SupplierRow = { supplier_id: string; name: string };

/**
 * One supplier by name: an exact match (any case) first, else the only name
 * containing the text. Several matches is a question for the user, not a guess.
 */
export async function supplierByName(q: Queryable, orgId: string, name: string): Promise<SupplierRow> {
  const exact = (await q.query<SupplierRow>("SELECT supplier_id::text AS supplier_id, name FROM suppliers WHERE org_id = $1 AND lower(name) = lower($2)", [orgId, name.trim()])).rows;
  if (exact.length === 1) return exact[0]!;
  const partial = (await q.query<SupplierRow>("SELECT supplier_id::text AS supplier_id, name FROM suppliers WHERE org_id = $1 AND name ILIKE $2 ORDER BY name LIMIT 6", [orgId, likePattern(name.trim())])).rows;
  if (partial.length === 1) return partial[0]!;
  if (partial.length > 1) throw new InputProblem(`More than one supplier matches "${name}": ${partial.map((s) => s.name).join(", ")}. Ask the user which one.`);
  throw new InputProblem(`No supplier called "${name}" in this company. See list_suppliers for the names.`);
}

export type SupplierSummary = { name: string; email: string | null; phone: string | null; lead_time_days: number; products: number; open_orders: number };

export async function listSuppliers(q: Queryable, orgId: string): Promise<SupplierSummary[]> {
  return (
    await q.query<SupplierSummary>(
      `SELECT s.name, s.email, s.phone, s.lead_time_days,
              (SELECT count(*) FROM supplier_products sp WHERE sp.org_id = s.org_id AND sp.supplier_id = s.supplier_id)::integer AS products,
              (SELECT count(*) FROM purchase_orders o WHERE o.org_id = s.org_id AND o.supplier_id = s.supplier_id
                 AND o.status IN ('pending_approval', 'approved', 'sent', 'overdue'))::integer AS open_orders
       FROM suppliers s WHERE s.org_id = $1 ORDER BY s.name LIMIT 100`,
      [orgId],
    )
  ).rows;
}

export type SupplierDetail = SupplierSummary & { terms: string | null; catalog: { sku: string; name: string; unit_cost: number }[] };

export async function getSupplier(q: Queryable, orgId: string, name: string): Promise<SupplierDetail> {
  const found = await supplierByName(q, orgId, name);
  const summary = (await listSuppliers(q, orgId)).find((s) => s.name === found.name)!;
  const terms = (await q.query<{ terms: string | null }>("SELECT terms FROM suppliers WHERE org_id = $1 AND supplier_id = $2", [orgId, found.supplier_id])).rows[0]!.terms;
  const catalog = (
    await q.query<SupplierDetail["catalog"][number]>(
      `SELECT p.sku, p.name, sp.unit_cost::float8 AS unit_cost FROM supplier_products sp
       JOIN products p ON p.org_id = sp.org_id AND p.product_id = sp.product_id
       WHERE sp.org_id = $1 AND sp.supplier_id = $2 ORDER BY p.sku LIMIT 100`,
      [orgId, found.supplier_id],
    )
  ).rows;
  return { ...summary, terms, catalog };
}

export async function addSupplier(
  q: Queryable,
  orgId: string,
  input: { name: string; email?: string; phone?: string; lead_time_days?: number; terms?: string },
): Promise<SupplierSummary> {
  const taken = (await q.query("SELECT 1 FROM suppliers WHERE org_id = $1 AND lower(name) = lower($2)", [orgId, input.name])).rows.length > 0;
  if (taken) throw new InputProblem(`There is already a supplier called "${input.name}".`);
  await q.query(
    "INSERT INTO suppliers (org_id, name, email, phone, lead_time_days, terms) VALUES ($1, $2, $3, $4, $5, $6)",
    [orgId, input.name, input.email ?? null, input.phone ?? null, input.lead_time_days ?? 3, input.terms ?? null],
  );
  return { name: input.name, email: input.email ?? null, phone: input.phone ?? null, lead_time_days: input.lead_time_days ?? 3, products: 0, open_orders: 0 };
}

/** Sets what one supplier charges for one product. Upserts, so it is safe to repeat. */
export async function setSupplierPrice(q: Queryable, orgId: string, input: { supplier: string; sku: string; unit_cost: number; preferred?: boolean }) {
  const supplier = await supplierByName(q, orgId, input.supplier);
  const product = (await productsBySku(q, orgId, [input.sku])).get(normalizeSku(input.sku))!;
  const before = (
    await q.query<{ unit_cost: number }>("SELECT unit_cost::float8 AS unit_cost FROM supplier_products WHERE org_id = $1 AND supplier_id = $2 AND product_id = $3", [
      orgId,
      supplier.supplier_id,
      product.product_id,
    ])
  ).rows[0];
  const wasPreferred = product.preferred_supplier_id === supplier.supplier_id;
  await q.query(
    `INSERT INTO supplier_products (org_id, supplier_id, product_id, unit_cost) VALUES ($1, $2, $3, $4)
     ON CONFLICT (org_id, supplier_id, product_id) DO UPDATE SET unit_cost = EXCLUDED.unit_cost`,
    [orgId, supplier.supplier_id, product.product_id, input.unit_cost],
  );
  if (input.preferred) await q.query("UPDATE products SET preferred_supplier_id = $3 WHERE org_id = $1 AND product_id = $2", [orgId, product.product_id, supplier.supplier_id]);
  return {
    supplier: supplier.name,
    sku: product.sku,
    name: product.name,
    unit_cost: input.unit_cost,
    previous_cost: before?.unit_cost ?? null,
    preferred: input.preferred || wasPreferred,
    was_preferred: wasPreferred,
  };
}

export async function addProduct(
  q: Queryable,
  orgId: string,
  userId: string,
  input: { sku: string; name: string; unit: string; reorder_point: number; reorder_qty: number; supplier?: string; unit_cost?: number; opening_stock?: number },
): Promise<StockRow> {
  const sku = normalizeSku(input.sku);
  const taken = (await q.query("SELECT 1 FROM products WHERE org_id = $1 AND sku = $2", [orgId, sku])).rows.length > 0;
  if (taken) throw new InputProblem(`SKU ${sku} is already in the catalog. Use set_reorder_rule to change it.`);
  const supplier = input.supplier ? await supplierByName(q, orgId, input.supplier) : null;
  if (supplier && input.unit_cost === undefined) throw new InputProblem(`Give the unit cost ${supplier.name} charges, or leave the supplier out and add it later with set_supplier_price.`);
  const productId = (
    await q.query<{ id: string }>(
      `INSERT INTO products (org_id, sku, name, unit, reorder_point, reorder_qty, preferred_supplier_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING product_id::text AS id`,
      [orgId, sku, input.name, input.unit, input.reorder_point, input.reorder_qty, supplier?.supplier_id ?? null],
    )
  ).rows[0]!.id;
  if (supplier) await q.query("INSERT INTO supplier_products (org_id, supplier_id, product_id, unit_cost) VALUES ($1, $2, $3, $4)", [orgId, supplier.supplier_id, productId, input.unit_cost]);
  if (input.opening_stock) {
    await q.query("INSERT INTO stock_movements (org_id, product_id, quantity, kind, note, created_by) VALUES ($1, $2, $3, 'opening', 'Opening stock', $4)", [orgId, productId, input.opening_stock, userId]);
  }
  return (await q.query<StockRow>(`${STOCK_SQL} WHERE sku = $2`, [orgId, sku])).rows[0]!;
}

/** Changes a reorder rule and returns the new stock row with the rule as it was before. */
export async function setReorderRule(
  q: Queryable,
  orgId: string,
  input: { sku: string; reorder_point?: number; reorder_qty?: number },
): Promise<{ row: StockRow; before: { reorder_point: number; reorder_qty: number } }> {
  const sku = normalizeSku(input.sku);
  const product = (await productsBySku(q, orgId, [sku])).get(sku)!;
  await q.query(
    "UPDATE products SET reorder_point = coalesce($3, reorder_point), reorder_qty = coalesce($4, reorder_qty) WHERE org_id = $1 AND sku = $2",
    [orgId, sku, input.reorder_point ?? null, input.reorder_qty ?? null],
  );
  const row = (await q.query<StockRow>(`${STOCK_SQL} WHERE sku = $2`, [orgId, sku])).rows[0]!;
  return { row, before: { reorder_point: product.reorder_point, reorder_qty: product.reorder_qty } };
}

export type ReorderSuggestion = {
  supplier: string;
  lead_time_days: number;
  lines: { sku: string; name: string; unit: string; on_hand: number; on_order: number; reorder_point: number; quantity: number; unit_cost: number }[];
  total: number;
};

/**
 * What to order now: every product at or below its reorder point, less what
 * is already on order, grouped by its preferred supplier. A product with no
 * preferred supplier is listed apart, because there is nobody to order from.
 */
export async function suggestReorders(q: Queryable, orgId: string): Promise<{ groups: ReorderSuggestion[]; no_supplier: string[] }> {
  const rows = (
    await q.query<StockRow & { lead_time_days: number | null }>(
      `${STOCK_SQL.replace("SELECT * FROM stock", "")}
       SELECT st.*, sup.lead_time_days FROM stock st LEFT JOIN suppliers sup ON sup.org_id = $1 AND sup.name = st.supplier
       WHERE st.status IN ('low', 'out') ORDER BY st.supplier NULLS LAST, st.sku`,
      [orgId],
    )
  ).rows;
  const groups = new Map<string, ReorderSuggestion>();
  const no_supplier: string[] = [];
  for (const row of rows) {
    // Enough to get back above the reorder point, at least one reorder quantity.
    const short = row.reorder_point - row.on_hand - row.on_order;
    if (short < 0) continue;
    const quantity = Math.max(row.reorder_qty, short + 1);
    if (!row.supplier || row.unit_cost === null) {
      no_supplier.push(row.sku);
      continue;
    }
    const group = groups.get(row.supplier) ?? { supplier: row.supplier, lead_time_days: row.lead_time_days ?? 0, lines: [], total: 0 };
    group.lines.push({ sku: row.sku, name: row.name, unit: row.unit, on_hand: row.on_hand, on_order: row.on_order, reorder_point: row.reorder_point, quantity, unit_cost: row.unit_cost });
    group.total = Math.round((group.total + quantity * row.unit_cost) * 100) / 100;
    groups.set(row.supplier, group);
  }
  return { groups: [...groups.values()], no_supplier };
}

export type InventoryKpis = {
  as_of: string;
  stock_value: number;
  products: number;
  low_stock: number;
  out_of_stock: number;
  open_orders: number;
  open_order_value: number;
  overdue_orders: number;
  awaiting_approval: number;
  spend_this_month: number;
  spend_last_month: number;
  issued_by_week: { week: string; units: number }[];
  top_issued: { sku: string; name: string; units: number }[];
};

/** The dashboard's numbers, in one read-only transaction. */
export async function inventoryKpis(q: Queryable, orgId: string): Promise<InventoryKpis> {
  const stock = (
    await q.query<{ stock_value: number; products: number; low_stock: number; out_of_stock: number }>(
      `${STOCK_SQL.replace("SELECT * FROM stock", "")}
       SELECT coalesce(sum(greatest(on_hand, 0) * coalesce(unit_cost, 0)), 0)::float8 AS stock_value,
              count(*)::integer AS products,
              count(*) FILTER (WHERE status IN ('low', 'out'))::integer AS low_stock,
              count(*) FILTER (WHERE status = 'out')::integer AS out_of_stock
       FROM stock`,
      [orgId],
    )
  ).rows[0]!;
  const orders = (
    await q.query<{ open_orders: number; open_order_value: number; overdue_orders: number; awaiting_approval: number; spend_this_month: number; spend_last_month: number }>(
      `WITH totals AS (
         SELECT o.po_id, o.status, o.sent_at, sum(l.quantity * l.unit_cost) AS total
         FROM purchase_orders o JOIN purchase_order_lines l ON l.org_id = o.org_id AND l.po_id = o.po_id
         WHERE o.org_id = $1 GROUP BY o.po_id, o.status, o.sent_at)
       SELECT count(*) FILTER (WHERE status IN ('pending_approval', 'approved', 'sent', 'overdue'))::integer AS open_orders,
              coalesce(sum(total) FILTER (WHERE status IN ('pending_approval', 'approved', 'sent', 'overdue')), 0)::float8 AS open_order_value,
              count(*) FILTER (WHERE status = 'overdue')::integer AS overdue_orders,
              count(*) FILTER (WHERE status = 'pending_approval')::integer AS awaiting_approval,
              coalesce(sum(total) FILTER (WHERE status IN ('sent', 'overdue', 'received') AND sent_at >= date_trunc('month', now())), 0)::float8 AS spend_this_month,
              coalesce(sum(total) FILTER (WHERE status IN ('sent', 'overdue', 'received') AND sent_at >= date_trunc('month', now()) - interval '1 month'
                                          AND sent_at < date_trunc('month', now())), 0)::float8 AS spend_last_month
       FROM totals`,
      [orgId],
    )
  ).rows[0]!;
  const issued_by_week = (
    await q.query<{ week: string; units: number }>(
      `SELECT to_char(w.week, 'YYYY-MM-DD') AS week, coalesce(sum(-m.quantity), 0)::integer AS units
       FROM generate_series(date_trunc('week', now()) - interval '7 weeks', date_trunc('week', now()), interval '1 week') AS w(week)
       LEFT JOIN stock_movements m ON m.org_id = $1 AND m.kind = 'issue' AND m.created_at >= w.week AND m.created_at < w.week + interval '1 week'
       GROUP BY w.week ORDER BY w.week`,
      [orgId],
    )
  ).rows;
  const top_issued = (
    await q.query<{ sku: string; name: string; units: number }>(
      `SELECT p.sku, p.name, sum(-m.quantity)::integer AS units FROM stock_movements m
       JOIN products p ON p.org_id = m.org_id AND p.product_id = m.product_id
       WHERE m.org_id = $1 AND m.kind = 'issue' AND m.created_at >= now() - interval '30 days'
       GROUP BY p.sku, p.name ORDER BY units DESC, p.sku LIMIT 5`,
      [orgId],
    )
  ).rows;
  return { as_of: new Date().toISOString().slice(0, 10), ...stock, ...orders, issued_by_week, top_issued };
}
