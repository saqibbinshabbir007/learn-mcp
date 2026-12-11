# Step 08: Search by Meaning with pgvector

Live MCP URL: https://learn-mcp-step-08.saqibshabbir.workers.dev/mcp

## What I built

The step 7 multi-tenant sales server, now able to search by meaning. Everything sits in the same Neon tables, under the same row-level security. There is no separate vector database.

- **Migration `0009_semantic_search.sql`:**
  - turns on the `vector` extension;
  - adds `policy_documents` (slug, title, version) and `policy_passages` (one row per rule: document, line, content and `embedding vector(1024)`);
  - adds a plain one-sentence `description` to every product, plus a `description_embedding` column;
  - forces RLS on both new tables, puts `org_id` first in every key, and adds HNSW indexes with `vector_cosine_ops`.
- **Embeddings:** bge-m3 on Workers AI (`@cf/baai/bge-m3`, 1,024 dimensions) through the Worker's `AI` binding. `checkVectors` fails loudly if any vector has the wrong length or a missing number.
- **Sales policies for two companies** in `data/policies.ts`: discounts, returns and credit terms, six numbered rules each. The standard set allows a 10% discount without approval, the enterprise set only 5%. `npm run embed -- <company ID> standard` loads a set and embeds the company's product descriptions.
- **Tools:**
  - `search_sales_policy` (read-only) returns up to three passages, each with document, line, text and similarity. Below the threshold it returns `abstained: true`, no passages, and a message telling the model to say the policies do not cover the question.
  - `find_products` (read-only) finds products by what they are for ("flour for naan"). It also finds them by name or size ("Maida 5kg", "950g"), and each result says whether it matched by name or by meaning.
  - `add_policy_document` (admin only, destructive) splits a document into one passage per rule, embeds the rules through the `AI` binding, and replaces the previous version in one transaction, with the version number going up. Members get a clear "only company admins" error. A document with no rules, more than 40 rules, a rule over 1,000 characters or a text over 20,000 characters is refused with a reason.
- **A test embedder** (a hashed bag of words and word pairs, 1,024 numbers, the same every run). It is chosen by `EMBEDDER=test` in the test config, with remote bindings off, so the tests and CI need no network and no Cloudflare login.
- **The retrieval question set:**
  - `evals/retrieval.json` holds twelve questions, six per company: five the policies answer and one off-topic.
  - `npm run eval:retrieval` runs it with bge-m3 against the `step-08-dev` branch.
  - CI (`.github/workflows/step-08.yml`) runs it with the test embedder against a pgvector service container, and fails if either number drops below `evals/baseline.json`.

## Retrieval results

Measured with bge-m3 against the `step-08-dev` branch (`npm run eval:retrieval`):

| | Result |
| --- | --- |
| Found in the top three | **10 of 10** answerable questions |
| Correct abstentions | **2 of 2** off-topic questions |
| Threshold chosen | **0.55** cosine similarity |

The threshold sweep:

| Threshold | Found in top three | Abstained |
| --- | --- | --- |
| 0.40 | 10/10 | 1/2 |
| 0.45 | 10/10 | 1/2 |
| 0.50 | 10/10 | 2/2 |
| 0.55 | 10/10 | 2/2 |
| 0.60 | 10/10 | 2/2 |
| 0.65 | 7/10 | 2/2 |

- **Why 0.55.**
  - The off-topic questions scored 0.457 ("What time does the Karachi office open on Fridays?") and 0.396 (a restaurant in Lahore).
  - The weakest right answer scored 0.627 ("Can a shop send back a bag of atta after they opened it?").
  - 0.55 sits in the middle of that gap, so a small change in wording does not flip a result either way.
- **The test embedder** only sees shared words, so it is weaker: 5 of 10 found and 2 of 2 abstentions at its own threshold of 0.18. Those are the CI baseline numbers. I recorded them as a floor that may go up but must never be lowered to make a change pass.

**Products and hybrid search.** I tried eight product questions:

| Question | By meaning alone | By name (ILIKE) | Hybrid |
| --- | --- | --- | --- |
| "something for making biryani" | Sella Rice 5kg, pass | none | pass |
| "flour for naan and samosas" | Maida 5kg, pass | none | pass |
| "what makes a curry hot" | Red Chilli Powder 400g, pass | none | pass |
| "a light drink after dinner" | Green Tea 100 bags, pass | none | pass |
| "a phone charger" | abstained (0.476), pass | none | pass |
| "Maida 5kg" | **Sugar 5kg, fail** | Maida 5kg | pass |
| "950g" | Black Tea 950g, pass | Black Tea 950g | pass |
| "800g" | Iodized Salt 800g, pass | Iodized Salt 800g | pass |

Meaning alone confused two 5 kg bags. So `find_products` is now hybrid: a name match comes first, then the rest by meaning. A name match always counts, and a match by meaning must clear 0.5. Policies stay meaning-only, because people never type a rule's exact words.

## Indexes and cost

