// Creates one order in Neon: the logic behind create_order (step 6) and
// submit_draft (step 11). Everything is checked inside one transaction, so
// nothing is written unless the whole order is valid.
import { recordOrderEvents } from "../events/events";
import { kickRelay } from "../events/delivery";
import { tenantEnvelope, type TenantContext } from "../tenant/context";
import type { TenantDb } from "../tenant/router";
import {
  FIND_CUSTOMER_SQL,
  FIND_PRODUCTS_SQL,
  INSERT_ORDER_ITEMS_SQL,
  INSERT_ORDER_SQL,
  LOCK_ORDER_NUMBERS_SQL,
  NEXT_ORDER_NO_SQL,
  ORDER_BY_CLIENT_REF_SQL,
  SOME_CUSTOMERS_SQL,
  SOME_PRODUCTS_SQL,
} from "./orders";

/** A problem with the request itself: shown to the model as-is, so it can fix the call. */
export class InputProblem extends Error {}

export type OrderRequest = {
  customer_email: string;
  items: { product: string; quantity: number }[];
  order_date?: string;
};

export type PlacedOrder = {
  order_id: string;
  order_no: string;
  order_date: string;
  customer: string;
  items: { product: string; quantity: number; unit_price: number; line_total: number }[];
  total: number;
  /** True when this request had already been placed (same draft), and the existing order is returned. */
  already_placed?: boolean;
};

const today = () => new Date().toISOString().slice(0, 10);
const cents = (n: number) => Math.round(n * 100) / 100;

const ORDER_LINES_SQL = `
  SELECT p.name AS product, oi.quantity, oi.unit_price::float8 AS unit_price
  FROM order_items oi JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
  WHERE oi.org_id = $1 AND oi.order_id = $2::bigint ORDER BY p.name`;

export const PLACE_ORDER_SQL = { ORDER_LINES_SQL };

/**
 * Places the order. With a clientRef (a draft's ID), placing the same request
 * twice returns the first order: the lock below makes a second submit wait,
 * and then it finds the order the first one saved.
 */
export async function placeOrder(write: TenantDb["write"], ctx: TenantContext, request: OrderRequest, clientRef?: string): Promise<PlacedOrder> {
  const date = request.order_date ?? today();
  if (date > today()) throw new InputProblem(`The order date ${date} is in the future. Use today's date or an earlier one.`);
  const names = request.items.map((item) => item.product.toLowerCase());
  if (new Set(names).size !== names.length) throw new InputProblem("The same product appears twice. List each product once, with the total quantity.");

  const placed = await write(async (db): Promise<PlacedOrder> => {
    await db.query(LOCK_ORDER_NUMBERS_SQL, [ctx.orgId]);
    if (clientRef) {
      const existing = (await db.query<{ order_id: string; order_no: string; order_date: string; customer: string }>(ORDER_BY_CLIENT_REF_SQL, [ctx.orgId, clientRef])).rows[0];
      if (existing) {
        const lines = (await db.query<{ product: string; quantity: number; unit_price: number }>(ORDER_LINES_SQL, [ctx.orgId, existing.order_id])).rows.map((l) => ({
          ...l,
          line_total: cents(l.unit_price * l.quantity),
        }));
        return { ...existing, items: lines, total: cents(lines.reduce((sum, l) => sum + l.line_total, 0)), already_placed: true };
      }
    }

    const customer = (await db.query<{ customer_id: string; name: string }>(FIND_CUSTOMER_SQL, [ctx.orgId, request.customer_email])).rows[0];
    if (!customer) {
      const known = (await db.query<{ name: string; email: string }>(SOME_CUSTOMERS_SQL, [ctx.orgId])).rows;
      throw new InputProblem(
        `No customer has the email ${request.customer_email}. Customers: ${known.map((c) => `${c.name} <${c.email}>`).join(", ") || "none yet"}. Ask the user which one they mean.`,
      );
    }
    const products = (await db.query<{ product_id: string; name: string; list_price: number }>(FIND_PRODUCTS_SQL, [ctx.orgId, names])).rows;
    const byName = new Map(products.map((p) => [p.name.toLowerCase(), p]));
    const missing = request.items.filter((item) => !byName.has(item.product.toLowerCase())).map((item) => item.product);
    if (missing.length > 0) {
      const catalog = (await db.query<{ name: string }>(SOME_PRODUCTS_SQL, [ctx.orgId])).rows.map((p) => p.name);
      throw new InputProblem(`Not in the catalog: ${missing.join(", ")}. Products: ${catalog.join(", ") || "none yet"}.`);
    }

    const orderNo = (await db.query<{ order_no: string }>(NEXT_ORDER_NO_SQL, [ctx.orgId])).rows[0]!.order_no;
    const orderId = (await db.query<{ order_id: string }>(INSERT_ORDER_SQL, [ctx.orgId, orderNo, customer.customer_id, date, clientRef ?? null])).rows[0]!.order_id;
    const lines = request.items.map((item) => ({ product: byName.get(item.product.toLowerCase())!, quantity: item.quantity }));
    const inserted = await db.query<{ product_id: string; quantity: number; unit_price: number }>(INSERT_ORDER_ITEMS_SQL, [
      ctx.orgId,
      orderId,
      lines.map((line) => line.product.product_id),
      lines.map((line) => line.quantity),
    ]);
    if (inserted.rows.length !== lines.length) throw new Error("order_items insert count mismatch");

    const result = lines.map((line) => {
      const unitPrice = inserted.rows.find((row) => row.product_id === line.product.product_id)!.unit_price;
      return { product: line.product.name, quantity: line.quantity, unit_price: unitPrice, line_total: cents(unitPrice * line.quantity) };
    });
    const order = { order_id: orderId, order_no: orderNo, order_date: date, customer: customer.name, items: result, total: cents(result.reduce((sum, l) => sum + l.line_total, 0)) };
    // The transactional outbox (step 15): the events are saved with the order, or not at all.
    await recordOrderEvents(db, ctx, order);
    return order;
  });
  // After the commit: ask the relay to publish. An order placed earlier (a retried draft) has nothing new to send.
  if (!placed.already_placed) await kickRelay(tenantEnvelope(ctx));
  return placed;
}
