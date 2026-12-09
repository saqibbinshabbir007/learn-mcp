// The retrieval eval: loads the two policy sets for two eval companies, asks
// every question as its company, and scores the answers. Shared by
// npm run eval:retrieval (bge-m3, on my machine) and the CI test (test embedder).
import type { PolicySet } from "../../data/policies.ts";
import type { Embedder } from "../../src/search/embed.ts";
import { searchPolicies } from "../../src/search/policies.ts";
import { loadPolicySet } from "./load-policies.ts";

export interface EvalQuestion {
  company: string;
  question: string;
  expect: "abstain" | { document: string; line: number };
}

export interface EvalSet {
  companies: Record<string, PolicySet>;
  questions: EvalQuestion[];
}

export interface EvalRow {
  company: string;
  question: string;
  expected: string;
  got: string;
  best: number | null;
  /** Similarity of the expected passage, if it was among the three nearest. */
  expectedSimilarity: number | null;
  pass: boolean;
}

export interface EvalReport {
  embedder: string;
  threshold: number;
  /** Answerable questions whose expected passage came back in the top three, above the threshold. */
  foundInTopThree: number;
  answerable: number;
  /** Off-topic questions that abstained. */
  correctAbstentions: number;
  offTopic: number;
  rows: EvalRow[];
}

type Db = Parameters<typeof loadPolicySet>[0];

export async function loadEvalCompanies(db: Db, set: EvalSet, embedder: Embedder): Promise<void> {
  for (const [orgId, policies] of Object.entries(set.companies)) await loadPolicySet(db, orgId, policies, embedder);
}

/** Asks every question. Run loadEvalCompanies first. */
export async function runEval(db: Db, set: EvalSet, embedder: Embedder, threshold: number): Promise<EvalReport> {
  const vectors = await embedder.embed(set.questions.map((q) => q.question));
  const rows: EvalRow[] = [];
  for (const [i, q] of set.questions.entries()) {
    await db.query("BEGIN READ ONLY");
    await db.query("SELECT set_config('app.tenant_id', $1, true)", [q.company]);
    // Search without the threshold first, to see the raw similarities, then apply it.
    const raw = await searchPolicies(db as never, q.company, vectors[i]!, -1);
    await db.query("COMMIT");
    const kept = raw.passages.filter((p) => p.similarity >= threshold);
    const expected = q.expect === "abstain" ? "abstain" : `${q.expect.document}:${q.expect.line}`;
    const hit = q.expect === "abstain" ? undefined : raw.passages.find((p) => p.document === (q.expect as { document: string }).document && p.line === (q.expect as { line: number }).line);
    const pass = q.expect === "abstain" ? kept.length === 0 : kept.some((p) => p === hit);
    rows.push({
      company: q.company,
      question: q.question,
      expected,
      got: kept.length === 0 ? "abstain" : kept.map((p) => `${p.document}:${p.line}`).join(" "),
      best: raw.best,
      expectedSimilarity: hit?.similarity ?? null,
      pass,
    });
  }
  const answerable = set.questions.filter((q) => q.expect !== "abstain").length;
  return {
    embedder: embedder.name,
    threshold,
    foundInTopThree: rows.filter((r, i) => set.questions[i]!.expect !== "abstain" && r.pass).length,
    answerable,
    correctAbstentions: rows.filter((r, i) => set.questions[i]!.expect === "abstain" && r.pass).length,
    offTopic: set.questions.length - answerable,
    rows,
  };
}
