import { forTenant, lookupBillingOwner, type Queryable } from "../db/client";
import { span } from "../observability/trace";
import { tenantKey, type TenantContext, type Tier } from "./context";

/** The database access a tool gets. It never says which database is behind it. */
export interface TenantDb {
  read<T>(work: (db: Queryable) => Promise<T>): Promise<T>;
  write<T>(work: (db: Queryable) => Promise<T>): Promise<T>;
}

export interface Placement {
  tier: Tier;
  /** For a dedicated company: the name of its Hyperdrive binding, for example HYPERDRIVE_TENANT_ENTERPRISE. */
  binding: string | null;
}

const SHARED: Placement = { tier: "shared", binding: null };
const DEDICATED_BINDING = /^HYPERDRIVE_TENANT_[A-Z0-9_]+$/;
/** How long a company's placement is cached. Moving a company clears its entry (scripts/dedicate-tenant.ts). */
const PLACEMENT_TTL_SECONDS = 300;

type RouterEnv = { HYPERDRIVE: Hyperdrive; CACHE: KVNamespace } & Record<string, unknown>;

/**
 * Where a company's data lives. The tenants table in the shared database says;
 * a company with no row there is shared. The answer is cached in KV under the
 * company's own key, so most requests skip this query.
 */
export async function resolvePlacement(env: RouterEnv, orgId: string): Promise<Placement> {
  const key = tenantKey({ orgId }, "placement");
  const cached = await env.CACHE.get<Placement>(key, "json");
  if (cached) return cached;

  const row = await forTenant({ connectionString: env.HYPERDRIVE.connectionString, orgId }, async (db) =>
    (await db.query<{ tier: Tier; hyperdrive_binding: string | null }>(
      "SELECT tier, hyperdrive_binding FROM tenants WHERE org_id = $1",
      [orgId],
    )).rows[0],
  );
  const placement: Placement = row ? { tier: row.tier, binding: row.hyperdrive_binding } : SHARED;
  await env.CACHE.put(key, JSON.stringify(placement), { expirationTtl: PLACEMENT_TTL_SECONDS });
  return placement;
}

/** The Hyperdrive connection string for a placement. Only bindings named HYPERDRIVE_TENANT_* are ever used. */
export function connectionStringFor(env: RouterEnv, placement: Placement): string {
  if (placement.tier === "shared") return env.HYPERDRIVE.connectionString;
  const name = placement.binding ?? "";
  const binding = DEDICATED_BINDING.test(name) ? (env[name] as Hyperdrive | undefined) : undefined;
  // Fail closed: a dedicated company whose database is missing gets an error, never the shared database.
  if (!binding?.connectionString) throw new Error(`No Hyperdrive binding ${name || "(none)"} for a dedicated company`);
  return binding.connectionString;
}

/**
 * The tenant router: the one place that turns a tenant context into a
 * database connection. Shared and dedicated companies both go through
 * forTenant, so row-level security applies in both.
 */
export function tenantDb(env: RouterEnv, ctx: TenantContext, placement: Placement): TenantDb {
  const connection = () => ({ connectionString: connectionStringFor(env, placement), orgId: ctx.orgId });
  return {
    // Each tenant transaction is a span in the request's trace (step 17).
    read: (work) => span("db.read", { "stockroom.org_id": ctx.orgId, "stockroom.tier": placement.tier }, () => forTenant(connection(), work, { readOnly: true })),
    write: (work) => span("db.write", { "stockroom.org_id": ctx.orgId, "stockroom.tier": placement.tier }, () => forTenant(connection(), work, { readOnly: false })),
  };
}

/**
 * Billing data (step 20) is kept in the shared database for every company,
 * dedicated ones too, like the tenants table: the Stripe webhook must find it
 * before it knows the company. This is that database, for one company, still
 * through forTenant so row-level security applies.
 */
export function billingDb(env: RouterEnv, orgId: string): TenantDb {
  const connection = () => ({ connectionString: env.HYPERDRIVE.connectionString, orgId });
  return {
    read: (work) => span("db.read", { "stockroom.org_id": orgId, "stockroom.store": "billing" }, () => forTenant(connection(), work, { readOnly: true })),
    write: (work) => span("db.write", { "stockroom.org_id": orgId, "stockroom.store": "billing" }, () => forTenant(connection(), work, { readOnly: false })),
  };
}

/** The company a Checkout session or subscription belongs to, by the webhook's narrow lookup. */
export function billingOwnerOf(env: RouterEnv, kind: "checkout_session" | "subscription", id: string): Promise<string | null> {
  return span("db.billing_lookup", { "stockroom.lookup": kind }, () => lookupBillingOwner(env.HYPERDRIVE.connectionString, kind, id));
}
