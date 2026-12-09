// The two events this server emits (step 15), and the outbox they are written to.
//
// Payloads are small and actionable: enough for a client to decide what to do
// next (open the order, start a report), never a customer's full personal
// data. A client reads more through the tools, where the usual checks apply.
import { z } from "zod";
import type { TenantContext } from "../tenant/context";
import type { Queryable } from "../sales/db";

export const EVENTS_EXTENSION = "io.modelcontextprotocol/events";

/**
 * order.created: an order was saved (create_order, submit_draft or a bulk import).
 * The customer appears by name only: no email, phone or address.
 */
export const OrderCreated = z.object({
  order_id: z.string(),
  order_no: z.string(),
  order_date: z.string(),
  customer_name: z.string(),
  total: z.number(),
});

/**
 * sales.threshold_reached: an order took the company's sales for a calendar
 * month to or past its monthly threshold (company setting
 * monthly_sales_threshold). Sent once per month and threshold amount.
 */
export const ThresholdReached = z.object({
  month: z.string().describe("YYYY-MM"),
  total: z.number().describe("The month's sales after the order that crossed the threshold."),
  threshold: z.number(),
  order_id: z.string().describe("The order that crossed it."),
});

/** Subscription arguments: the filters a client can set. Unknown keys are refused. */
export const OrderCreatedArgs = z.strictObject({
  min_total: z.number().min(0).optional().describe("Only orders at or above this total."),
});
export const ThresholdReachedArgs = z.strictObject({});

export const EVENT_NAMES = ["order.created", "sales.threshold_reached"] as const;
export type EventName = (typeof EVENT_NAMES)[number];

export const EVENT_TYPES = {
  "order.created": {
    description: "A new order was saved in this company. The payload names the order, its customer and total; read details with get_order.",
    payload: OrderCreated,
    args: OrderCreatedArgs,
  },
  "sales.threshold_reached": {
    description:
      "This company's sales for a month reached its monthly sales threshold. A good moment to build that month's report with generate_sales_report.",
    payload: ThresholdReached,
    args: ThresholdReachedArgs,
  },
} as const;

/** The descriptors events/list returns. Push is not offered (see NOTES.md); poll and webhook are. */
export function eventDescriptors() {
  return EVENT_NAMES.map((name) => ({
    name,
    description: EVENT_TYPES[name].description,
    delivery: ["poll", "webhook"],
    inputSchema: z.toJSONSchema(EVENT_TYPES[name].args),
    payloadSchema: z.toJSONSchema(EVENT_TYPES[name].payload),
  }));
}

/** One event as clients see it. */
export type EventOccurrence = { eventId: string; name: EventName; timestamp: string; data: Record<string, unknown> };

export type OutboxRow = { seq: string; event_id: string; name: EventName; data: Record<string, unknown>; created_at: string; user_id: string; request_id: string };

const OUTBOX_COLUMNS = `seq::text AS seq, event_id::text AS event_id, name, data, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at, user_id, request_id`;

// The caller already holds the company's order-number lock (placeOrder takes
// it first), so max + 1 cannot be handed out twice.
const INSERT_EVENT_SQL = `
  INSERT INTO event_outbox (org_id, seq, dedupe_key, name, data, user_id, request_id)
  SELECT $1, coalesce(max(seq), 0) + 1, $2, $3, $4::jsonb, $5, $6 FROM event_outbox WHERE org_id = $1
  ON CONFLICT (org_id, dedupe_key) DO NOTHING`;

// The month's sales including the order just inserted in this transaction.
const MONTH_TOTAL_SQL = `
  SELECT round(coalesce(sum(oi.quantity * oi.unit_price), 0), 2)::float8 AS total,
         coalesce((SELECT monthly_sales_threshold FROM company_settings WHERE org_id = $1), 1000000)::float8 AS threshold
  FROM orders o JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
  WHERE o.org_id = $1 AND o.order_date >= $2::date AND o.order_date < ($2::date + interval '1 month')`;

const LATEST_SEQ_SQL = `SELECT coalesce(max(seq), 0)::text AS seq FROM event_outbox WHERE org_id = $1`;

