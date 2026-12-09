import { z } from "zod";
import { tenantKey, type TenantContext } from "../tenant/context";
import type { TenantDb } from "../tenant/router";

export const Settings = z.object({
  currency: z.string().regex(/^[A-Z]{3}$/),
  fiscal_year_start_month: z.number().int().min(1).max(12),
  sales_threshold: z.number().min(0),
  /** Monthly sales that raise the sales.threshold_reached event (step 15). */
  monthly_sales_threshold: z.number().positive(),
});
export type Settings = z.infer<typeof Settings>;

/** Used until a company saves its own. Pakistan's fiscal year starts in July. */
export const DEFAULT_SETTINGS: Settings = { currency: "PKR", fiscal_year_start_month: 7, sales_threshold: 100000, monthly_sales_threshold: 1000000 };

/** Settings change rarely and are read often, so they are cached in KV under the company's own key. */
const SETTINGS_TTL_SECONDS = 3600;

const SELECT_SETTINGS_SQL = `
  SELECT currency, fiscal_year_start_month, sales_threshold::float8 AS sales_threshold, monthly_sales_threshold::float8 AS monthly_sales_threshold
  FROM company_settings WHERE org_id = $1`;

// Only the fields given change; the rest keep their saved (or default) value.
const UPSERT_SETTINGS_SQL = `
  INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, monthly_sales_threshold, updated_by)
  VALUES ($1, coalesce($2, 'PKR'), coalesce($3::int, 7), coalesce($4::numeric, 100000), coalesce($6::numeric, 1000000), $5)
  ON CONFLICT (org_id) DO UPDATE SET
    currency                = coalesce($2, company_settings.currency),
    fiscal_year_start_month = coalesce($3::int, company_settings.fiscal_year_start_month),
    sales_threshold         = coalesce($4::numeric, company_settings.sales_threshold),
    monthly_sales_threshold = coalesce($6::numeric, company_settings.monthly_sales_threshold),
    updated_at              = now(),
    updated_by              = $5
  WHERE company_settings.org_id = $1
  RETURNING currency, fiscal_year_start_month, sales_threshold::float8 AS sales_threshold, monthly_sales_threshold::float8 AS monthly_sales_threshold`;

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
    (await q.query<Settings>(UPSERT_SETTINGS_SQL, [
      ctx.orgId,
      change.currency ?? null,
      change.fiscal_year_start_month ?? null,
      change.sales_threshold ?? null,
      ctx.userId,
      change.monthly_sales_threshold ?? null,
    ])).rows[0]!,
  );
  // Clear the cache after the write commits, so the next read loads the new values.
  await cache.delete(tenantKey(ctx, "settings"));
  return saved;
}
