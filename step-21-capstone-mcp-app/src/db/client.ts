import { Client } from "pg";

/** The part of a pg client the inventory code needs: one parameterized query. */
export interface Queryable {
  query<Row extends Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: Row[]; rowCount: number | null }>;
}

/** Who the queries run for. orgId only ever comes from the verified token. */
export interface TenantContext {
  /** Hyperdrive's connection string (env.HYPERDRIVE.connectionString). */
  connectionString: string;
  orgId: string;
}

/**
 * The only way tools reach the database (book lesson 19.9).
 *
 * Opens a connection through Hyperdrive, starts a transaction, sets
 * app.tenant_id to the caller's company for that transaction only, runs the
 * tool's queries and commits. Row-level security reads app.tenant_id, so every
 * query inside sees and writes only that company's rows.
 *
 * - set_config(..., true) is transaction-local: when the transaction ends the
 *   setting is gone, so a pooled connection never carries one company's
 *   setting into the next request.
 * - The company is a bind parameter, never pasted into the SQL text.
 * - Read-only calls run in a READ ONLY transaction as a second guard.
 * - statement_timeout stops a slow query from holding the request open.
 * - Errors are logged without rows or parameters, so no company data reaches logs.
 */
export async function forTenant<T>(
  ctx: TenantContext,
  work: (db: Queryable) => Promise<T>,
  options: { readOnly: boolean } = { readOnly: true },
): Promise<T> {
  if (!ctx.orgId) throw new Error("forTenant needs a company");
  const client = new Client({ connectionString: ctx.connectionString });
  client.on("error", (error) => console.error(JSON.stringify({ event: "postgres_connection_error", code: errorCode(error) })));
  await client.connect();
  try {
    await client.query(options.readOnly ? "BEGIN READ ONLY" : "BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [ctx.orgId]);
    await client.query("SET LOCAL statement_timeout = '5s'");
    const result = await work(client as unknown as Queryable);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end().catch(() => {});
  }
}

/** The Postgres error code (for example 23505) without the message, which can quote row values. */
export function errorCode(error: unknown): string {
  const code = (error as { code?: unknown })?.code;
  return typeof code === "string" ? code : "unknown";
}

/**
 * The Stripe webhook's one narrow lookup (step 20). The webhook arrives with
 * no signed-in user, so there is no company to set, and row-level security
 * hides every billing row. This sets app.billing_lookup to one Checkout
 * session ID (or one subscription ID) instead: the billing_lookup policies
 * then show exactly the row with that ID, and the query returns only its
 * company. Read only, and nothing else is visible. The change itself is made
 * afterwards through forTenant with that company.
 */
export async function lookupBillingOwner(
  connectionString: string,
  kind: "checkout_session" | "subscription",
  id: string,
): Promise<string | null> {
  const client = new Client({ connectionString });
  client.on("error", (error) => console.error(JSON.stringify({ event: "postgres_connection_error", code: errorCode(error) })));
  await client.connect();
  try {
    await client.query("BEGIN READ ONLY");
    await client.query("SELECT set_config('app.billing_lookup', $1, true)", [id]);
    await client.query("SET LOCAL statement_timeout = '5s'");
    const sql =
      kind === "checkout_session"
        ? "SELECT org_id FROM checkout_sessions WHERE session_id = $1"
        : "SELECT org_id FROM company_plans WHERE stripe_subscription_id = $1";
    const rows = (await client.query<{ org_id: string }>(sql, [id])).rows;
    await client.query("COMMIT");
    // More than one row would mean the policy is wrong: refuse rather than guess.
    return rows.length === 1 ? rows[0]!.org_id : null;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end().catch(() => {});
  }
}
