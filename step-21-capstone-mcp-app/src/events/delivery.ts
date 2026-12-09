// Publishing events from the outbox, and delivering them to webhooks (step 15).
//
// 1. placeOrder writes the events in the order's transaction (events.ts).
// 2. After the commit it puts a "relay" message on the events queue. If that
//    send fails, nothing is lost: the cron trigger relays every company's
//    unpublished events every five minutes.
// 3. The relay reads the company's unpublished events under row-level
//    security, finds that company's subscribers, queues one "deliver" message
//    per event and subscriber, and marks the events published.
// 4. A deliver message re-checks the subscriber is still a member, claims the
//    event in the subscriber's UserState object (a copy is skipped there),
//    checks the URL again and sends one signed POST. A failure is retried by
//    the queue, and after the retries it goes to the dead-letter queue.
//
// A slow webhook only slows its own deliver message: create_order has
// already returned before any of this runs.
import { span } from "../observability/trace";
import { env } from "cloudflare:workers";
import { currentRole } from "../auth/identity";
import type { UserState } from "../state/user-state";
import type { DeliveryEvent } from "../state/user-state";
import { userStateFor } from "../state/stub";
import type { TenantContext, TenantEnvelope } from "../tenant/context";
import { resolvePlacement, tenantDb } from "../tenant/router";
import { EVENT_SQL, toOccurrence, type OutboxRow } from "./events";
import { checkWebhookUrl, postSigned } from "./webhook";

export type RelayMessage = { kind: "relay"; envelope: TenantEnvelope };
/** One event for one subscriber. The envelope is the subscriber's: the company and user it is delivered to. */
export type DeliverMessage = { kind: "deliver"; envelope: TenantEnvelope; subId: string; event: DeliveryEvent };
export type EventMessage = RelayMessage | DeliverMessage;

type EventsEnv = {
  DB: D1Database;
  HYPERDRIVE: Hyperdrive;
  CACHE: KVNamespace;
  EVENTS: Queue<EventMessage>;
  USER_STATE: DurableObjectNamespace<UserState>;
} & Record<string, unknown>;

/** The relay works with no person behind it, under its own service identity, in one company. */
export const RELAY_USER = "service:event-relay";
const RELAY_BATCH = 100;

async function serviceDb(e: EventsEnv, orgId: string, requestId: string) {
  const placement = await resolvePlacement(e as never, orgId);
  const ctx: TenantContext = { orgId, userId: RELAY_USER, role: "member", clientId: "service:event-relay", tier: placement.tier, requestId };
  return tenantDb(e as never, ctx, placement);
}

/** Called after an order commits. Best effort: the cron relay catches anything this misses. */
export async function kickRelay(envelope: TenantEnvelope, e: EventsEnv = env as unknown as EventsEnv): Promise<void> {
  try {
    await span("queue.send", { "stockroom.queue": "events", "stockroom.kind": "relay", "stockroom.org_id": envelope.orgId }, () => e.EVENTS.send({ kind: "relay", envelope }));
  } catch (error) {
    console.error(JSON.stringify({ event: "relay_kick_failed", orgId: envelope.orgId, requestId: envelope.requestId, kind: (error as Error)?.name }));
  }
}

/** Publishes one company's unpublished events: one deliver message per event and subscriber. Returns how many events. */
export async function relayCompany(envelope: TenantEnvelope, e: EventsEnv = env as unknown as EventsEnv): Promise<number> {
  const db = await serviceDb(e, envelope.orgId, envelope.requestId);
  return db.write(async (q) => {
    const rows = (await q.query<OutboxRow>(EVENT_SQL.UNPUBLISHED_SQL, [envelope.orgId, RELAY_BATCH])).rows;
    if (rows.length === 0) return 0;
    // Subscribers of this company only: the query runs under its row-level security.
    const names = [...new Set(rows.map((r) => r.name))];
    const subscribers = (await q.query<{ sub_id: string; user_id: string; name: string }>(EVENT_SQL.SUBSCRIBERS_SQL, [envelope.orgId, names])).rows;
    const messages: { body: DeliverMessage }[] = [];
    for (const row of rows) {
      for (const sub of subscribers.filter((s) => s.name === row.name)) {
        messages.push({
          body: {
            kind: "deliver",
            envelope: { orgId: envelope.orgId, userId: sub.user_id, requestId: row.request_id },
            subId: sub.sub_id,
            event: { ...toOccurrence(row), cursor: row.seq },
          },
        });
      }
    }
    // Sent before the rows are marked: if the commit then fails, the events are
    // relayed again and the subscriber's object skips the copies.
    for (let i = 0; i < messages.length; i += 100) {
      const chunk = messages.slice(i, i + 100);
      await span("queue.send", { "stockroom.queue": "events", "stockroom.kind": "deliver", "stockroom.messages": chunk.length }, () => e.EVENTS.sendBatch(chunk));
    }
    await q.query(EVENT_SQL.MARK_PUBLISHED_SQL, [envelope.orgId, rows.map((r) => r.seq)]);
    console.log(JSON.stringify({ event: "events_relayed", orgId: envelope.orgId, events: rows.length, deliveries: messages.length }));
    return rows.length;
  });
}

