import { Client } from "pg";

/** The part of a pg client the sales code needs: one parameterized query. */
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
