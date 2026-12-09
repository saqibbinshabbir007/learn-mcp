// A real Postgres for the test run, owned by the run: a fresh cluster in a
// temporary folder, on a free local port, with trust auth (it only listens on
// 127.0.0.1 and is deleted afterwards). Tests hit real SQL, not a mock, so a
// wrong statement fails here instead of in Claude.
//
// Needs PostgreSQL's initdb and pg_ctl. Set PG_BIN if they are not on PATH.
// Runs in Node, from vitest.config.ts and test/global-setup.ts.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { applyMigrations } from "../scripts/lib/migrations.ts";

const DEFAULT_BINS = ["C:/Program Files/PostgreSQL/18/bin", "/usr/lib/postgresql/18/bin", "/opt/homebrew/opt/postgresql@18/bin"];

function binary(name: string): string {
  const dirs = [process.env.PG_BIN, ...DEFAULT_BINS].filter((dir): dir is string => Boolean(dir));
  for (const dir of dirs) {
    for (const file of [join(dir, name), join(dir, `${name}.exe`)]) if (existsSync(file)) return file;
  }
  return name; // fall back to PATH
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}

async function waitUntilReady(url: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const client = new pg.Client({ connectionString: url });
    client.on("error", () => {});
    try {
      await client.connect();
      await client.end();
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw new Error("The test Postgres did not start within 10 seconds.");
}

export interface TestPostgres {
  dataDir: string;
  /** The cluster's superuser. Only for planting bugs inside rolled-back transactions. */
  superUrl: string;
  /** stockroom_owner: owns the tables and runs migrations. Like neondb_owner on Neon it is not a superuser but has BYPASSRLS. */
  ownerUrl: string;
  /** stockroom_app: the connector role from migration 0006, which the Worker uses through Hyperdrive. */
  appUrl: string;
  /** A second database in the same cluster, standing in for an enterprise company's own Neon project. */
  enterpriseOwnerUrl: string;
  enterpriseAppUrl: string;
}

export async function startTestPostgres(): Promise<TestPostgres> {
  const dataDir = mkdtempSync(join(tmpdir(), "stockroom-pg-"));
  const init = spawnSync(binary("initdb"), ["-D", dataDir, "-U", "postgres", "-A", "trust", "-E", "UTF8", "--no-sync"], {
    encoding: "utf8",
  });
  if (init.status !== 0) throw new Error(`initdb failed: ${init.stderr || init.error?.message}`);

  const port = await freePort();
  // stdio "ignore" matters: the server process would otherwise hold the pipe open.
  const child = spawn(
    binary("pg_ctl"),
    ["-D", dataDir, "-o", `-p ${port} -c listen_addresses=127.0.0.1 -c fsync=off`, "-l", join(dataDir, "server.log"), "start"],
    { stdio: "ignore", detached: true },
  );
  child.unref();

  const base = `127.0.0.1:${port}`;
  const superUrl = `postgresql://postgres@${base}/postgres`;
  await waitUntilReady(superUrl);

  // The same two-role setup as on Neon: an owner that is not a superuser (so
  // REVOKE TRUNCATE really takes the right away) but has BYPASSRLS, and a
  // database it owns. Migration 0006 then creates stockroom_app.
  const admin = new pg.Client({ connectionString: superUrl });
  await admin.connect();
  await admin.query("CREATE ROLE stockroom_owner LOGIN CREATEROLE BYPASSRLS");
  await admin.query("CREATE DATABASE stockroom OWNER stockroom_owner");
  await admin.query("CREATE DATABASE stockroom_enterprise OWNER stockroom_owner");
  await admin.end();

  // The same numbered migrations on both databases, as npm run db:migrate:all does.
  const ownerUrl = `postgresql://stockroom_owner@${base}/stockroom`;
  const enterpriseOwnerUrl = `postgresql://stockroom_owner@${base}/stockroom_enterprise`;
  await applyMigrations(ownerUrl);
  await applyMigrations(enterpriseOwnerUrl);

  return {
    dataDir,
    superUrl: `postgresql://postgres@${base}/stockroom`,
    ownerUrl,
    // Hyperdrive needs a password in the URL; trust auth ignores it.
    appUrl: `postgresql://stockroom_app:test-only@${base}/stockroom`,
    enterpriseOwnerUrl,
    enterpriseAppUrl: `postgresql://stockroom_app:test-only@${base}/stockroom_enterprise`,
  };
}

export function stopTestPostgres(dataDir: string): void {
  spawnSync(binary("pg_ctl"), ["-D", dataDir, "-m", "immediate", "stop"], { stdio: "ignore" });
  rmSync(dataDir, { recursive: true, force: true });
}
