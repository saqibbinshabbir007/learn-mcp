// Adds the demo inventory (suppliers, products, stock and purchase orders) to
// your own company, so the account you sign in with from Claude or ChatGPT has
// a stockroom to ask about. Run it once per company.
//
//   npm run db:seed -- <your company ID>                       shared database
//
// Find your company ID in D1 after signing in once:
//   npx wrangler d1 execute learn-mcp-step-21-auth --remote \
//     --command "SELECT o.id, o.name FROM organization o"
import pg from "pg";
import { seedDemoInventory } from "./lib/demo-inventory.ts";
import { selectDatabases } from "./lib/databases.ts";

const target = process.argv.slice(2).find((arg) => !arg.startsWith("--"));
const [database] = selectDatabases(process.argv.filter((arg) => arg.startsWith("--target=")));
const connectionString = database?.ownerUrl;
if (!target || !/^[A-Za-z0-9_-]{8,64}$/.test(target)) {
  console.error("Usage: npm run db:seed -- <company ID>");
  process.exit(1);
}
if (!connectionString) {
  console.error("No connection string for that database in .env.");
  process.exit(1);
}

const client = new pg.Client({ connectionString });
client.on("error", (error) => console.error(`connection error: ${error.message}`));
await client.connect();
try {
  const rows = await seedDemoInventory(client, target);
  console.log(`Added ${rows} rows of demo inventory to company ${target}.`);
} finally {
  await client.end();
}
