// npm run eval:retrieval: the retrieval question set with the real model
// (bge-m3 on Workers AI), against the step-16-dev branch. Prints each answer,
// found-in-top-three and correct abstentions at the chosen threshold, and the
// same two numbers across a range of thresholds, to tune it.
//
//   npm run eval:retrieval
//   npm run eval:retrieval -- --embedder=test    the CI embedder, for comparison
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { testEmbedder, toSql } from "../src/search/embed.ts";
import { POLICY_THRESHOLD, PRODUCT_THRESHOLD, SEARCH_PRODUCTS_SQL } from "../src/search/policies.ts";
import { containsPattern } from "../src/sales/orders.ts";
import { DEMO_ORG_ID } from "./lib/copy-company.ts";
import { embedProducts } from "./lib/load-policies.ts";
import { selectDatabases } from "./lib/databases.ts";
import { loadEvalCompanies, runEval, type EvalSet } from "./lib/retrieval-eval.ts";
import { scriptEmbedder } from "./lib/script-embedder.ts";

const set = JSON.parse(readFileSync(fileURLToPath(new URL("../evals/retrieval.json", import.meta.url).href), "utf8")) as EvalSet;
const useTest = process.argv.includes("--embedder=test");
const { embedder, close } = useTest ? { embedder: testEmbedder, close: async () => {} } : await scriptEmbedder();
const [database] = selectDatabases(["--dev"]);
const client = new pg.Client({ connectionString: database!.ownerUrl });
client.on("error", (error) => console.error(`connection error: ${error.message}`));
await client.connect();
try {
  await loadEvalCompanies(client, set, embedder);
  const threshold = POLICY_THRESHOLD[embedder.name];
  const report = await runEval(client, set, embedder, threshold);
  console.table(report.rows.map(({ company, ...row }) => ({ ...row, company: company.replace("org_eval_", "") })));
  console.log(`${report.embedder}, threshold ${threshold}: found in top three ${report.foundInTopThree}/${report.answerable}, correct abstentions ${report.correctAbstentions}/${report.offTopic}`);
  console.log("\nThreshold sweep:");
  for (let t = 0.3; t <= 0.701; t += 0.05) {
    const r = await runEval(client, set, embedder, Math.round(t * 100) / 100);
    console.log(`  ${r.threshold.toFixed(2)}  found ${r.foundInTopThree}/${r.answerable}  abstained ${r.correctAbstentions}/${r.offTopic}`);
  }

  // Products by meaning, and search by words beside it for product codes.
  await embedProducts(client, DEMO_ORG_ID, embedder);
  const productQuestions: [string, string | null][] = [
    ["something for making biryani", "Basmati Rice 5kg|Sella Rice 5kg"],
    ["flour for naan and samosas", "Maida 5kg"],
    ["what makes a curry hot", "Red Chilli Powder 400g"],
    ["a light drink after dinner", "Green Tea 100 bags"],
    ["a phone charger", null],
    // Product-code style questions, where the user types the name or size.
    ["Maida 5kg", "Maida 5kg"],
    ["950g", "Black Tea 950g"],
    ["800g", "Iodized Salt 800g"],
  ];
  const vectors = await embedder.embed(productQuestions.map(([q]) => q));
  console.log(`
Products (threshold ${PRODUCT_THRESHOLD[embedder.name]}):`);
  for (const [i, [question, expected]] of productQuestions.entries()) {
    await client.query("BEGIN READ ONLY");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [DEMO_ORG_ID]);
    const hybrid = (await client.query(SEARCH_PRODUCTS_SQL, [DEMO_ORG_ID, toSql(vectors[i]!), 3, containsPattern(question)])).rows as { product: string; similarity: number; name_match: boolean }[];
    // Meaning alone: the same query with a pattern that never matches a name.
    const meaning = (await client.query(SEARCH_PRODUCTS_SQL, [DEMO_ORG_ID, toSql(vectors[i]!), 3, "no product name contains this text"])).rows as { product: string; similarity: number }[];
    const words = (await client.query("SELECT name FROM products WHERE org_id = $1 AND name ILIKE '%' || $2 || '%' ORDER BY name LIMIT 3", [DEMO_ORG_ID, question])).rows as { name: string }[];
    await client.query("COMMIT");
    const pick = (rows: { product: string; similarity: number; name_match?: boolean }[]) => {
      const top = rows[0];
      return top && (top.name_match || top.similarity >= PRODUCT_THRESHOLD[embedder.name]) ? top.product : "abstain";
    };
    const judge = (got: string) => (expected === null ? got === "abstain" : expected.split("|").includes(got)) ? "pass" : "FAIL";
    const byMeaning = pick(meaning);
    const byHybrid = pick(hybrid);
    console.log(
      `  ${JSON.stringify(question)}: meaning ${judge(byMeaning)} ${byMeaning} (${meaning[0]?.similarity}), ` +
        `words ${words.map((w) => w.name).join(", ") || "none"}, hybrid ${judge(byHybrid)} ${byHybrid}`,
    );
  }
} finally {
  await client.end();
  await close();
}
