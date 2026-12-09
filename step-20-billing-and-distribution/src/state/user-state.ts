// UserState: one Durable Object per signed-in user in one company, named
// org:<orgId>:user:<userId> with the step 7 tenant helper. It holds small state
// that must be strongly consistent for that user: the draft order being built
// over several messages, and the write-call rate limit.
//
// The /mcp handler stays stateless: every request builds a fresh server, and
// any copy of the Worker can answer it. The state lives here instead, and
// every copy reaches the same object by name. An object runs one call at a
// time, so two simultaneous writes can never both read a stale count.
//
// Step 15 adds the user's event subscriptions: each webhook subscription
// (URL, secret, filters, expiry), the event IDs already delivered to it, and
// the last threshold sent per month, so a copy of an event is ignored.
//
// Orders themselves stay in Neon. A draft only becomes an order through
// submit_draft, which uses the same placeOrder as create_order.
import { DurableObject } from "cloudflare:workers";

/** At most this many write-tool calls per user in any rolling minute. */
export const WRITE_LIMIT = 20;
export const WRITE_WINDOW_MS = 60_000;
/** At most this many read-only tool calls per user in any rolling minute (step 16): stops scraping, not normal use. */
export const READ_LIMIT = 120;
/** A draft nobody has touched for this long is cleared by the alarm. */
export const DRAFT_IDLE_MS = 24 * 60 * 60 * 1000;
/** Keeps a draft small enough for one order and one tool result. */
export const MAX_DRAFT_LINES = 25;

export type DraftLine = { product: string; quantity: number };
export type Draft = {
  /** Stored with the order as client_ref, so a retried submit finds the first order. */
  id: string;
  customer_email: string | null;
  order_date: string | null;
  items: DraftLine[];
  created_at: string;
  updated_at: string;
};

export type RateVerdict = { ok: true; remaining: number } | { ok: false; retryAfterSeconds: number };

export type DraftChange = { draft: Draft } | { problem: string };

/** One webhook subscription. Only this user's object holds it; the secret never leaves here except to sign. */
export type Subscription = {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  url: string;
  secret: string;
  expires_at: number;
  created_at: number;
};

/** The event a delivery is for, as the relay put it on the queue. */
export type DeliveryEvent = { eventId: string; name: string; timestamp: string; data: Record<string, unknown>; cursor: string };

export type Claim =
  | { send: true; url: string; secret: string }
  | { send: false; reason: "no_subscription" | "expired" | "duplicate" | "filtered" | "threshold_already_sent" };

/** Remembered per subscription, so a copy delivered again is recognised. Events arrive in order, so the newest are enough. */
export const DELIVERED_MEMORY = 500;
/** At most this many webhook subscriptions per user. */
export const MAX_SUBSCRIPTIONS = 10;

const DRAFT_KEY = "draft";
const SUB_PREFIX = "sub:";
const deliveredKey = (subId: string) => `delivered:${subId}`;
const thresholdKey = (subId: string) => `threshold:${subId}`;
const WRITES_KEY = "writes";
const READS_KEY = "reads";

export class UserState extends DurableObject {
  /**
   * Counts one write call, or refuses it. A sliding window of timestamps: at
   * most WRITE_LIMIT in the last WRITE_WINDOW_MS. Calls run one at a time in
   * this object, so the read and the write below cannot interleave.
   */
  async checkWrite(now: number = Date.now()): Promise<RateVerdict> {
    return this.window(WRITES_KEY, WRITE_LIMIT, now);
  }

  /** The same sliding window for read-only tools, with a higher limit (step 16). */
  async checkRead(now: number = Date.now()): Promise<RateVerdict> {
    return this.window(READS_KEY, READ_LIMIT, now);
  }

