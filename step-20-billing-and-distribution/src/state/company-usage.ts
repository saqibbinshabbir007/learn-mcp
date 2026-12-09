// CompanyUsage: one Durable Object per company, named org:<orgId> with the
// tenant helper (step 20). It counts the company's usage units for each month.
//
// The plan's limit is per company, not per user, so the count must be one
// number that every user's calls in that company add to. An object runs one
// call at a time, and its storage calls hold the object's input gate, so two
// tool calls arriving together cannot both read the same count and both pass:
// twenty calls at once against five remaining units let exactly five through.
import { DurableObject } from "cloudflare:workers";

export type UsageVerdict = { ok: true; used: number; limit: number } | { ok: false; used: number; limit: number };

const monthKey = (month: string) => `units:${month}`;
/** Months kept for get_my_plan: this one and the previous two. Older counts are deleted. */
const MONTHS_KEPT = 3;

export class CompanyUsage extends DurableObject {
  /**
   * Spends cost units of this month's limit, or refuses without spending any.
   * The limit comes from the company's plan, read by the caller just before.
   */
  async consume(month: string, cost: number, limit: number): Promise<UsageVerdict> {
    if (!/^\d{4}-\d{2}$/.test(month) || !Number.isInteger(cost) || cost < 1) throw new Error("consume needs a month and a whole cost");
    const used = (await this.ctx.storage.get<number>(monthKey(month))) ?? 0;
    if (used + cost > limit) return { ok: false, used, limit };
    await this.ctx.storage.put(monthKey(month), used + cost);
    if (used === 0) await this.forgetOldMonths(month);
    return { ok: true, used: used + cost, limit };
  }

  /** Units spent this month so far. */
  async used(month: string): Promise<number> {
    return (await this.ctx.storage.get<number>(monthKey(month))) ?? 0;
  }

  private async forgetOldMonths(current: string): Promise<void> {
    const all = await this.ctx.storage.list<number>({ prefix: "units:" });
    const old = [...all.keys()].filter((key) => key < monthKey(current)).sort().reverse().slice(MONTHS_KEPT - 1);
    if (old.length) await this.ctx.storage.delete(old);
  }
}
