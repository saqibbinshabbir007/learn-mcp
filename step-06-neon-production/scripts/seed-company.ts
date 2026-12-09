// Copies the demo company's sales data into your own company, so the account
// you sign in with from Claude or ChatGPT has data to ask about.
//
//   npm run db:seed -- <your company ID>
//
// Find your company ID in D1 after signing in once:
//   npx wrangler d1 execute learn-mcp-step-06-auth --remote \
//     --command "SELECT o.id, o.name FROM organization o"
import pg from "pg";
import { DEMO_ORG_ID, copyCompany } from "./lib/copy-company.ts";

const target = process.argv[2];
const connectionString = process.env.MIGRATION_DATABASE_URL;
if (!target || !/^[A-Za-z0-9_-]{8,64}$/.test(target)) {
  console.error("Usage: npm run db:seed -- <company ID>");
  process.exit(1);
}
if (!connectionString) {
  console.error("MIGRATION_DATABASE_URL is not set in .env.");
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
