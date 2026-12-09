// Runs SQL against the step-20-dev branch and prints each result as a table.
// For exploring designs and anomalies while building, never for the main branch.
//
//   node --env-file=.env scripts/query.ts db/queries/anomalies.sql
import { readFileSync } from "node:fs";
import pg from "pg";

const file = process.argv[2];
if (!file) {
  console.error("Usage: node --env-file=.env scripts/query.ts <file.sql>");
  process.exit(1);
}
const connectionString = process.env.DEV_MIGRATION_DATABASE_URL;
if (!connectionString) {
  console.error("DEV_MIGRATION_DATABASE_URL is not set in .env.");
  process.exit(1);
}

// Statements are separated by a semicolon at the end of a line; a line that
// starts with "-- " right before a statement is printed as its heading.
const statements = readFileSync(file, "utf8").split(/;\s*\n/).map((part) => part.trim()).filter(Boolean);
const client = new pg.Client({ connectionString });
client.on("error", (error) => console.error(`connection error: ${error.message}`));
await client.connect();
try {
  for (const statement of statements) {
    const heading = statement.split("\n").filter((line) => line.startsWith("-- ")).map((line) => line.slice(3)).join(" ");
    const result = await client.query(statement);
    if (heading) console.log(`\n${heading}`);
    console.table(result.rows);
  }
} finally {
  await client.end();
}
