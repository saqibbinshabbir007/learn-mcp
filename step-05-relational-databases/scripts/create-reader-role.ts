// Creates (or updates) stockroom_reader, the read-only role the Worker uses,
// and grants it SELECT on the sales tables only. Run it once per Neon branch,
// after the migrations:
//
//   node --env-file=.env scripts/create-reader-role.ts          step-05 branch
//   node --env-file=.env scripts/create-reader-role.ts --dev    step-05-dev branch
//
// The password comes from READER_PASSWORD in .env. A role made with SQL, unlike
// one made in the Neon console, is not a member of neon_superuser, so it gets
// only the rights granted here.
import pg from "pg";

const variable = process.argv.includes("--dev") ? "DEV_MIGRATION_DATABASE_URL" : "MIGRATION_DATABASE_URL";
const connectionString = process.env[variable];
const password = process.env.READER_PASSWORD;
if (!connectionString || !password || password.length < 24) {
  console.error(`Set ${variable} and a READER_PASSWORD of at least 24 characters in .env.`);
  process.exit(1);
}

const client = new pg.Client({ connectionString });
client.on("error", (error) => console.error(`connection error: ${error.message}`));
await client.connect();
try {
  // Role names and passwords cannot be bind parameters, so the password is
  // escaped as a literal by the driver.
  const literal = client.escapeLiteral(password);
  const exists = await client.query("SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_reader'");
  await client.query(
    exists.rowCount
      ? `ALTER ROLE stockroom_reader WITH LOGIN PASSWORD ${literal}`
      : `CREATE ROLE stockroom_reader WITH LOGIN PASSWORD ${literal}`,
  );
  await client.query("GRANT USAGE ON SCHEMA public, staging TO stockroom_reader");
  await client.query("GRANT SELECT ON customers, categories, products, orders, order_items TO stockroom_reader");
  await client.query("GRANT SELECT ON staging.flat_sales TO stockroom_reader");
  // A new role has none of these powers by default. Check, so a mistake is loud.
  const { rows } = await client.query(
    `SELECT rolsuper, rolcreatedb, rolcreaterole, rolbypassrls,
            pg_has_role('stockroom_reader', 'neon_superuser', 'member') AS neon_superuser
     FROM pg_roles WHERE rolname = 'stockroom_reader'`,
  );
  const powers = Object.entries(rows[0] ?? {}).filter(([, value]) => value === true).map(([name]) => name);
  if (powers.length > 0) throw new Error(`stockroom_reader has powers it must not have: ${powers.join(", ")}`);
  console.log(`stockroom_reader is ready on the ${process.argv.includes("--dev") ? "step-05-dev" : "step-05"} branch.`);
} finally {
  await client.end();
}