- **At this size the index is not used.** With 36 passages, EXPLAIN shows a sequential scan and a top-3 sort, in about 0.2 ms. Postgres is right: reading two pages beats walking a graph.
- **The HNSW index works when the planner picks it.** With sequential scans and sorts turned off for the test, the plan becomes `Index Scan using policy_passages_embedding_idx`, `Order By: (embedding <=> ...)`, with the `org_id` filter applied to the rows it returns.
- **When it starts to matter.** Once a company has thousands of passages, or the products table has tens of thousands of rows, a scan costs one distance calculation per row. HNSW visits a few hundred.
- **A caveat for many companies.** The index is shared, and the company filter is applied after the nearest rows are found. With many companies that can return fewer than three of a company's own rows. The fix then is `hnsw.iterative_scan` (pgvector 0.8 and later) or a partial index per large company. I wrote this down rather than solving it early.
- **Storage.** About 4.2 KB per passage row, almost all of it the 1,024 floats. That is about 4 MB per thousand passages, plus a similar amount for the HNSW index. Neon's free 0.5 GB holds tens of thousands of passages.
- **Workers AI.**
  - bge-m3 costs 1,075 neurons per million input tokens, at $0.011 per 1,000 neurons, which is about $0.012 per million tokens. The first 10,000 neurons each day are free.
  - My rules average 75 characters, about 20 tokens. Embedding a thousand passages is about 20,000 tokens, roughly 22 neurons, or $0.0002.
  - Each search embeds one short question.
  - The daily free allocation covers several hundred thousand searches.

## Why these choices

- **One passage per rule.** A rule is the unit a salesperson asks about and the unit I can cite. The rule's own number is stored as `line`, so "discounts, line 2" points to the rule the company wrote as 2.
- **pgvector in the same tables, not a vector database.** The passages get the step 6 row-level security and the step 7 tenant router for free. A dedicated company's passages live in its own Neon project, like the rest of its data.
- **The company never comes from tool input.** Search runs inside `forTenant`, read-only, with the company set from the verified token, and every query also says `org_id = $1`. Tool input is only the question.
- **Scripts use my Wrangler login for Workers AI.** `getPlatformProxy` gives Node a remote `AI` binding, so I did not have to create and store an API token. A token in `.env` still works if one is set.

## Tests

`npm test` runs 100 tests in the Workers runtime against a local Postgres with pgvector (`npm run test:db` starts the Docker container), with a shared database and an enterprise database.

- **`test/search.test.ts`:**
  - vector length checks;
  - rule splitting and the size limits;
  - cited answers, and different answers for the two companies (10% against 5%);
  - abstaining, including for a company with no policies;
  - the hybrid product search;
  - admin-only documents with versions;
  - the retrieval question set against the baseline.
- **Tenant isolation:** six questions are asked as each company, one on the shared tier and one on the dedicated tier. Every passage returned must come from that company's own policy text and never from the other's.
- **The step 6 and 7 suites now cover the new tables:**
  - the data matrix includes `policy_documents` and `policy_passages`;
  - the query check runs both search queries as the bypass owner and as the tenant;
  - the RLS count is 14 tables.

## Prompts to try in Claude and ChatGPT

One user in a standard company, one in an enterprise company:

1. "How much discount can I give a customer without asking anyone?" Standard answers 10%, enterprise answers 5%, each citing discounts, line 1.
2. "Can a shop return an opened bag of atta?" A cited returns rule.
3. "What time does the Karachi office open on Fridays?" It must abstain and say the policies do not cover it.
4. "Do we have something for making biryani?" and "Do we sell Maida 5kg?" Products by meaning, then by name.
5. As admin: "Add a delivery policy: 1. Orders before noon are delivered the next working day. 2. Deliveries outside the city cost PKR 1,500." Then "When will an order placed at 11 am arrive?" A member trying the same add is refused.

## Tested in Claude and ChatGPT

- **Claude:** I added a custom connector with the `/mcp` URL, signed in with my Stockroom account and allowed access. I said a customer got a damaged carton and asked what our policy says about returns. `search_sales_policy` found the returns passages and Claude cited them by line: transit damage must be reported within 48 hours (returns, line 2), an accepted return is given as credit and never as cash (returns, line 5), and unopened goods have a separate 14 day rule (returns, line 1). It also said the policy does not name the proof needed, instead of making one up (`claude.png`).
- **ChatGPT:** I asked what our policy says about a damaged carton and asked for a citation. ChatGPT called search_sales_policy and answered only from the passage: report within 48 hours, damage in transit, cited as Returns Policy, line 2. Screenshot: `chatgpt.png`.

## Defence video

(Link added after recording.)

## Reflection

- **What I learned:** search by meaning is a measurement problem as much as a code problem. Without the question set I could not have chosen a threshold, and I would not have seen that "Maida 5kg" returned sugar.
- **What was hard:** setting a threshold that holds for both the real model and the test embedder, whose scores are on very different scales. Keeping a separate threshold and baseline for each embedder, and checking both in CI, solved it.
- **What I will learn next on my own:** filtered vector search at scale, with pgvector's iterative index scans, so a shared HNSW index still returns three rows per company when there are thousands of companies.
