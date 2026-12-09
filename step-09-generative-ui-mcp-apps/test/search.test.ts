import { beforeAll, describe, expect, it } from "vitest";
import baseline from "../evals/baseline.json";
import retrieval from "../evals/retrieval.json";
import { POLICY_SETS } from "../data/policies";
import { checkVectors, DIMENSIONS, testEmbedder, testVector } from "../src/search/embed";
import { POLICY_THRESHOLD, ruleProblem, splitRules } from "../src/search/policies";
import { embedProducts, loadPolicySet } from "../scripts/lib/load-policies";
import { loadEvalCompanies, runEval, type EvalSet } from "../scripts/lib/retrieval-eval";
import { call } from "./mcp-client";
import { dedicateCompany, seedDemoData, withAdmin, withEnterpriseOwner } from "./sales-db";
import { newPerson, setRole, type Person } from "./tenancy/people";

// Search by meaning, with the deterministic test embedder (EMBEDDER=test in
// vitest.config.ts): no network, the same numbers every run.

const text = (reply: Awaited<ReturnType<typeof call>>) => reply.result?.content?.[0]?.text ?? "";
type Passage = { document: string; line: number; content: string; similarity: number };
const passagesOf = (reply: Awaited<ReturnType<typeof call>>) => (reply.result?.structuredContent?.passages ?? []) as Passage[];

const STANDARD_TEXT = POLICY_SETS.standard.map((d) => d.text).join("\n");
const ENTERPRISE_TEXT = POLICY_SETS.enterprise.map((d) => d.text).join("\n");

describe("embeddings", () => {
  it("gives every vector 1,024 numbers, the same for the same text", async () => {
    const [a, b] = await testEmbedder.embed(["Discount policy", "Discount policy"]);
    expect(a).toHaveLength(DIMENSIONS);
    expect(a).toEqual(b);
  });

  it("fails loudly on a vector of the wrong length or a missing one", () => {
    expect(() => checkVectors([new Array(768).fill(0)], 1)).toThrow(/1024 numbers/);
    expect(() => checkVectors([testVector("a")], 2)).toThrow(/Expected 2/);
    expect(() => checkVectors([[...testVector("a").slice(1), Number.NaN]], 1)).toThrow();
  });
});

describe("splitting a document into rules", () => {
  it("keeps each rule's own number as its line, and joins wrapped lines", () => {
    expect(splitRules("Returns\n1. First rule.\n2. Second rule\n   continues here.\n4. Fourth.")).toEqual([
      { line: 1, content: "First rule." },
      { line: 2, content: "Second rule continues here." },
      { line: 4, content: "Fourth." },
    ]);
  });

  it("numbers plain lines from 1, and reports documents it cannot store", () => {
    expect(splitRules("Pay on time.\n\nKeep receipts.")).toEqual([
      { line: 1, content: "Pay on time." },
      { line: 2, content: "Keep receipts." },
    ]);
    expect(ruleProblem([])).toMatch(/no rules/);
    expect(ruleProblem(Array.from({ length: 41 }, (_, i) => ({ line: i + 1, content: "x" })))).toMatch(/limit is 40/);
    expect(ruleProblem([{ line: 1, content: "x".repeat(1001) }])).toMatch(/limit is 1000/);
    expect(ruleProblem([{ line: 1, content: "a" }, { line: 1, content: "b" }])).toMatch(/same number/);
  });
});

