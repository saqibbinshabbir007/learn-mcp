// Applies the numbered SQL files in db/migrations/ to a Postgres database, in
// order, once each. Each file runs in its own transaction together with the row
// that records it, so a file either applies fully and is recorded, or not at all.
// Used by `npm run db:migrate` and by the test setup.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const MIGRATIONS_DIR = fileURLToPath(new URL("../../db/migrations/", import.meta.url).href);
const FILE_NAME = /^\d{4}_[a-z0-9_]+\.sql$/;

export function migrationFiles(): string[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((name) => FILE_NAME.test(name))
    .sort();
}

export async function applyMigrations(connectionString: string, log: (line: string) => void = () => {}): Promise<string[]> {
  const client = new pg.Client({ connectionString });
  client.on("error", (error) => log(`connection error: ${error.message}`));
  await client.connect();
  const applied: string[] = [];
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS public.schema_migrations (
        version    text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`);
    // One runner at a time: a second copy waits here instead of applying twice.
    await client.query("SELECT pg_advisory_lock(hashtext('stockroom_schema_migrations'))");
    const { rows } = await client.query<{ version: string }>("SELECT version FROM public.schema_migrations");
    const done = new Set(rows.map((row) => row.version));

    for (const file of migrationFiles()) {
      if (done.has(file)) continue;
      const sql = readFileSync(join(MIGRATIONS_DIR, file), "utf8");
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO public.schema_migrations (version) VALUES ($1)", [file]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw new Error(`${file} failed: ${(error as Error).message}`);
      }
      applied.push(file);
      log(`applied ${file}`);
    }
  } finally {
    await client.end();
  }
  return applied;
}
