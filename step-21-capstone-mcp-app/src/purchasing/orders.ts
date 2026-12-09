// Purchase orders: create, read, decide, receive and cancel.
//
// The database is the record of where an order is. The approval Workflow
// (workflow.ts) drives it forward over days, but every change is an UPDATE
// guarded by the status it moves from, so a repeated step, a retried tool call
// or two people acting at once can never move an order twice.
import type { Queryable } from "../db/client";
import { InputProblem, normalizeSku, productsBySku, supplierByName } from "../inventory/inventory";

export const PO_STATUSES = ["pending_approval", "approved", "sent", "received", "rejected", "cancelled", "overdue"] as const;
export type PoStatus = (typeof PO_STATUSES)[number];
/** Orders still going ahead: they count as stock on order. */
export const OPEN_STATUSES: PoStatus[] = ["pending_approval", "approved", "sent", "overdue"];
/** At most this many lines on one order. */
export const MAX_PO_LINES = 25;

export type PoLine = { line_no: number; sku: string; name: string; unit: string; quantity: number; unit_cost: number; line_total: number; received_qty: number };
export type PurchaseOrder = {
  po_id: string;
  po_no: string;
  supplier: string;
  supplier_email: string | null;
  status: PoStatus;
  stage: string;
  note: string | null;
  created_by: string;
  approved_by: string | null;
  decision_note: string | null;
  reminders_sent: number;
  created_at: string;
  sent_at: string | null;
  received_at: string | null;
  lines: PoLine[];
  total: number;
  run_id: string;
};

/** The order number people see: PO- and the ID, padded. */
export const poNumber = (poId: string | number) => `PO-${String(poId).padStart(5, "0")}`;

/** Accepts "PO-00012", "po-12" or "12". */
export function parsePoId(text: string): string {
  const match = /^(?:PO-?)?0*(\d{1,12})$/i.exec(text.trim());
  if (!match) throw new InputProblem(`"${text}" is not a purchase order number. Use the number list_purchase_orders shows, for example PO-00012.`);
  return match[1]!;
}

export async function getPurchaseOrder(q: Queryable, orgId: string, poId: string, lock = false): Promise<PurchaseOrder | null> {
  const head = (
    await q.query<Omit<PurchaseOrder, "lines" | "total" | "po_no">>(
      `SELECT o.po_id::text AS po_id, s.name AS supplier, s.email AS supplier_email, o.status, o.stage, o.note, o.created_by,
              o.approved_by, o.decision_note, o.reminders_sent, o.run_id::text AS run_id,
              to_char(o.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS created_at,
              to_char(o.sent_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS sent_at,
              to_char(o.received_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS received_at
       FROM purchase_orders o JOIN suppliers s ON s.org_id = o.org_id AND s.supplier_id = o.supplier_id
       WHERE o.org_id = $1 AND o.po_id = $2${lock ? " FOR UPDATE OF o" : ""}`,
      [orgId, poId],
    )
  ).rows[0];
  if (!head) return null;
  const lines = (
    await q.query<PoLine>(
      `SELECT l.line_no, p.sku, p.name, p.unit, l.quantity, l.unit_cost::float8 AS unit_cost,
              (l.quantity * l.unit_cost)::float8 AS line_total, l.received_qty
       FROM purchase_order_lines l JOIN products p ON p.org_id = l.org_id AND p.product_id = l.product_id
       WHERE l.org_id = $1 AND l.po_id = $2 ORDER BY l.line_no`,
      [orgId, poId],
    )
  ).rows;
  const total = Math.round(lines.reduce((sum, line) => sum + line.line_total, 0) * 100) / 100;
  return { ...head, po_no: poNumber(head.po_id), lines, total };
}

/** The order, or an InputProblem the model can pass on. Row-level security makes another company's order look missing. */
export async function requirePurchaseOrder(q: Queryable, orgId: string, poId: string, lock = false): Promise<PurchaseOrder> {
  const po = await getPurchaseOrder(q, orgId, poId, lock);
  if (!po) throw new InputProblem(`There is no purchase order ${poNumber(poId)} in this company. See list_purchase_orders.`);
  return po;
}

export type PoSummary = { po_id: string; po_no: string; supplier: string; status: PoStatus; stage: string; created_at: string; lines: number; total: number };