describe("search_sales_policy and find_products", () => {
  let shared: Person; // standard policies, shared tier
  let dedicated: Person; // enterprise policies, dedicated tier (step 7)

  beforeAll(async () => {
    shared = await newPerson("Sana Shah");
    dedicated = await newPerson("Bilal Baig");
    await seedDemoData(shared.orgId);
    await dedicateCompany(dedicated.orgId);
    await withAdmin(async (client) => {
      await loadPolicySet(client, shared.orgId, "standard", testEmbedder);
      await embedProducts(client, shared.orgId, testEmbedder);
    });
    await withEnterpriseOwner((client) => loadPolicySet(client, dedicated.orgId, "enterprise", testEmbedder));
  });

  it("returns cited passages from the company's own rules", async () => {
    const reply = await call(shared.token, "search_sales_policy", { question: "What discount can sales staff give without approval?" });
    expect(reply.result?.structuredContent?.abstained).toBe(false);
    const passages = passagesOf(reply);
    expect(passages.length).toBeGreaterThan(0);
    expect(passages.length).toBeLessThanOrEqual(3);
    expect(passages[0]).toMatchObject({ document: "discounts", line: 1 });
    expect(passages[0]!.content).toContain("10%");
    for (const p of passages) expect(p.similarity).toBeGreaterThanOrEqual(POLICY_THRESHOLD.test);
  });

  it("gives each company its own rule for the same question", async () => {
    const question = { question: "What discount can sales staff give without approval?" };
    const standard = passagesOf(await call(shared.token, "search_sales_policy", question));
    const enterprise = passagesOf(await call(dedicated.token, "search_sales_policy", question));
    expect(standard[0]!.content).toContain("10%");
    expect(enterprise[0]!.content).toContain("5%");
  });

  it("never returns another company's passage", async () => {
    const questions = [
      "What discount can sales staff give without approval?",
      "Who approves a discount above the limit?",
      "How many days do customers have to return goods?",
      "What credit limit does a customer get?",
      "Is there a fee for paying late?",
      "Regional sales manager approval and restocking fee",
    ];
    for (const question of questions) {
      for (const passage of passagesOf(await call(shared.token, "search_sales_policy", { question }))) {
        expect(STANDARD_TEXT, question).toContain(passage.content);
        expect(ENTERPRISE_TEXT, question).not.toContain(passage.content);
      }
      for (const passage of passagesOf(await call(dedicated.token, "search_sales_policy", { question }))) {
        expect(ENTERPRISE_TEXT, question).toContain(passage.content);
        expect(STANDARD_TEXT, question).not.toContain(passage.content);
      }
    }
  });

  it("abstains, and says so, when the policies do not cover the question", async () => {
    const reply = await call(shared.token, "search_sales_policy", { question: "Can you recommend a good restaurant in Lahore?" });
    expect(reply.result?.structuredContent).toMatchObject({ abstained: true, passages: [] });
    expect(text(reply)).toContain("do not cover");
  });

  it("abstains for a company with no policies at all", async () => {
    const empty = await newPerson("Nida Noor");
    const reply = await call(empty.token, "search_sales_policy", { question: "What discount can sales staff give without approval?" });
    expect(reply.result?.structuredContent?.abstained).toBe(true);
  });

  it("finds products by name first, then by meaning, for the company only", async () => {
    const byName = await call(shared.token, "find_products", { description: "Maida 5kg" });
    const products = byName.result?.structuredContent?.products as { product: string; matched_by: string }[];
    expect(products[0]).toMatchObject({ product: "Maida 5kg", matched_by: "name" });

    const byMeaning = await call(shared.token, "find_products", { description: "rice for biryani" });
    const names = (byMeaning.result?.structuredContent?.products as { product: string }[]).map((p) => p.product);
    expect(names.some((name) => /Rice/.test(name))).toBe(true);

    // The dedicated company's products have no embeddings yet: nothing comes back by meaning.
    const theirs = await call(dedicated.token, "find_products", { description: "rice for biryani" });
    expect(theirs.result?.structuredContent?.abstained).toBe(true);
  });

  describe("add_policy_document", () => {
    const doc = {
      title: "Delivery policy",
      slug: "delivery",
      text: "1. Orders placed before noon are delivered the next working day.\n2. Deliveries outside the city cost PKR 1,500 per order.",
    };

    it("lets an admin add a document that is searchable at once, with a new version on replace", async () => {
      const added = await call(shared.token, "add_policy_document", doc);
      expect(added.result?.structuredContent).toEqual({ slug: "delivery", title: "Delivery policy", version: 1, passages: 2 });
      const found = passagesOf(await call(shared.token, "search_sales_policy", { question: "When are orders placed before noon delivered?" }));
      expect(found[0]).toMatchObject({ document: "delivery", line: 1 });

      const replaced = await call(shared.token, "add_policy_document", { ...doc, text: "1. Every order is delivered within three working days." });
      expect(replaced.result?.structuredContent).toMatchObject({ version: 2, passages: 1 });
      const rows = await withAdmin(async (client) =>
        (await client.query(
          "SELECT p.line, p.content FROM policy_passages p JOIN policy_documents d USING (org_id, document_id) WHERE p.org_id = $1 AND d.slug = 'delivery'",
          [shared.orgId],
        )).rows,
      );
      expect(rows).toEqual([{ line: 1, content: "Every order is delivered within three working days." }]);
    });

    it("refuses members, and documents it cannot split or that are too large", async () => {
      const member = await newPerson("Omar Farooq");
      await setRole(member.email, member.orgId, "member");
      const refused = await call(member.token, "add_policy_document", doc);
      expect(refused.result?.isError).toBe(true);
      expect(text(refused)).toContain("Only company admins");

      const tooMany = Array.from({ length: 41 }, (_, i) => `${i + 1}. Rule number ${i + 1}.`).join("\n");
      expect(text(await call(shared.token, "add_policy_document", { ...doc, slug: "big", text: tooMany }))).toContain("limit is 40");
      const huge = await call(shared.token, "add_policy_document", { ...doc, slug: "huge", text: "1. " + "x".repeat(20_001) });
      expect(huge.result?.isError ?? huge.error).toBeTruthy();
    });
  });
});

describe("the retrieval question set (CI)", () => {
  it("does not drop below the recorded baseline with the test embedder", { timeout: 60_000 }, async () => {
    const set = retrieval as unknown as EvalSet;
    const report = await withAdmin(async (client) => {
      await loadEvalCompanies(client, set, testEmbedder);
      return runEval(client, set, testEmbedder, POLICY_THRESHOLD.test);
    });
    expect(report.answerable).toBe(10);
    expect(report.offTopic).toBe(2);
    expect(report.foundInTopThree, JSON.stringify(report.rows, null, 1)).toBeGreaterThanOrEqual(baseline.test.foundInTopThree);
    expect(report.correctAbstentions, JSON.stringify(report.rows, null, 1)).toBeGreaterThanOrEqual(baseline.test.correctAbstentions);
    expect(POLICY_THRESHOLD.test).toBe(baseline.test.threshold);
    expect(POLICY_THRESHOLD["bge-m3"]).toBe(baseline["bge-m3"].threshold);
  });
});
