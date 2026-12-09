// Writes the full SQL schema Better Auth needs for the plugins this server uses,
// into scripts/auth-schema.sql. Compare it with migrations/ after changing a
// plugin, and add a new numbered migration for anything missing.
// It builds the same auth config as the Worker against an empty in-memory
// SQLite database, so every table counts as new. It never touches D1.
//
// Run with: npm run auth:schema
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { getMigrations } from "better-auth/db/migration";
import { createAuth } from "../src/auth/auth.ts";
import { fetchClientMetadataResource } from "../src/auth/cimd-fetch.ts";

const auth = createAuth({
  database: new DatabaseSync(":memory:"),
  baseURL: "http://localhost:8787",
  secret: "schema-generation-placeholder-not-used-at-runtime",
  fetchClientMetadataResource,
});

const { compileMigrations } = await getMigrations(auth.options);
const sql = await compileMigrations();
writeFileSync(fileURLToPath(new URL("./auth-schema.sql", import.meta.url).href), `${sql.trim()}\n`);
console.log("Wrote scripts/auth-schema.sql");
