// UserState: one Durable Object per signed-in user in one company, named
// org:<orgId>:user:<userId> with the tenant helper. It holds small state that
// must be strongly consistent for that user: the purchase-order draft built
// over several messages, and the per-user rate limits.
//
// The /mcp handler stays stateless: every request builds a fresh server, and
// any copy of the Worker can answer it. The state lives here instead, and
// every copy reaches the same object by name. An object runs one call at a
// time, so two simultaneous calls can never both read a stale count.
//
// Purchase orders themselves live in Neon. A draft only becomes an order
// through submit_po_draft, which uses the same createPurchaseOrder as
// create_purchase_order.
import { DurableObject } from "cloudflare:workers";

/** At most this many write-tool calls per user in any rolling minute. */
export const WRITE_LIMIT = 20;
export const WRITE_WINDOW_MS = 60_000;
/** Read-only tools get a higher limit. */
export const READ_LIMIT = 120;
/** A draft nobody has touched for this long is cleared by the alarm. */
export const DRAFT_IDLE_MS = 24 * 60 * 60 * 1000;
/** Keeps a draft small enough for one purchase order (50 lines at most in Neon). */
export const MAX_DRAFT_LINES = 25;

export type DraftLine = { sku: string; quantity: number };
export type Draft = {
  id: string;
  supplier: string | null;
  note: string | null;
  items: DraftLine[];
  created_at: string;
  updated_at: string;
};

export type RateVerdict = { ok: true; remaining: number } | { ok: false; retryAfterSeconds: number };
export type DraftChange = { draft: Draft } | { problem: string };

const DRAFT_KEY = "po-draft";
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
   * it), and sets or changes the supplier and note when given. Starts a new
   * draft when there is none. Products and supplier are checked against Neon
   * only at submit, so the draft never holds a stale copy of the catalog.
   */
  async addToDraft(change: { items: DraftLine[]; supplier?: string; note?: string }): Promise<DraftChange> {
    const now = new Date().toISOString();
    const draft: Draft = (await this.viewDraft()) ?? { id: crypto.randomUUID(), supplier: null, note: null, items: [], created_at: now, updated_at: now };
    const items = draft.items.map((line) => ({ ...line }));
    for (const line of change.items) {
      const sku = line.sku.toUpperCase();
      const existing = items.find((item) => item.sku === sku);
      if (existing) existing.quantity += line.quantity;
      else items.push({ sku, quantity: line.quantity });
    }
    if (items.length > MAX_DRAFT_LINES) {
      return { problem: `A draft can hold at most ${MAX_DRAFT_LINES} products. Submit this one first, or clear it and start again.` };
    }
    if (items.some((item) => item.quantity > 100_000)) {
      return { problem: "A quantity in the draft would go over 100,000. Check the quantities with the user." };
    }
    const next: Draft = { ...draft, items, supplier: change.supplier ?? draft.supplier, note: change.note ?? draft.note, updated_at: now };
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
   * Called by submit_po_draft only after the purchase order is saved in Neon.
   * Clears the draft only if it is still the one that was submitted, so a
   * draft started meanwhile is kept.
   */
  async finishDraft(draftId: string): Promise<void> {
    const draft = await this.viewDraft();
    if (draft?.id === draftId) await this.clearDraft();
  }

  /**
   * The clean-up. It runs even when no request arrives: the object wakes for
   * the alarm, clears a draft idle for a day, and goes back to sleep.
   */
  async alarm(): Promise<void> {
    const draft = await this.viewDraft();
    if (!draft) return;
    const idleFor = Date.now() - Date.parse(draft.updated_at);
    if (idleFor >= DRAFT_IDLE_MS) await this.ctx.storage.delete(DRAFT_KEY);
    else await this.ctx.storage.setAlarm(Date.parse(draft.updated_at) + DRAFT_IDLE_MS);
  }
}
