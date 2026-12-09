// Puts a company on the dedicated tier: its data then lives in its own Neon
// database, reached through its own Hyperdrive binding.
//
//   npm run tenant:dedicate -- <company ID> <tenant name> [--seed]
//
// For example `npm run tenant:dedicate -- 9fK2... enterprise --seed` uses
// TENANT_ENTERPRISE_MIGRATION_DATABASE_URL from .env and the Worker binding
// HYPERDRIVE_TENANT_ENTERPRISE, and copies the demo data into that database.
//
// It only moves a company that has no sales data in the shared database yet.
// Moving a company with data means copying and checking it first; that is a
// planned migration, not a one-line command.
import { spawnSync } from "node:child_process";
import pg from "pg";
import { DEMO_ORG_ID, copyCompany } from "./lib/copy-company.ts";
import { selectDatabases } from "./lib/databases.ts";

const [orgId, tenant] = process.argv.slice(2).filter((arg) => !arg.startsWith("--"));
if (!orgId || !/^[A-Za-z0-9_-]{8,64}$/.test(orgId) || !tenant || !/^[a-z0-9_]+$/.test(tenant)) {
  console.error("Usage: npm run tenant:dedicate -- <company ID> <tenant name> [--seed]");
  process.exit(1);
}
const binding = `HYPERDRIVE_TENANT_${tenant.toUpperCase()}`;
const [shared] = selectDatabases(["--target=shared"]);
const [dedicated] = selectDatabases([`--target=${tenant}`]);

async function withTenant<T>(url: string, work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: url });
  client.on("error", (error) => console.error(`connection error: ${error.message}`));
  await client.connect();
  try {
    await client.query("BEGIN");
    // Row-level security is forced for every role, so the owner sets the company too.
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
}

await withTenant(shared!.ownerUrl, async (client) => {
  const { rows } = await client.query("SELECT 1 FROM orders WHERE org_id = $1 LIMIT 1", [orgId]);
  if (rows.length > 0) throw new Error(`Company ${orgId} already has sales data in the shared database; nothing was changed.`);
  await client.query(
    `INSERT INTO tenants (org_id, tier, hyperdrive_binding) VALUES ($1, 'dedicated', $2)
     ON CONFLICT (org_id) DO UPDATE SET tier = 'dedicated', hyperdrive_binding = $2, updated_at = now()`,
    [orgId, binding],
  );
});
console.log(`Company ${orgId} now uses ${binding}.`);

if (process.argv.includes("--seed")) {
  const client = new pg.Client({ connectionString: dedicated!.ownerUrl });
  await client.connect();
  try {
    console.log(`Copied ${await copyCompany(client, DEMO_ORG_ID, orgId)} rows of demo data into the ${tenant} database.`);
  } finally {
    await client.end();
  }
}

// The Worker caches each company's placement for five minutes; clear it so the move applies now.
const key = `org:${orgId}:placement`;
const cleared = spawnSync("npx", ["wrangler", "kv", "key", "delete", "--binding", "CACHE", "--remote", key], { stdio: "ignore", shell: true });
console.log(cleared.status === 0 ? `Cleared the cached placement (${key}).` : `Could not clear ${key}; the move applies within five minutes.`);