// Poll: events of one name after the cursor, oldest first. $4 is the optional min_total filter.
const POLL_SQL = `
  SELECT ${OUTBOX_COLUMNS} FROM event_outbox
  WHERE org_id = $1 AND name = $2 AND seq > $3::bigint
    AND ($4::numeric IS NULL OR (data->>'total')::numeric >= $4::numeric)
    AND ($5::int IS NULL OR created_at >= now() - make_interval(secs => $5::int))
  ORDER BY seq LIMIT $6`;

// list_recent_events: newest first, any name or one.
const RECENT_SQL = `
  SELECT ${OUTBOX_COLUMNS} FROM event_outbox
  WHERE org_id = $1 AND ($2::text IS NULL OR name = $2) AND ($3::bigint IS NULL OR seq > $3::bigint)
  ORDER BY seq DESC LIMIT $4`;

// The relay: unpublished events, locked so two relays never publish the same row at once.
const UNPUBLISHED_SQL = `
  SELECT ${OUTBOX_COLUMNS} FROM event_outbox
  WHERE org_id = $1 AND published_at IS NULL ORDER BY seq LIMIT $2 FOR UPDATE SKIP LOCKED`;
const MARK_PUBLISHED_SQL = `UPDATE event_outbox SET published_at = now() WHERE org_id = $1 AND seq = ANY($2::bigint[])`;

const SUBSCRIBERS_SQL = `
  SELECT sub_id, user_id, name FROM event_subscribers WHERE org_id = $1 AND name = ANY($2::text[]) AND expires_at > now()`;
const UPSERT_SUBSCRIBER_SQL = `
  INSERT INTO event_subscribers (org_id, sub_id, user_id, name, expires_at) VALUES ($1, $2, $3, $4, $5::timestamptz)
  ON CONFLICT (org_id, sub_id) DO UPDATE SET expires_at = excluded.expires_at`;
const DELETE_SUBSCRIBER_SQL = `DELETE FROM event_subscribers WHERE org_id = $1 AND sub_id = $2`;
const COUNT_USER_SUBS_SQL = `SELECT count(*)::int AS n FROM event_subscribers WHERE org_id = $1 AND user_id = $2 AND expires_at > now()`;

export const EVENT_SQL = {
  INSERT_EVENT_SQL,
  MONTH_TOTAL_SQL,
  LATEST_SEQ_SQL,
  POLL_SQL,
  RECENT_SQL,
  UNPUBLISHED_SQL,
  MARK_PUBLISHED_SQL,
  SUBSCRIBERS_SQL,
  UPSERT_SUBSCRIBER_SQL,
  DELETE_SUBSCRIBER_SQL,
  COUNT_USER_SUBS_SQL,
};

export function toOccurrence(row: OutboxRow): EventOccurrence {
  return { eventId: row.event_id, name: row.name, timestamp: row.created_at, data: row.data };
}

/**
 * Writes the events an order causes, inside the order's own transaction
 * (the transactional outbox). Called by placeOrder after the order and its
 * lines are inserted, while it still holds the company's order-number lock.
 */
export async function recordOrderEvents(
  db: Queryable,
  ctx: Pick<TenantContext, "orgId" | "userId" | "requestId">,
  order: { order_id: string; order_no: string; order_date: string; customer: string; total: number },
): Promise<void> {
  const insert = (key: string, name: EventName, data: Record<string, unknown>) =>
    db.query(INSERT_EVENT_SQL, [ctx.orgId, key, name, JSON.stringify(data), ctx.userId, ctx.requestId.slice(0, 100)]);

  const created: z.infer<typeof OrderCreated> = {
    order_id: order.order_id,
    order_no: order.order_no,
    order_date: order.order_date,
    customer_name: order.customer,
    total: order.total,
  };
  await insert(`order:${order.order_id}`, "order.created", created);

  const month = order.order_date.slice(0, 7);
  const { total, threshold } = (await db.query<{ total: number; threshold: number }>(MONTH_TOTAL_SQL, [ctx.orgId, `${month}-01`])).rows[0]!;
  const before = Math.round((total - order.total) * 100) / 100;
  if (before < threshold && total >= threshold) {
    const reached: z.infer<typeof ThresholdReached> = { month, total, threshold, order_id: order.order_id };
    // Keyed by month and amount: announced once, even if two orders cross it at the same moment.
    await insert(`threshold:${month}:${threshold}`, "sales.threshold_reached", reached);
  }
}