export async function listPurchaseOrders(q: Queryable, orgId: string, filter: "open" | "all" | PoStatus, limit = 20): Promise<PoSummary[]> {
  const statuses = filter === "all" ? [...PO_STATUSES] : filter === "open" ? OPEN_STATUSES : [filter];
  return (
    await q.query<PoSummary>(
      `SELECT o.po_id::text AS po_id, 'PO-' || lpad(o.po_id::text, 5, '0') AS po_no, s.name AS supplier, o.status, o.stage,
              to_char(o.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS created_at,
              count(l.line_no)::integer AS lines, coalesce(sum(l.quantity * l.unit_cost), 0)::float8 AS total
       FROM purchase_orders o
       JOIN suppliers s ON s.org_id = o.org_id AND s.supplier_id = o.supplier_id
       LEFT JOIN purchase_order_lines l ON l.org_id = o.org_id AND l.po_id = o.po_id
       WHERE o.org_id = $1 AND o.status = ANY($2::text[])
       GROUP BY o.org_id, o.po_id, s.name ORDER BY o.created_at DESC, o.po_id DESC LIMIT $3`,
      [orgId, statuses, limit],
    )
  ).rows;
}

export type NewPurchaseOrder = { supplier: string; items: { sku: string; quantity: number }[]; note?: string };

/**
 * Creates an order waiting for approval. Prices come from what the supplier
 * charges (supplier_products), never from the input, so nobody can type a
 * cheaper price in. clientRef makes it safe to retry: an order already made
 * from the same draft or request is returned instead of a second one.
 */
export async function createPurchaseOrder(
  q: Queryable,
  orgId: string,
  userId: string,
  input: NewPurchaseOrder,
  clientRef?: string,
): Promise<{ po: PurchaseOrder; already_created: boolean }> {
  if (clientRef) {
    const existing = (await q.query<{ po_id: string }>("SELECT po_id::text AS po_id FROM purchase_orders WHERE org_id = $1 AND client_ref = $2", [orgId, clientRef])).rows[0];
    if (existing) return { po: (await getPurchaseOrder(q, orgId, existing.po_id))!, already_created: true };
  }
  if (input.items.length === 0) throw new InputProblem("A purchase order needs at least one product.");
  if (input.items.length > MAX_PO_LINES) throw new InputProblem(`A purchase order can have at most ${MAX_PO_LINES} products. Split it into two orders.`);
  // The same SKU twice becomes one line with the quantities added.
  const merged = new Map<string, number>();
  for (const item of input.items) merged.set(normalizeSku(item.sku), (merged.get(normalizeSku(item.sku)) ?? 0) + item.quantity);
  if ([...merged.values()].some((quantity) => quantity > 100_000)) throw new InputProblem("A line would order more than 100,000. Check the quantities with the user.");

  const supplier = await supplierByName(q, orgId, input.supplier);
  const products = await productsBySku(q, orgId, [...merged.keys()]);
  const costs = new Map(
    (
      await q.query<{ product_id: string; unit_cost: number }>(
        "SELECT product_id::text AS product_id, unit_cost::float8 AS unit_cost FROM supplier_products WHERE org_id = $1 AND supplier_id = $2 AND product_id = ANY($3::bigint[])",
        [orgId, supplier.supplier_id, [...products.values()].map((p) => p.product_id)],
      )
    ).rows.map((row) => [row.product_id, row.unit_cost]),
  );
  const notSold = [...products.values()].filter((p) => !costs.has(p.product_id)).map((p) => p.sku);
  if (notSold.length > 0) {
    throw new InputProblem(
      `${supplier.name} has no price for ${notSold.join(", ")}. Order those from another supplier (get_product shows who sells them), or a manager can add the price with set_supplier_price.`,
    );
  }

  const poId = (
    await q.query<{ po_id: string }>(
      "INSERT INTO purchase_orders (org_id, supplier_id, note, created_by, client_ref) VALUES ($1, $2, $3, $4, $5) RETURNING po_id::text AS po_id",
      [orgId, supplier.supplier_id, input.note ?? null, userId, clientRef ?? null],
    )
  ).rows[0]!.po_id;
  let lineNo = 0;
  for (const [sku, quantity] of merged) {
    const product = products.get(sku)!;
    lineNo++;
    await q.query(
      "INSERT INTO purchase_order_lines (org_id, po_id, line_no, product_id, quantity, unit_cost) VALUES ($1, $2, $3, $4, $5, $6)",
      [orgId, poId, lineNo, product.product_id, quantity, costs.get(product.product_id)],
    );
  }
  return { po: (await getPurchaseOrder(q, orgId, poId))!, already_created: false };
}

