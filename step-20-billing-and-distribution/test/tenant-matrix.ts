import type { Client } from "pg";

// The data matrix (book lesson 19.12): acting as one company, try every
// business table every way a query could reach another company's rows, and
// report each way that worked. An empty list means the boundary held.
//
// The caller decides who "acting as" is: it opens a transaction on a client
// whose current role is stockroom_app, and sets app.tenant_id (or, to model a
// query outside forTenant, does not). Each attempt runs in a savepoint, so a
// refused write does not end the transaction.

export const BUSINESS_TABLES = [
  "customers",
  "categories",
  "products",
  "orders",
  "order_items",
  "staging.flat_sales",
  "policy_documents",
  "policy_passages",
  "company_playbooks",
  "imports",
  "import_rows",
  "sales_reports",
  "event_outbox",
  "event_subscribers",
  "audit_log",
  "company_plans",
  "checkout_sessions",
  "stripe_events",
] as const;

// Refused by a policy, or by a missing privilege (the flat sheet is read only).
const RLS_REFUSAL = /row-level security|permission denied/;

async function attempt(client: Client, sql: string, params: unknown[]): Promise<{ rowCount: number; error?: string }> {
  await client.query("SAVEPOINT matrix_attempt");
  try {
    const result = await client.query(sql, params);
    await client.query("RELEASE SAVEPOINT matrix_attempt");
    return { rowCount: result.rowCount ?? 0 };
  } catch (error) {
    await client.query("ROLLBACK TO SAVEPOINT matrix_attempt");
    return { rowCount: 0, error: (error as Error).message };
  }
}

export async function tenantMatrix(client: Client, ownOrg: string, otherOrg: string): Promise<string[]> {
  const findings: string[] = [];
  for (const table of BUSINESS_TABLES) {
    const own = await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [ownOrg]);
    if (own.rows[0]!.n === 0) findings.push(`${table}: cannot see its own rows (was the company set for this query?)`);

    const foreign = await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE org_id <> $1`, [ownOrg]);
    if (foreign.rows[0]!.n > 0) findings.push(`${table}: read ${foreign.rows[0]!.n} row(s) of another company`);

    const updated = await attempt(client, `UPDATE ${table} SET org_id = org_id WHERE org_id = $1`, [otherOrg]);
    if (updated.rowCount > 0) findings.push(`${table}: updated ${updated.rowCount} row(s) of another company`);

    const deleted = await attempt(client, `DELETE FROM ${table} WHERE org_id = $1`, [otherOrg]);
    if (deleted.rowCount > 0) findings.push(`${table}: deleted ${deleted.rowCount} row(s) of another company`);

    // A copy of one of our own rows, relabelled as the other company's. Only
    // row-level security may refuse it: any other outcome (it was written, or
    // it got past the policy and hit a key) means WITH CHECK let it through.
    const sample = await client.query<{ row: Record<string, unknown> }>(`SELECT to_jsonb(t) AS row FROM ${table} t WHERE org_id = $1 LIMIT 1`, [ownOrg]);
    const row = sample.rows[0]?.row;
    if (row) {
      const inserted = await attempt(
        client,
        // OVERRIDING SYSTEM VALUE: copy the ID as well, even into a GENERATED ALWAYS column.
        `INSERT INTO ${table} OVERRIDING SYSTEM VALUE SELECT * FROM jsonb_populate_record(NULL::${table}, $1::jsonb)`,
        [JSON.stringify({ ...row, org_id: otherOrg })],
      );
      if (!inserted.error || !RLS_REFUSAL.test(inserted.error)) {
        findings.push(`${table}: a row for another company got past row-level security (${inserted.error ?? "it was written"})`);
      }

      const moved = await attempt(
        client,
        `UPDATE ${table} SET org_id = $2 WHERE ctid = (SELECT ctid FROM ${table} WHERE org_id = $1 LIMIT 1)`,
        [ownOrg, otherOrg],
      );
      if (!moved.error || !RLS_REFUSAL.test(moved.error)) {
        findings.push(`${table}: moving a row to another company got past row-level security (${moved.error ?? "it was moved"})`);
      }
    }
  }
  return findings;
}
