// Sets the password of stockroom_app, the connector role that migration 0006
// creates, and checks the role has none of the powers it must not have.
// Run it once per Neon branch, after the migrations:
//
//   node --env-file=.env scripts/set-app-password.ts          step-06 branch
//   node --env-file=.env scripts/set-app-password.ts --dev    step-06-dev branch
//
// The password comes from APP_PASSWORD in .env and never goes in a migration.
import pg from "pg";

const dev = process.argv.includes("--dev");
const connectionString = process.env[dev ? "DEV_MIGRATION_DATABASE_URL" : "MIGRATION_DATABASE_URL"];
const password = process.env.APP_PASSWORD;
if (!connectionString || !password || password.length < 24) {
  console.error("Set the branch's MIGRATION_DATABASE_URL and an APP_PASSWORD of at least 24 characters in .env.");
  process.exit(1);
}

const client = new pg.Client({ connectionString });
client.on("error", (error) => console.error(`connection error: ${error.message}`));
await client.connect();
try {
  // A password cannot be a bind parameter in ALTER ROLE, so the driver escapes it as a literal.
  await client.query(`ALTER ROLE stockroom_app WITH LOGIN PASSWORD ${client.escapeLiteral(password)}`);
  const { rows } = await client.query(
    `SELECT rolsuper, rolcreatedb, rolcreaterole, rolbypassrls,
            pg_has_role('stockroom_app', 'neon_superuser', 'member') AS neon_superuser
     FROM pg_roles WHERE rolname = 'stockroom_app'`,
  );
  const powers = Object.entries(rows[0] ?? {}).filter(([, value]) => value === true).map(([name]) => name);
  if (powers.length > 0) throw new Error(`stockroom_app has powers it must not have: ${powers.join(", ")}`);
  console.log(`stockroom_app is ready on the ${dev ? "step-06-dev" : "step-06"} branch (no BYPASSRLS).`);
} finally {
  await client.end();
}
