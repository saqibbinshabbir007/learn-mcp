// Sets the password of stockroom_app, the connector role that migration 0006
// creates, on each chosen database, and checks the role has none of the powers
// it must not have. Run it after the migrations:
//
//   npm run db:app-password                        the shared database
//   npm run db:app-password -- --dev               the shared dev branch
//   npm run db:app-password -- --target=enterprise a dedicated company database
//
// Passwords come from .env (APP_PASSWORD, TENANT_<NAME>_APP_PASSWORD) and never
// go in a migration.
import pg from "pg";
import { selectDatabases } from "./lib/databases.ts";

for (const db of selectDatabases(process.argv)) {
  const password = db.appPassword;
  if (!password || password.length < 24) throw new Error(`[${db.name}] set a password of at least 24 characters in .env`);
  const client = new pg.Client({ connectionString: db.ownerUrl });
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
    console.log(`[${db.name}] stockroom_app is ready (no BYPASSRLS).`);
  } finally {
    await client.end();
  }
}