/**
 * A manager's decision. Only an order still waiting for approval can be
 * decided; anything else says where the order is now. Returns the order after.
 */
export async function decidePurchaseOrder(
  q: Queryable,
  orgId: string,
  poId: string,
  approverId: string,
  decision: "approve" | "reject",
  note?: string,
): Promise<PurchaseOrder> {
  const po = await requirePurchaseOrder(q, orgId, poId, true);
  if (po.status !== "pending_approval") throw new InputProblem(`${po.po_no} is ${po.status.replace("_", " ")}, not waiting for approval, so there is nothing to decide.`);
  const [status, stage] = decision === "approve" ? ["approved", "approved, being sent to the supplier"] : ["rejected", "rejected by a manager"];
  await q.query(
    `UPDATE purchase_orders SET status = $3, stage = $4, approved_by = $5, decision_note = $6, decided_at = now()
     WHERE org_id = $1 AND po_id = $2 AND status = 'pending_approval'`,
    [orgId, poId, status, stage, approverId, note ?? null],
  );
  return (await getPurchaseOrder(q, orgId, poId))!;
}

/**
 * Records a delivery. Each line is received once: the receipt movements have
 * a unique index on (order, product), so a retried call adds nothing twice.
 * Quantities left out are received in full.
 */
export async function receivePurchaseOrder(
  q: Queryable,
  orgId: string,
  userId: string,
  poId: string,
  received?: { sku: string; quantity: number }[],
): Promise<{ po: PurchaseOrder; already_received: boolean }> {
  const po = await requirePurchaseOrder(q, orgId, poId, true);
  if (po.status === "received") return { po, already_received: true };
  if (po.status !== "sent" && po.status !== "overdue") {
    throw new InputProblem(`${po.po_no} is ${po.status.replace("_", " ")}. Only an order that was sent to the supplier can be received.`);
  }
  const given = new Map((received ?? []).map((line) => [normalizeSku(line.sku), line.quantity]));
  const unknown = [...given.keys()].filter((sku) => !po.lines.some((line) => line.sku === sku));
  if (unknown.length > 0) throw new InputProblem(`${unknown.join(", ")} is not on ${po.po_no}. Its lines are ${po.lines.map((l) => l.sku).join(", ")}.`);
  for (const line of po.lines) {
    const quantity = given.get(line.sku) ?? line.quantity;
    if (quantity < 0 || quantity > line.quantity * 2) throw new InputProblem(`Received quantity for ${line.sku} must be between 0 and ${line.quantity * 2}.`);
    await q.query("UPDATE purchase_order_lines SET received_qty = $4 WHERE org_id = $1 AND po_id = $2 AND line_no = $3", [orgId, poId, line.line_no, quantity]);
    if (quantity > 0) {
      await q.query(
        `INSERT INTO stock_movements (org_id, product_id, quantity, kind, po_id, note, created_by)
         SELECT $1, product_id, $3, 'receipt', $2, $5, $4 FROM products WHERE org_id = $1 AND sku = $6
         ON CONFLICT (org_id, po_id, product_id) WHERE kind = 'receipt' DO NOTHING`,
        [orgId, poId, quantity, userId, `Received on ${poNumber(poId)}`, line.sku],
      );
    }
  }
  await q.query(
    `UPDATE purchase_orders SET status = 'received', stage = 'received', received_at = now()
     WHERE org_id = $1 AND po_id = $2 AND status IN ('sent', 'overdue')`,
    [orgId, poId],
  );
  return { po: (await getPurchaseOrder(q, orgId, poId))!, already_received: false };
}

/** Cancels an order that has not been received. Returns the order after, and its status before. */
export async function cancelPurchaseOrder(q: Queryable, orgId: string, poId: string, userId: string, reason?: string): Promise<{ po: PurchaseOrder; was: PoStatus }> {
  const po = await requirePurchaseOrder(q, orgId, poId, true);
  if (!OPEN_STATUSES.includes(po.status)) throw new InputProblem(`${po.po_no} is ${po.status.replace("_", " ")} and can no longer be cancelled.`);
  await q.query(
    `UPDATE purchase_orders SET status = 'cancelled', stage = $3, decision_note = coalesce($4, decision_note)
     WHERE org_id = $1 AND po_id = $2 AND status = ANY($5::text[])`,
    [orgId, poId, `cancelled by ${userId === po.created_by ? "the person who created it" : "a manager"}`, reason ?? null, OPEN_STATUSES],
  );
  return { po: (await getPurchaseOrder(q, orgId, poId))!, was: po.status };
}
