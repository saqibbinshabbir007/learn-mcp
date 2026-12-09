// Every database this server's data lives in, read from the git-ignored .env.
//
//   MIGRATION_DATABASE_URL                     the shared database (Neon branch step-19)
//   DEV_MIGRATION_DATABASE_URL                 the shared dev branch (step-19-dev)
//   TENANT_<NAME>_MIGRATION_DATABASE_URL       a dedicated company's own Neon database
//   TENANT_<NAME>_APP_PASSWORD                 stockroom_app's password there
//
// The owner connection strings never reach the Worker: it gets one Hyperdrive
// binding per database (HYPERDRIVE, HYPERDRIVE_TENANT_<NAME>).

export interface Database {
  /** shared, dev, or the tenant name in lower case (for example enterprise). */
  name: string;
  ownerUrl: string;
  appPassword: string | undefined;
}

export function databases(env: NodeJS.ProcessEnv = process.env): Database[] {
  const list: Database[] = [];
  if (env.MIGRATION_DATABASE_URL) list.push({ name: "shared", ownerUrl: env.MIGRATION_DATABASE_URL, appPassword: env.APP_PASSWORD });
  if (env.DEV_MIGRATION_DATABASE_URL) list.push({ name: "dev", ownerUrl: env.DEV_MIGRATION_DATABASE_URL, appPassword: env.APP_PASSWORD });
  for (const [key, value] of Object.entries(env)) {
    const match = /^TENANT_([A-Z0-9_]+)_MIGRATION_DATABASE_URL$/.exec(key);
    if (match && value) list.push({ name: match[1]!.toLowerCase(), ownerUrl: value, appPassword: env[`TENANT_${match[1]}_APP_PASSWORD`] });
  }
  return list;
}

/** Picks databases from --target=<name> (repeatable) or --all. Default: shared. */
export function selectDatabases(argv: string[]): Database[] {
  const all = databases();
  if (argv.includes("--all")) return all.filter((db) => db.name !== "dev").concat(all.filter((db) => db.name === "dev"));
  const wanted = argv.filter((arg) => arg.startsWith("--target=")).map((arg) => arg.slice("--target=".length));
  if (argv.includes("--dev")) wanted.push("dev");
  const names = wanted.length > 0 ? wanted : ["shared"];
  const chosen = all.filter((db) => names.includes(db.name));
  const missing = names.filter((name) => !chosen.some((db) => db.name === name));
  if (missing.length > 0) throw new Error(`No connection string in .env for: ${missing.join(", ")}`);
  return chosen;
}
