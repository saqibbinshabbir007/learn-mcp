import { env } from "cloudflare:workers";
import { Client } from "pg";
import { seedDemoInventory } from "../scripts/lib/demo-inventory.ts";

// Test-only database access. The Worker under test never gets these URLs: it
// reaches Postgres only through its Hyperdrive binding, as stockroom_app.
const urls = env as unknown as {
  TEST_OWNER_DATABASE_URL: string;
  TEST_APP_DATABASE_URL: string;
  TEST_SUPERUSER_DATABASE_URL: string;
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

/** Gives a company the demo inventory, as `npm run db:seed` does. */
export const seedDemoData = (orgId: string) => withAdmin((client) => seedDemoInventory(client, orgId, "karachi"));

/** Marks every product and supplier name of the other sample company, so a leak shows up in any tool output. */
export const CANARY = "[other company]";

/** The second sample company: the same demo inventory, with CANARY in every product and supplier name. */
export const seedOtherCompany = (orgId: string) => withAdmin((client) => seedDemoInventory(client, orgId, "lahore"));

/** A company's stock on hand for one SKU, read as the owner (row-level security bypassed). */
export const onHand = (orgId: string, sku: string) =>
  withAdmin(async (client) =>
    (await client.query<{ on_hand: number }>(
      "SELECT s.on_hand FROM stock_on_hand s JOIN products p ON p.org_id = s.org_id AND p.product_id = s.product_id WHERE p.org_id = $1 AND p.sku = $2",
      [orgId, sku],
    )).rows[0]?.on_hand,
  );