export type DeliveryOutcome = "sent" | "duplicate" | "skipped" | "subscriber_removed" | "subscription_removed";

/** Ends a subscription: the user's object and the company's fan-out list. */
export async function dropSubscription(e: EventsEnv, envelope: TenantEnvelope, subId: string): Promise<void> {
  await userStateFor(e.USER_STATE, envelope).removeSubscription(subId);
  const db = await serviceDb(e, envelope.orgId, envelope.requestId);
  await db.write((q) => q.query(EVENT_SQL.DELETE_SUBSCRIBER_SQL, [envelope.orgId, subId]));
}

/** Delivers one event to one subscription. Throws to have the queue retry it. */
export async function deliver(message: DeliverMessage, e: EventsEnv = env as unknown as EventsEnv): Promise<DeliveryOutcome> {
  const { envelope, subId, event } = message;
  // Authority at run time: the subscriber may have left the company since subscribing.
  if (!(await currentRole(e.DB, envelope.userId, envelope.orgId))) {
    await dropSubscription(e, envelope, subId);
    console.log(JSON.stringify({ event: "subscription_dropped", orgId: envelope.orgId, subId, reason: "not_a_member" }));
    return "subscriber_removed";
  }
  const state = userStateFor(e.USER_STATE, envelope);
  const claim = await state.claimDelivery(subId, event);
  if (!claim.send) return claim.reason === "duplicate" ? "duplicate" : "skipped";

  const problem = await checkWebhookUrl(claim.url);
  if (problem) {
    // The host has started pointing somewhere private since the subscription was made: stop delivering to it.
    await dropSubscription(e, envelope, subId);
    console.log(JSON.stringify({ event: "subscription_dropped", orgId: envelope.orgId, subId, reason: "url_check_failed" }));
    return "subscription_removed";
  }

  const body = JSON.stringify({ eventId: event.eventId, name: event.name, timestamp: event.timestamp, data: event.data, cursor: event.cursor });
  let status: number;
  try {
    status = (await postSigned(claim.url, claim.secret, `evt_${event.eventId}`, body, subId)).status;
  } catch (error) {
    await state.releaseDelivery(subId, event);
    throw error;
  }
  if (status >= 200 && status < 300) {
    console.log(JSON.stringify({ event: "event_delivered", orgId: envelope.orgId, subId, eventId: event.eventId }));
    return "sent";
  }
  if (status === 410) {
    // The receiver says the subscription is gone for good.
    await dropSubscription(e, envelope, subId);
    return "subscription_removed";
  }
  if (status === 413) {
    console.error(JSON.stringify({ event: "event_too_large", orgId: envelope.orgId, subId, eventId: event.eventId }));
    return "skipped";
  }
  // 3xx (a redirect we do not follow), 4xx and 5xx: try again later.
  await state.releaseDelivery(subId, event);
  throw new Error(`webhook answered ${status}`);
}

/** The events queue consumer. Each message is acked or retried on its own. */
export async function handleEventQueue(batch: MessageBatch<unknown>, e: EventsEnv = env as unknown as EventsEnv): Promise<void> {
  for (const message of batch.messages) {
    const body = message.body as EventMessage;
    try {
      if (body.kind === "relay") await relayCompany(body.envelope, e);
      else await deliver(body, e);
      message.ack();
    } catch (error) {
      console.error(JSON.stringify({ event: "event_message_failed", kind: body.kind, orgId: body.envelope?.orgId, attempt: message.attempts, error: (error as Error)?.message?.slice(0, 200) }));
      message.retry({ delaySeconds: Math.min(300, 10 * 2 ** message.attempts) });
    }
  }
}

/** Dead letters: deliveries that failed every retry. Logged; the events stay in the outbox for polling. */
export async function handleEventDeadLetters(batch: MessageBatch<unknown>): Promise<void> {
  for (const message of batch.messages) {
    const body = message.body as EventMessage;
    console.error(JSON.stringify({ event: "event_dead_letter", kind: body.kind, orgId: body.envelope?.orgId, subId: body.kind === "deliver" ? body.subId : undefined }));
    message.ack();
  }
}

/** The cron trigger: queue a relay for every company, so an event whose kick was lost still goes out. */
export async function relayAllCompanies(e: EventsEnv = env as unknown as EventsEnv): Promise<number> {
  const orgs = (await e.DB.prepare(`SELECT "id" FROM "organization"`).all<{ id: string }>()).results;
  const requestId = `cron:${crypto.randomUUID()}`;
  const messages = orgs.map((o) => ({ body: { kind: "relay", envelope: { orgId: o.id, userId: RELAY_USER, requestId } } as RelayMessage }));
  for (let i = 0; i < messages.length; i += 100) await e.EVENTS.sendBatch(messages.slice(i, i + 100));
  return orgs.length;
}
