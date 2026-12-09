// Loads a policy set and product embeddings for one company. No Node-only
// imports, so the scripts (on my machine) and the tests (in workerd) share it.
import { POLICY_SETS, type PolicySet } from "../../data/policies.ts";
import { toSql, type Embedder } from "../../src/search/embed.ts";
import { replaceDocument, ruleProblem, splitRules } from "../../src/search/policies.ts";
import type { SqlRunner } from "./copy-company.ts";

type Db = SqlRunner & { query(sql: string, params?: unknown[]): Promise<{ rows: any[]; rowCount: number | null }> }; // eslint-disable-line @typescript-eslint/no-explicit-any -- pg row shapes vary per query

async function inTenant<T>(db: Db, orgId: string, work: () => Promise<T>): Promise<T> {
  await db.query("BEGIN");
  try {
    // Row-level security is forced for every role, so the owner sets the company too.
    await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const result = await work();
    await db.query("COMMIT");
    return result;
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  }
}

/** Splits, embeds and stores every document of a set for the company, replacing earlier versions. Returns the passage count. */
export async function loadPolicySet(db: Db, orgId: string, set: PolicySet, embedder: Embedder): Promise<number> {
  const documents = POLICY_SETS[set].map((document) => {
    const rules = splitRules(document.text);
    const problem = ruleProblem(rules);
    if (problem) throw new Error(`${set}/${document.slug}: ${problem}`);
    return { document, rules };
  });
  // Embed everything before opening the transaction.
  const vectors = await embedder.embed(documents.flatMap(({ rules }) => rules.map((rule) => rule.content)));
  let offset = 0;
  return inTenant(db, orgId, async () => {
    let total = 0;
    for (const { document, rules } of documents) {
      const saved = await replaceDocument(db as never, orgId, document, rules, vectors.slice(offset, offset + rules.length));
      offset += rules.length;
      total += saved.passages;
    }
    return total;
  });
}

/** Embeds every product description of the company. Returns how many were embedded. */
export async function embedProducts(db: Db, orgId: string, embedder: Embedder): Promise<number> {
  const products = await inTenant(db, orgId, async () =>
    (await db.query("SELECT product_id::text AS id, description FROM products WHERE org_id = $1 ORDER BY product_id", [orgId])).rows as {
      id: string;
      description: string;
    }[],
  );
  if (products.length === 0) return 0;
  const vectors = await embedder.embed(products.map((product) => product.description));
  return inTenant(db, orgId, async () => {
    await db.query(
      `UPDATE products p SET description_embedding = v.embedding::vector
       FROM unnest($2::bigint[], $3::text[]) AS v(id, embedding)
       WHERE p.org_id = $1 AND p.product_id = v.id`,
      [orgId, products.map((product) => product.id), vectors.map(toSql)],
    );
    return products.length;
  });
}
