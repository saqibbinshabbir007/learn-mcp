// A real Postgres with pgvector for the test run. Tests hit real SQL, not a
// mock, so a wrong statement fails here instead of in Claude.
//
// The server is a pgvector container (see npm run test:db), or the service
// container in CI, given by PG_TEST_URL as its superuser. Each run creates two
// fresh databases on it, the shared one and a stand-in for an enterprise
// company's own Neon project, applies the migrations to both, and drops them
// at the end. Runs in Node, from vitest.config.ts and test/global-setup.ts.
import pg from "pg";
import { applyMigrations } from "../scripts/lib/migrations.ts";

export const DEFAULT_PG_TEST_URL = "postgresql://postgres@127.0.0.1:54329/postgres";

export interface TestPostgres {
  /** The server's superuser on the shared test database. Only for planting bugs inside rolled-back transactions. */
  superUrl: string;
  /** stockroom_owner: owns the tables and runs migrations. Like neondb_owner on Neon it is not a superuser but has BYPASSRLS. */
  ownerUrl: string;
  /** stockroom_app: the connector role from migration 0006, which the Worker uses through Hyperdrive. */
  appUrl: string;
  enterpriseOwnerUrl: string;
  enterpriseAppUrl: string;
  /** The two database names, for dropping them afterwards. */
  databases: string[];
}

function withDatabase(url: string, database: string, user?: string, password?: string): string {
  const next = new URL(url);
  next.pathname = `/${database}`;
  if (user) next.username = user;
  // Hyperdrive needs a password in the URL; the test server uses trust auth and ignores it.
  next.password = password ?? "";
  return next.toString();
}

async function asSuperuser<T>(url: string, work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: url });
  client.on("error", () => {});
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

export async function startTestPostgres(serverUrl = process.env.PG_TEST_URL ?? DEFAULT_PG_TEST_URL): Promise<TestPostgres> {
  const run = crypto.randomUUID().slice(0, 8);
  const shared = `stockroom_${run}`;
  const enterprise = `stockroom_enterprise_${run}`;

  try {
    await asSuperuser(serverUrl, async (admin) => {
      // Roles belong to the whole server, so they are made once and reused by later runs.
      await admin.query(`DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_owner') THEN
          CREATE ROLE stockroom_owner LOGIN CREATEROLE BYPASSRLS;
        END IF;
      END $$`);
      await admin.query(`CREATE DATABASE ${shared} OWNER stockroom_owner`);
      await admin.query(`CREATE DATABASE ${enterprise} OWNER stockroom_owner`);
    });
  } catch (error) {
    throw new Error(
      `No test Postgres at ${new URL(serverUrl).host}. Start one with "npm run test:db" (Docker), or set PG_TEST_URL. (${(error as Error).message})`,
    );
  }

  // pgvector is not a trusted extension, so the superuser creates it first,
  // as neon_superuser does on Neon. The migration's CREATE EXTENSION IF NOT EXISTS then does nothing.
  for (const database of [shared, enterprise]) {
    await asSuperuser(withDatabase(serverUrl, database), (admin) => admin.query("CREATE EXTENSION IF NOT EXISTS vector"));
  }

  // The same numbered migrations on both databases, as npm run db:migrate:all does.
  const ownerUrl = withDatabase(serverUrl, shared, "stockroom_owner");
  const enterpriseOwnerUrl = withDatabase(serverUrl, enterprise, "stockroom_owner");
  await applyMigrations(ownerUrl);
  await applyMigrations(enterpriseOwnerUrl);

  return {
    superUrl: withDatabase(serverUrl, shared),
    ownerUrl,
    appUrl: withDatabase(serverUrl, shared, "stockroom_app", "test-only"),
    enterpriseOwnerUrl,
    enterpriseAppUrl: withDatabase(serverUrl, enterprise, "stockroom_app", "test-only"),
    databases: [shared, enterprise],
  };
}

export async function stopTestPostgres(databases: string[], serverUrl = process.env.PG_TEST_URL ?? DEFAULT_PG_TEST_URL): Promise<void> {
  await asSuperuser(serverUrl, async (admin) => {
    for (const database of databases) {
      if (/^stockroom_(enterprise_)?[0-9a-f]{8}$/.test(database)) await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
    }
  });
}
