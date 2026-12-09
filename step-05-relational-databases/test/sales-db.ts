import { env } from "cloudflare:workers";
import { Client } from "pg";
import { DEMO_ORG_ID, copyCompany } from "../scripts/lib/copy-company.ts";

// Test-only access to Postgres as the owner, to set up data the way the seed
// script does. The Worker under test never gets this URL.
const adminUrl = (env as unknown as { TEST_ADMIN_DATABASE_URL: string }).TEST_ADMIN_DATABASE_URL;

export async function withAdmin<T>(work: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: adminUrl });
  client.on("error", () => {});
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

/** Gives a company the demo sales data, as `npm run db:seed` does. */
export const seedDemoData = (orgId: string) => withAdmin((client) => copyCompany(client, DEMO_ORG_ID, orgId));
