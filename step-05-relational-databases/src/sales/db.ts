import { Client } from "pg";

/** The part of a pg client the sales code needs: one parameterized query. */
export interface Queryable {
  query<Row extends Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: Row[] }>;
}

/**
 * Opens a connection for one tool call, runs `work` inside a read-only
 * transaction, and always closes the connection.
 *
 * - A new connection per call, because a Worker must not keep state between
 *   requests (book lesson 17.4). Step 6 puts Hyperdrive in front to pool them.
 * - READ ONLY is a second guard: the role already has no write rights, and the
 *   transaction refuses writes too.
 * - statement_timeout stops a slow query from holding the request open.
 * - The error listener logs a dropped connection instead of letting it crash
 *   the request as an unhandled error.
 */
export async function withReadOnlyDatabase<T>(connectionString: string, work: (db: Queryable) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString });
  client.on("error", (error) => console.error(JSON.stringify({ event: "postgres_connection_error", message: error.message })));
  await client.connect();
  try {
    await client.query("BEGIN READ ONLY");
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
