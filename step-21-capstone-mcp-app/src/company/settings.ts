import { z } from "zod";
import { tenantKey, type TenantContext } from "../tenant/context";
import type { TenantDb } from "../tenant/router";

export const Settings = z.object({
  currency: z.string().regex(/^[A-Z]{3}$/),
  /** Days the purchase-order Workflow waits for a delivery before each reminder. */
  reminder_days: z.number().int().min(1).max(14),
});
export type Settings = z.infer<typeof Settings>;

/** Used until a company saves its own. */
export const DEFAULT_SETTINGS: Settings = { currency: "PKR", reminder_days: 2 };

/** Settings change rarely and are read often, so they are cached in KV under the company's own key. */
const SETTINGS_TTL_SECONDS = 3600;

const SELECT_SETTINGS_SQL = `SELECT currency, reminder_days FROM company_settings WHERE org_id = $1`;

// Only the fields given change; the rest keep their saved (or default) value.
const UPSERT_SETTINGS_SQL = `
  INSERT INTO company_settings (org_id, currency, reminder_days, updated_by)
  VALUES ($1, coalesce($2, 'PKR'), coalesce($3::int, 2), $4)
  ON CONFLICT (org_id) DO UPDATE SET
    currency      = coalesce($2, company_settings.currency),
    reminder_days = coalesce($3::int, company_settings.reminder_days),
    updated_at    = now(),
    updated_by    = $4
  WHERE company_settings.org_id = $1
  RETURNING currency, reminder_days`;

export async function getSettings(
  cache: KVNamespace,
  ctx: TenantContext,
  db: TenantDb,
): Promise<{ settings: Settings; cached: boolean }> {
  const key = tenantKey(ctx, "settings");
  const hit = await cache.get<Settings>(key, "json");
  if (hit) return { settings: hit, cached: true };
  const row = await db.read(async (q) => (await q.query<Settings>(SELECT_SETTINGS_SQL, [ctx.orgId])).rows[0]);
  const settings = row ?? DEFAULT_SETTINGS;
  await cache.put(key, JSON.stringify(settings), { expirationTtl: SETTINGS_TTL_SECONDS });
  return { settings, cached: false };
}

export async function updateSettings(
  cache: KVNamespace,
  ctx: TenantContext,
  db: TenantDb,
  change: Partial<Settings>,
): Promise<Settings> {
  const saved = await db.write(async (q) =>
    (await q.query<Settings>(UPSERT_SETTINGS_SQL, [ctx.orgId, change.currency ?? null, change.reminder_days ?? null, ctx.userId])).rows[0]!,
  );
  // Clear the cache after the write commits, so the next read loads the new values.
  await cache.delete(tenantKey(ctx, "settings"));
  return saved;
}
