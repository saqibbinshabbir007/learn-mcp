import { env } from "cloudflare:workers";
import { Client } from "pg";
import { DEMO_ORG_ID, copyCompany } from "../scripts/lib/copy-company.ts";

// Test-only database access. The Worker under test never gets these URLs: it
// reaches Postgres only through its Hyperdrive binding, as stockroom_app.
const urls = env as unknown as {
  TEST_OWNER_DATABASE_URL: string;
  TEST_APP_DATABASE_URL: string;
  TEST_SUPERUSER_DATABASE_URL: string;
  TEST_ENTERPRISE_OWNER_DATABASE_URL: string;
};

async function withClient<T>(connectionString: string, work: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString });
  client.on("error", () => {});
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

/** As stockroom_owner, which owns the tables and, like neondb_owner on Neon, has BYPASSRLS. */
export const withAdmin = <T>(work: (client: Client) => Promise<T>) => withClient(urls.TEST_OWNER_DATABASE_URL, work);

/** As the owner of the enterprise company's own database. */
export const withEnterpriseOwner = <T>(work: (client: Client) => Promise<T>) => withClient(urls.TEST_ENTERPRISE_OWNER_DATABASE_URL, work);

/**
 * Moves a new company to the dedicated tier, as scripts/dedicate-tenant.ts
 * does: a tenants row in the shared database naming the enterprise binding,
 * and the demo data in the enterprise database.
 */
export async function dedicateCompany(orgId: string, withDemoData = true): Promise<void> {
  await withAdmin(async (client) => {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    await client.query(
      "INSERT INTO tenants (org_id, tier, hyperdrive_binding) VALUES ($1, 'dedicated', 'HYPERDRIVE_TENANT_ENTERPRISE')",
      [orgId],
    );
    await client.query("COMMIT");
  });
  if (withDemoData) await withEnterpriseOwner((client) => copyCompany(client, DEMO_ORG_ID, orgId));
}

/** As stockroom_app, the connector role, on a plain connection (no company set). */
export const withApp = <T>(work: (client: Client) => Promise<T>) => withClient(urls.TEST_APP_DATABASE_URL, work);

/**
 * As the cluster's superuser, inside a transaction that is always rolled back.
 * Used to plant a bug (for example a weaker policy) and run the data matrix
 * against it, without the change ever being visible to other tests.
 */
export const inRolledBackTransaction = <T>(work: (client: Client) => Promise<T>) =>
  withClient(urls.TEST_SUPERUSER_DATABASE_URL, async (client) => {
    await client.query("BEGIN");
    try {
      return await work(client);
    } finally {
      await client.query("ROLLBACK");
    }
  });

/** Gives a company the demo sales data, as `npm run db:seed` does. */
export const seedDemoData = (orgId: string) => withAdmin((client) => copyCompany(client, DEMO_ORG_ID, orgId));

/** Marks every customer and product name of another company, so a leak shows up in any tool output. */
export const CANARY = "[other company]";

/**
 * Seeds a second company with the demo data, then renames its customers and
 * products and changes its emails, so nothing of it looks like the first one.
 */
export async function seedOtherCompany(orgId: string): Promise<void> {
  await seedDemoData(orgId);
  await withAdmin(async (client) => {
    await client.query(`UPDATE customers SET name = name || ' ${CANARY}', email = 'other-' || email WHERE org_id = $1`, [orgId]);
    await client.query(`UPDATE products SET name = name || ' ${CANARY}' WHERE org_id = $1`, [orgId]);
    await client.query(`UPDATE staging.flat_sales SET customer_name = customer_name || ' ${CANARY}' WHERE org_id = $1`, [orgId]);
  });
}
