// Copies the demo company's sales data into your own company, so the account
// you sign in with from Claude or ChatGPT has data to ask about.
//
//   npm run db:seed -- <your company ID>                       shared database
//   npm run db:seed -- <your company ID> --target=enterprise   a dedicated company's database
//
// Find your company ID in D1 after signing in once:
//   npx wrangler d1 execute learn-mcp-step-09-auth --remote \
//     --command "SELECT o.id, o.name FROM organization o"
import pg from "pg";
import { DEMO_ORG_ID, copyCompany } from "./lib/copy-company.ts";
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
  const rows = await copyCompany(client, DEMO_ORG_ID, target);
  console.log(`Copied ${rows} rows of demo sales data into company ${target}.`);
} finally {
  await client.end();
}
