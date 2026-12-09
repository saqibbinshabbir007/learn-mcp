import { z } from "zod";
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { errorCode } from "../sales/db";
import { containsPattern } from "../sales/orders";
import type { TenantContext } from "../tenant/context";
import type { TenantDb } from "../tenant/router";
import { toSql, type Embedder } from "./embed";
import {
  MAX_DOCUMENT_LENGTH,
  POLICY_THRESHOLD,
  PRODUCT_THRESHOLD,
  SEARCH_PRODUCTS_SQL,
  replaceDocument,
  ruleProblem,
  searchPolicies,
  splitRules,
} from "./policies";

function ok(text: string, structuredContent: Record<string, unknown>): CallToolResult {
  return {
    content: [
      { type: "text", text },
      { type: "text", text: JSON.stringify(structuredContent) },
    ],
    structuredContent,
  };
}

function fail(text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}

function failure(tool: string, error: unknown, requestId: string): CallToolResult {
  // Log the kind and code only: never the question, passages or rows.
  console.error(JSON.stringify({ event: "tool_error", tool, code: errorCode(error), kind: (error as Error).name, requestId }));
  return fail("Search is not available just now. Try the same call again in a moment.");
}

const Passage = z.object({
  document: z.string(),
  title: z.string(),
  line: z.number(),
  content: z.string(),
  similarity: z.number(),
});

const SearchPolicyInput = z.object({
  question: z.string().trim().min(3).max(500).describe("The user's question about the company's sales policies, in their own words."),
});

const SearchPolicyOutput = z.object({
  question: z.string(),
  passages: z.array(Passage),
  abstained: z.boolean(),
  message: z.string(),
});

const FindProductsInput = z.object({
  description: z.string().trim().min(3).max(300).describe("What the user wants, in plain words, for example \"something for making biryani\"."),
  limit: z.number().int().min(1).max(10).default(5).describe("Most products to return, 1 to 10. Default 5."),
});

const FindProductsOutput = z.object({
  products: z.array(
    z.object({
      product: z.string(),
      category: z.string(),
      description: z.string(),
      list_price: z.number(),
      similarity: z.number(),
      matched_by: z.enum(["name", "meaning"]),
    }),
  ),
  abstained: z.boolean(),
});

const AddDocumentInput = z.object({
  title: z.string().trim().min(3).max(120).describe("The document's title, for example \"Returns policy\"."),
  slug: z
    .string()
    .trim()
    .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "Use lower-case words joined by hyphens, for example returns or credit-terms")
    .max(60)
    .describe("A short name for the document, such as returns or credit-terms. Using an existing name replaces that document."),
  text: z
    .string()
    .min(10)
    .max(MAX_DOCUMENT_LENGTH)
    .describe("The whole document, one rule per line, numbered 1., 2., 3. Each rule becomes one searchable passage."),
});

const AddDocumentOutput = z.object({ slug: z.string(), title: z.string(), version: z.number(), passages: z.number() });

/**
 * Search by meaning. The question is embedded with the same model as the
 * passages, and the nearest passages are read for the signed-in company only,
 * through the tenant router (forTenant with the company set, on the shared or
 * the company's own database). No tool takes a company as input.
 */
export function registerSearchTools(server: McpServer, ctx: TenantContext, db: TenantDb, embedder: Embedder): void {
  server.registerTool(
    "search_sales_policy",
    {
      title: "Search the sales policies",
      description:
        "Finds the rules in the company's own sales policies (discounts, returns, credit terms) that answer a question, by meaning. " +
        "Returns up to three passages, each with its document and line number. Answer only from these passages and cite each one you use as " +
        "(document, line), for example (discounts, line 2). If abstained is true, tell the user the company's policies do not cover the question; " +
        "do not answer from general knowledge.",
      inputSchema: SearchPolicyInput,
      outputSchema: SearchPolicyOutput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ question }) => {
      try {
        const [vector] = await embedder.embed([question]);
        const result = await db.read((q) => searchPolicies(q, ctx.orgId, vector!, POLICY_THRESHOLD[embedder.name]));
        console.log(JSON.stringify({ event: "policy_search", requestId: ctx.requestId, abstained: result.abstained, best: result.best, found: result.passages.length }));
        const message = result.abstained
          ? "Your company's sales policies do not cover this question. Say so, and do not answer from general knowledge."
          : `Found ${result.passages.length} rule(s). Answer from them and cite each as (document, line).`;
        return ok(message, { question, passages: result.passages, abstained: result.abstained, message });
      } catch (error) {
        return failure("search_sales_policy", error, ctx.requestId);
      }
    },
  );

  server.registerTool(
    "find_products",
    {
      title: "Find products by what they are for",
      description:
        "Finds products in the company's catalog by what they are for, for example \"something for making biryani\" or \"flour for naan\", " +
        "and by name or size, for example \"Maida 5kg\" or \"950g\". Name matches come first. Returns each with category, description, list price and similarity. " +
        "Mention the product names you use. If abstained is true, nothing in the catalog is close enough: say so.",
      inputSchema: FindProductsInput,
      outputSchema: FindProductsOutput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ description, limit }) => {
      try {
        const [vector] = await embedder.embed([description]);
        const rows = await db.read(async (q) =>
          (await q.query<{ product: string; category: string; description: string; list_price: number; similarity: number; name_match: boolean }>(
            SEARCH_PRODUCTS_SQL,
            [ctx.orgId, toSql(vector!), limit, containsPattern(description)],
          )).rows,
        );
        // A name match always counts; a match by meaning must clear the threshold.
        const products = rows
          .filter((row) => row.name_match || row.similarity >= PRODUCT_THRESHOLD[embedder.name])
          .map(({ name_match, ...row }) => ({ ...row, matched_by: name_match ? ("name" as const) : ("meaning" as const) }));
        const abstained = products.length === 0;
        return ok(
          abstained ? "No product in the catalog matches that closely enough." : `${products.length} product(s): ${products.map((p) => p.product).join(", ")}.`,
          { products, abstained },
        );
      } catch (error) {
        return failure("find_products", error, ctx.requestId);
      }
    },
  );

  server.registerTool(
    "add_policy_document",
    {
      title: "Add or replace a sales policy document (admins only)",
      description:
        "Stores a sales policy document for the company, one searchable passage per numbered rule, so search_sales_policy can find it. " +
        "Using the slug of an existing document replaces it completely (the old rules are removed). Confirm with the user before replacing one. " +
        "Only admins may use it; for members it returns a permission error, so do not retry.",
      inputSchema: AddDocumentInput,
      outputSchema: AddDocumentOutput,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ title, slug, text }) => {
      if (ctx.role !== "admin") {
        return fail("Only company admins can add or replace policy documents. You are a member, not an admin, so do not retry; ask an admin.");
      }
      const rules = splitRules(text);
      const problem = ruleProblem(rules);
      if (problem) return fail(problem);
      try {
        // Embed first, outside the transaction: a slow model call should not hold database locks.
        const vectors = await embedder.embed(rules.map((rule) => rule.content));
        const saved = await db.write((q) => replaceDocument(q, ctx.orgId, { slug, title }, rules, vectors));
        return ok(`Saved "${title}" (${slug}) version ${saved.version} with ${saved.passages} rule(s). It is searchable now.`, {
          slug,
          title,
          version: saved.version,
          passages: saved.passages,
        });
      } catch (error) {
        return failure("add_policy_document", error, ctx.requestId);
      }
    },
  );
}
