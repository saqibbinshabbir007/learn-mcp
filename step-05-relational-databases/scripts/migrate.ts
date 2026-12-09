// Applies db/migrations/ to the step's Neon branch.
//
//   npm run db:migrate        the step-05 branch (MIGRATION_DATABASE_URL)
//   npm run db:migrate:dev    the step-05-dev branch (DEV_MIGRATION_DATABASE_URL)
//
// Both URLs are the branch owner's connection strings and live in the
// git-ignored .env file. The Worker never sees them.
import { applyMigrations, migrationFiles } from "./lib/migrations.ts";

const variable = process.argv.includes("--dev") ? "DEV_MIGRATION_DATABASE_URL" : "MIGRATION_DATABASE_URL";
const connectionString = process.env[variable];
if (!connectionString) {
  console.error(`${variable} is not set. Add it to .env (see .env.example).`);
  process.exit(1);
}

const applied = await applyMigrations(connectionString, (line) => console.log(line));
console.log(
  applied.length === 0
    ? `Nothing to apply: all ${migrationFiles().length} migrations are already recorded.`
    : `Applied ${applied.length} migration(s).`,
);
