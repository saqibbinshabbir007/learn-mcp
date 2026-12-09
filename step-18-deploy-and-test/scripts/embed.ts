// Loads a company's sales policies (one passage per rule) and embeds its
// product descriptions, with bge-m3 on Workers AI.
//
//   npm run embed -- <company ID> standard                       shared database
//   npm run embed -- <company ID> enterprise --target=enterprise  a dedicated company's database
//
// Embeds with bge-m3 through Wrangler's login (scripts/lib/script-embedder.ts),
// or with WORKERS_AI_API_TOKEN from the git-ignored .env if it is set. The token
// has a name Wrangler does not read, so it is never used for deploys.
import pg from "pg";
import { POLICY_SETS, type PolicySet } from "../data/policies.ts";
import { selectDatabases } from "./lib/databases.ts";
import { embedProducts, loadPolicySet } from "./lib/load-policies.ts";
import { scriptEmbedder } from "./lib/script-embedder.ts";

const [orgId, set] = process.argv.slice(2).filter((arg) => !arg.startsWith("--"));
if (!orgId || !/^[A-Za-z0-9_-]{8,64}$/.test(orgId) || !set || !(set in POLICY_SETS)) {
  console.error(`Usage: npm run embed -- <company ID> <${Object.keys(POLICY_SETS).join("|")}> [--target=<database>]`);
  process.exit(1);
}
const [database] = selectDatabases(process.argv.filter((arg) => arg.startsWith("--target=") || arg === "--dev"));
const client = new pg.Client({ connectionString: database!.ownerUrl });
client.on("error", (error) => console.error(`connection error: ${error.message}`));
await client.connect();
const { embedder, close } = await scriptEmbedder();
try {
  const passages = await loadPolicySet(client, orgId, set as PolicySet, embedder);
  const products = await embedProducts(client, orgId, embedder);
  console.log(`[${database!.name}] ${orgId}: ${passages} policy passages (${set}) and ${products} product descriptions embedded.`);
} finally {
  await client.end();
  await close();
}
