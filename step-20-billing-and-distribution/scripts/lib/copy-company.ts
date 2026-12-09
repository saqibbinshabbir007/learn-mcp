// Copies one company's sales data into another company, keeping the same IDs.
// Used by scripts/seed-company.ts (the demo data into your own company) and by
// the tests. It has no imports, so it runs in Node and in the Workers runtime.
//
// Row-level security is forced on every business table, for every role, so
// this script follows the same rule as the Worker: it reads with the source
// company set, then writes with the target company set. A single
// INSERT ... SELECT cannot do both, because one statement sees one setting.

export interface SqlRunner {
  query(sql: string, params?: unknown[]): Promise<{ rows: unknown[]; rowCount: number | null }>;
}

// In dependency order, so every foreign key already has its target row.
const TABLES = [
  "categories",
  "products",
  "customers",
  "orders",
  "order_items",
  "staging.flat_sales",
] as const;

const setTenant = (db: SqlRunner, orgId: string) => db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);

/** Runs inside one transaction: the target gets all the rows or none. Refuses a target that has data. */
export async function copyCompany(db: SqlRunner, fromOrgId: string, toOrgId: string): Promise<number> {
  if (!fromOrgId || !toOrgId || fromOrgId === toOrgId) throw new Error("Give two different company IDs.");
  await db.query("BEGIN");
  try {
    await setTenant(db, toOrgId);
    const existing = await db.query("SELECT 1 FROM orders WHERE org_id = $1 LIMIT 1", [toOrgId]);
    if (existing.rowCount) throw new Error(`Company ${toOrgId} already has sales data; nothing was copied.`);

    await setTenant(db, fromOrgId);
    const copies: { table: string; rows: unknown[] }[] = [];
    for (const table of TABLES) {
      const { rows } = await db.query(`SELECT to_jsonb(t) AS row FROM ${table} t WHERE org_id = $1`, [fromOrgId]);
      copies.push({ table, rows: rows.map((r) => ({ ...(r as { row: object }).row, org_id: toOrgId })) });
    }

    await setTenant(db, toOrgId);
    let count = 0;
    for (const { table, rows } of copies) {
      if (rows.length === 0) continue;
      const result = await db.query(
        `INSERT INTO ${table} SELECT * FROM jsonb_populate_recordset(NULL::${table}, $1::jsonb)`,
        [JSON.stringify(rows)],
      );
      count += result.rowCount ?? 0;
    }
    await db.query("COMMIT");
    return count;
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  }
}

export const DEMO_ORG_ID = "org_demo_stockroom";
