// Policy passages: splitting documents into rules, storing them, and
// searching them by meaning. Every query has org_id = $1, and runs inside the
// tenant router's transaction with the company set, so row-level security
// filters underneath as well.
import type { Queryable } from "../sales/db.ts";
import { toSql, type Embedder } from "./embed.ts";

/** Lowest similarity a passage needs to count as an answer, per embedder. Tuned with npm run eval:retrieval. */
export const POLICY_THRESHOLD: Record<Embedder["name"], number> = { "bge-m3": 0.55, test: 0.18 };
/** Products are short sentences; a looser match is still useful. */
export const PRODUCT_THRESHOLD: Record<Embedder["name"], number> = { "bge-m3": 0.5, test: 0.15 };

export const MAX_RULES = 40;
export const MAX_RULE_LENGTH = 1000;
export const MAX_DOCUMENT_LENGTH = 20_000;

export interface Rule {
  line: number;
  content: string;
}

/**
 * One passage per rule. Numbered lines ("3. ..." or "3) ...") keep their
 * number as the line; a document without numbers gets one passage per
 * non-empty line, numbered from 1. Continuation lines join the rule above.
 */
export function splitRules(text: string): Rule[] {
  const rules: Rule[] = [];
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const numbered = lines.some((line) => /^\d{1,3}[.)]\s+/.test(line));
  for (const line of lines) {
    const match = /^(\d{1,3})[.)]\s+(.*)$/.exec(line);
    if (match) rules.push({ line: Number(match[1]), content: match[2]!.trim() });
    else if (numbered && rules.length > 0) rules[rules.length - 1]!.content += ` ${line}`;
    else if (!numbered) rules.push({ line: rules.length + 1, content: line });
    // A line before the first numbered rule is a heading: skip it.
  }
  return rules;
}

/** Checks a document's rules before anything is embedded or written. Returns a problem in plain words, or null. */
export function ruleProblem(rules: Rule[]): string | null {
  if (rules.length === 0) return "The document has no rules. Write one rule per line, numbered 1., 2., 3. and so on.";
  if (rules.length > MAX_RULES) return `The document has ${rules.length} rules; the limit is ${MAX_RULES}. Split it into smaller documents.`;
  const long = rules.find((rule) => rule.content.length > MAX_RULE_LENGTH);
  if (long) return `Rule ${long.line} is ${long.content.length} characters; the limit is ${MAX_RULE_LENGTH}. Split it into shorter rules.`;
  const lines = rules.map((rule) => rule.line);
  if (new Set(lines).size !== lines.length) return "Two rules have the same number. Number each rule once.";
  return null;
}

const UPSERT_DOCUMENT_SQL = `
  INSERT INTO policy_documents (org_id, slug, title)
  VALUES ($1, $2, $3)
  ON CONFLICT (org_id, slug) DO UPDATE
    SET title = EXCLUDED.title, version = policy_documents.version + 1, updated_at = now()
  RETURNING document_id::text AS document_id, version`;

const DELETE_PASSAGES_SQL = `DELETE FROM policy_passages WHERE org_id = $1 AND document_id = $2::bigint`;

const INSERT_PASSAGES_SQL = `
  INSERT INTO policy_passages (org_id, document_id, line, content, embedding)
  SELECT $1, $2::bigint, r.line, r.content, r.embedding::vector
  FROM unnest($3::int[], $4::text[], $5::text[]) AS r(line, content, embedding)`;

/**
 * Stores a document for the company in the caller's transaction, replacing
 * its previous version: the document row is updated (version + 1), its old
 * passages deleted and the new ones inserted. All or nothing.
 */
export async function replaceDocument(
  db: Queryable,
  orgId: string,
  document: { slug: string; title: string },
  rules: Rule[],
  vectors: number[][],
): Promise<{ version: number; passages: number }> {
  const saved = (await db.query<{ document_id: string; version: number }>(UPSERT_DOCUMENT_SQL, [orgId, document.slug, document.title])).rows[0]!;
  await db.query(DELETE_PASSAGES_SQL, [orgId, saved.document_id]);
  await db.query(INSERT_PASSAGES_SQL, [
    orgId,
    saved.document_id,
    rules.map((rule) => rule.line),
    rules.map((rule) => rule.content),
    vectors.map(toSql),
  ]);
  return { version: saved.version, passages: rules.length };
}

// The three nearest passages of this company's documents. ORDER BY the
// distance itself (not the similarity) so an HNSW index can serve it.
export const SEARCH_POLICIES_SQL = `
  SELECT d.slug AS document, d.title, p.line, p.content,
         round((1 - (p.embedding <=> $2::vector))::numeric, 3)::float8 AS similarity
  FROM policy_passages p
  JOIN policy_documents d ON d.org_id = p.org_id AND d.document_id = p.document_id
  WHERE p.org_id = $1
  ORDER BY p.embedding <=> $2::vector
  LIMIT $3`;

// Hybrid: a product whose name contains the user's words ($4, an escaped
// ILIKE pattern) comes first, then the rest by meaning. The question set
// showed why: "Maida 5kg" by meaning alone returns Sugar 5kg (both are 5 kg
// bags), while the name match finds it. Sorting on the name match first means
// the HNSW index cannot serve this query; at catalog sizes that is fine.
export const SEARCH_PRODUCTS_SQL = `
  SELECT p.name AS product, c.name AS category, p.description, p.list_price::float8 AS list_price,
         round((1 - (p.description_embedding <=> $2::vector))::numeric, 3)::float8 AS similarity,
         (p.name ILIKE $4 ESCAPE '\\') AS name_match
  FROM products p
  JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
  WHERE p.org_id = $1 AND p.description_embedding IS NOT NULL
  ORDER BY (p.name ILIKE $4 ESCAPE '\\') DESC, p.description_embedding <=> $2::vector
  LIMIT $3`;

export interface Passage {
  document: string;
  title: string;
  line: number;
  content: string;
  similarity: number;
}

export interface PolicySearch {
  passages: Passage[];
  abstained: boolean;
  /** The best similarity seen, even when it was below the threshold. For tuning and logs. */
  best: number | null;
  threshold: number;
}

/** Nearest passages, keeping only those at or above the threshold. None left means abstain. */
export async function searchPolicies(db: Queryable, orgId: string, question: number[], threshold: number, limit = 3): Promise<PolicySearch> {
  const { rows } = await db.query<Passage & Record<string, unknown>>(SEARCH_POLICIES_SQL, [orgId, toSql(question), limit]);
  const passages = rows.filter((row) => row.similarity >= threshold);
  return { passages, abstained: passages.length === 0, best: rows[0]?.similarity ?? null, threshold };
}