  private async window(key: string, limit: number, now: number): Promise<RateVerdict> {
    const recent = ((await this.ctx.storage.get<number[]>(key)) ?? []).filter((t) => t > now - WRITE_WINDOW_MS);
    if (recent.length >= limit) {
      await this.ctx.storage.put(key, recent);
      // The oldest call in the window leaves it first; that is when one more fits.
      return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((recent[0]! + WRITE_WINDOW_MS - now) / 1000)) };
    }
    recent.push(now);
    await this.ctx.storage.put(key, recent);
    return { ok: true, remaining: limit - recent.length };
  }

  async viewDraft(): Promise<Draft | null> {
    return (await this.ctx.storage.get<Draft>(DRAFT_KEY)) ?? null;
  }

  /**
   * Adds products to the draft (adding to the quantity of a product already in
   * it), and sets or changes the customer and date when given. Starts a new
   * draft when there is none.
   */
  async addToDraft(change: { items: DraftLine[]; customer_email?: string; order_date?: string }): Promise<DraftChange> {
    const now = new Date().toISOString();
    const draft: Draft = (await this.viewDraft()) ?? {
      id: crypto.randomUUID(),
      customer_email: null,
      order_date: null,
      items: [],
      created_at: now,
      updated_at: now,
    };
    const items = draft.items.map((line) => ({ ...line }));
    for (const line of change.items) {
      const existing = items.find((item) => item.product.toLowerCase() === line.product.toLowerCase());
      if (existing) existing.quantity += line.quantity;
      else items.push({ product: line.product, quantity: line.quantity });
    }
    if (items.length > MAX_DRAFT_LINES) {
      return { problem: `A draft can hold at most ${MAX_DRAFT_LINES} products. Submit this one first, or clear it and start again.` };
    }
    if (items.some((item) => item.quantity > 100_000)) {
      return { problem: "A quantity in the draft would go over 100,000. Check the quantities with the user." };
    }
    const next: Draft = {
      ...draft,
      items,
      customer_email: change.customer_email ?? draft.customer_email,
      order_date: change.order_date ?? draft.order_date,
      updated_at: now,
    };
    await this.ctx.storage.put(DRAFT_KEY, next);
    // Every change pushes the clean-up a full day ahead.
    await this.ctx.storage.setAlarm(Date.now() + DRAFT_IDLE_MS);
    return { draft: next };
  }

  /** Clears the draft. Returns the draft that was cleared, if any. */
  async clearDraft(): Promise<Draft | null> {
    const draft = await this.viewDraft();
    await this.ctx.storage.delete(DRAFT_KEY);
    await this.ctx.storage.deleteAlarm();
    return draft;
  }

  /**
   * Called by submit_draft only after the order is saved in Neon. Clears the
   * draft only if it is still the one that was submitted, so a draft started
   * meanwhile is kept.
   */
  async finishDraft(draftId: string): Promise<void> {
    const draft = await this.viewDraft();
    if (draft?.id === draftId) await this.clearDraft();
  }

  /**
   * The clean-up. It runs even when no request arrives: the object wakes for
   * the alarm, clears a draft idle for a day, and goes back to sleep. An object
   * with no requests and no alarm is evicted from memory; its storage stays.
   */
  /** Saves or refreshes a subscription; the same ID keeps what was already delivered. */
  async putSubscription(sub: Subscription): Promise<{ ok: true } | { ok: false; limit: number }> {
    const existing = await this.ctx.storage.list<Subscription>({ prefix: SUB_PREFIX });
    const live = [...existing.values()].filter((s) => s.expires_at > Date.now() && s.id !== sub.id);
    if (live.length >= MAX_SUBSCRIPTIONS) return { ok: false, limit: MAX_SUBSCRIPTIONS };
    await this.ctx.storage.put(SUB_PREFIX + sub.id, sub);
    return { ok: true };
  }

  async removeSubscription(subId: string): Promise<boolean> {
    const existed = await this.ctx.storage.delete(SUB_PREFIX + subId);
    await this.ctx.storage.delete([deliveredKey(subId), thresholdKey(subId)]);
    return existed;
  }

  /** The user's subscriptions, without their secrets. */
  async listSubscriptions(): Promise<Omit<Subscription, "secret">[]> {
    const all = await this.ctx.storage.list<Subscription>({ prefix: SUB_PREFIX });
    return [...all.values()].map(({ secret: _secret, ...rest }) => rest);
  }

  /**
   * Decides whether to send this event to this subscription, and if so
   * records it as delivered first, so a second copy (the queue delivers at
   * least once) is skipped. A failed send calls releaseDelivery to undo it.
   * The object runs one call at a time, so two copies cannot both claim it.
   */
  async claimDelivery(subId: string, event: DeliveryEvent): Promise<Claim> {
    const sub = await this.ctx.storage.get<Subscription>(SUB_PREFIX + subId);
    if (!sub || sub.name !== event.name) return { send: false, reason: "no_subscription" };
    if (sub.expires_at <= Date.now()) return { send: false, reason: "expired" };
    const minTotal = sub.arguments.min_total;
    if (typeof minTotal === "number" && typeof event.data.total === "number" && event.data.total < minTotal) return { send: false, reason: "filtered" };
    const delivered = (await this.ctx.storage.get<string[]>(deliveredKey(subId))) ?? [];
    if (delivered.includes(event.eventId)) return { send: false, reason: "duplicate" };
    // The last threshold sent per month: a lower or equal one for the same month is not news.
    let sentThresholds: Record<string, number> | undefined;
    if (event.name === "sales.threshold_reached") {
      sentThresholds = (await this.ctx.storage.get<Record<string, number>>(thresholdKey(subId))) ?? {};
      const month = String(event.data.month);
      const last = sentThresholds[month];
      if (last !== undefined && last >= Number(event.data.threshold)) return { send: false, reason: "threshold_already_sent" };
      sentThresholds[month] = Number(event.data.threshold);
    }
    const puts: Record<string, unknown> = { [deliveredKey(subId)]: [...delivered, event.eventId].slice(-DELIVERED_MEMORY) };
    if (sentThresholds) puts[thresholdKey(subId)] = sentThresholds;
    await this.ctx.storage.put(puts);
    return { send: true, url: sub.url, secret: sub.secret };
  }

  /** Undoes a claim after a failed send, so the queue's retry sends it again. */
  async releaseDelivery(subId: string, event: DeliveryEvent): Promise<void> {
    const delivered = (await this.ctx.storage.get<string[]>(deliveredKey(subId))) ?? [];
    await this.ctx.storage.put(deliveredKey(subId), delivered.filter((id) => id !== event.eventId));
    if (event.name === "sales.threshold_reached") {
      const sent = (await this.ctx.storage.get<Record<string, number>>(thresholdKey(subId))) ?? {};
      delete sent[String(event.data.month)];
      await this.ctx.storage.put(thresholdKey(subId), sent);
    }
  }

  async alarm(): Promise<void> {
    const draft = await this.viewDraft();
    if (!draft) return;
    const idleFor = Date.now() - Date.parse(draft.updated_at);
    if (idleFor >= DRAFT_IDLE_MS) await this.ctx.storage.delete(DRAFT_KEY);
    else await this.ctx.storage.setAlarm(Date.parse(draft.updated_at) + DRAFT_IDLE_MS);
  }
}
