// Applies db/migrations/ to one or more of the server's databases, in order,
// once each. The same numbered files run everywhere, so the shared database and
// every dedicated company database always have the same schema.
//
//   npm run db:migrate                       the shared database (step-17 branch)
//   npm run db:migrate:dev                   the shared dev branch
//   npm run db:migrate -- --target=enterprise  one dedicated company database
//   npm run db:migrate:all                   every database in .env, shared first
import { applyMigrations, migrationFiles } from "./lib/migrations.ts";
import { selectDatabases } from "./lib/databases.ts";

let failed = false;
for (const db of selectDatabases(process.argv)) {
  try {
    const applied = await applyMigrations(db.ownerUrl, (line) => console.log(`[${db.name}] ${line}`));
    console.log(
      applied.length === 0
        ? `[${db.name}] nothing to apply: all ${migrationFiles().length} migrations are already recorded.`
        : `[${db.name}] applied ${applied.length} migration(s).`,
    );
  } catch (error) {
    // Keep going, so one broken database does not hide the state of the others.
    failed = true;
    console.error(`[${db.name}] ${(error as Error).message}`);
  }
}
process.exit(failed ? 1 : 0);
