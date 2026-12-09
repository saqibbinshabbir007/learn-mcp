// Reading and changing a company's plan in Neon (step 20). Every function here
// runs through a TenantDb for one company, so row-level security applies; the
// only query without a company is the webhook's lookup in src/db/client.ts.
import type { Queryable } from "../db/client";
import { tenantKey } from "../tenant/context";
import type { TenantDb } from "../tenant/router";
import { PlanCode, type CompanyPlan } from "./plans";

type PlanRow = { code: PlanCode; name: string; monthly_units: number; price_usd_cents: number; rank: number };

const PLAN_SQL = "SELECT code, name, monthly_units, price_usd_cents, rank FROM plans";

/** All three plans, cheapest first. */
export async function listPlans(db: TenantDb): Promise<PlanRow[]> {
  return db.read(async (q) => (await q.query<PlanRow>(`${PLAN_SQL} ORDER BY rank`)).rows);
}

async function readPlan(q: Queryable, orgId: string, defaultPlan: PlanCode): Promise<CompanyPlan> {
  const own = (await q.query<PlanRow & { status: "active" | "canceled" }>(
    `SELECT p.code, p.name, p.monthly_units, p.price_usd_cents, p.rank, cp.status
       FROM company_plans cp JOIN plans p ON p.code = cp.plan WHERE cp.org_id = $1`,
    [orgId],
  )).rows[0];
  if (own) return { ...own, status: own.status };
  const fallback = (await q.query<PlanRow>(`${PLAN_SQL} WHERE code = $1`, [defaultPlan])).rows[0];
  if (!fallback) throw new Error(`The default plan ${defaultPlan} is not in the plans table`);
  return { ...fallback, status: "default" };
}

/** The company's plan, read from Neon now. Background work uses this, never the cache. */
export function currentPlan(db: TenantDb, orgId: string, defaultPlan: PlanCode): Promise<CompanyPlan> {
  return db.read((q) => readPlan(q, orgId, defaultPlan));
}

/** How long a request may use a cached plan. The webhook deletes the entry when the plan changes. */
const PLAN_CACHE_SECONDS = 60;
const planKey = (orgId: string) => tenantKey({ orgId }, "plan");

/** The company's plan for a tool call: from KV when fresh, otherwise from Neon. */
export async function cachedPlan(cache: KVNamespace, db: TenantDb, orgId: string, defaultPlan: PlanCode): Promise<CompanyPlan> {
  const hit = await cache.get<CompanyPlan>(planKey(orgId), "json");
  if (hit) return hit;
  const plan = await currentPlan(db, orgId, defaultPlan);
  await cache.put(planKey(orgId), JSON.stringify(plan), { expirationTtl: PLAN_CACHE_SECONDS });
  return plan;
}

export function forgetCachedPlan(cache: KVNamespace, orgId: string): Promise<void> {
  return cache.delete(planKey(orgId));
}

/** Records a Checkout session against the company that created it, before the user is sent to Stripe. */
export async function recordCheckoutSession(db: TenantDb, orgId: string, sessionId: string, plan: PlanCode, userId: string): Promise<void> {
  await db.write((q) =>
    q.query("INSERT INTO checkout_sessions (session_id, org_id, plan, created_by) VALUES ($1, $2, $3, $4)", [sessionId, orgId, plan, userId]),
  );
}

/** What a Stripe event asks for, once the webhook has found its company. */
export type PlanChange =
  | { kind: "subscribed"; sessionId: string; customerId: string | null; subscriptionId: string | null }
  | { kind: "ended"; subscriptionId: string };

export type EventOutcome = "applied" | "older_than_current" | "duplicate" | "unknown_session";

/**
 * Applies one verified Stripe event to one company, in one transaction:
 *
 * - the event ID is stored first; a second delivery of the same event finds it
 *   and changes nothing;
 * - an event older than the last one applied (Stripe's "created" time) is
 *   recorded and ignored, so a late, older event cannot undo a newer change;
 * - for a completed Checkout session, the plan comes from our own record of
 *   that session, never from the event's metadata.
 */
export async function applyPlanEvent(
  db: TenantDb,
  orgId: string,
  event: { id: string; type: string; created: number },
  change: PlanChange,
): Promise<EventOutcome> {
  return db.write(async (q) => {
    // Locks the company's plan row (when there is one), so two events for one company apply one after the other.
    const current = (await q.query<{ last_event_at: string }>("SELECT last_event_at FROM company_plans WHERE org_id = $1 FOR UPDATE", [orgId])).rows[0];
    const older = current !== undefined && event.created < Number(current.last_event_at);

    let plan: PlanCode | null = null;
    if (change.kind === "subscribed") {
      const session = (await q.query<{ plan: PlanCode }>("SELECT plan FROM checkout_sessions WHERE session_id = $1 AND org_id = $2", [change.sessionId, orgId])).rows[0];
      if (!session) return "unknown_session";
      plan = session.plan;
    }

    const outcome = older ? "older_than_current" : "applied";
    const stored = await q.query(
      "INSERT INTO stripe_events (event_id, org_id, type, created, outcome) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (event_id) DO NOTHING",
      [event.id, orgId, event.type, event.created, outcome],
    );
    if (stored.rowCount === 0) return "duplicate";
    if (older) return "older_than_current";

    if (change.kind === "subscribed") {
      await q.query(
        `INSERT INTO company_plans (org_id, plan, status, stripe_customer_id, stripe_subscription_id, last_event_at, updated_at)
         VALUES ($1, $2, 'active', $3, $4, $5, now())
         ON CONFLICT (org_id) DO UPDATE SET plan = EXCLUDED.plan, status = 'active',
           stripe_customer_id = coalesce(EXCLUDED.stripe_customer_id, company_plans.stripe_customer_id),
           stripe_subscription_id = coalesce(EXCLUDED.stripe_subscription_id, company_plans.stripe_subscription_id),
           last_event_at = EXCLUDED.last_event_at, updated_at = now()`,
        [orgId, plan, change.customerId, change.subscriptionId, event.created],
      );
      await q.query("UPDATE checkout_sessions SET completed_at = now() WHERE session_id = $1 AND org_id = $2", [change.sessionId, orgId]);
    } else {
      // The subscription ended: back to the free plan, keeping the Stripe IDs for the record.
      await q.query(
        "UPDATE company_plans SET plan = 'free', status = 'canceled', last_event_at = $2, updated_at = now() WHERE org_id = $1 AND stripe_subscription_id = $3",
        [orgId, event.created, change.subscriptionId],
      );
    }
    return "applied";
  });
}
