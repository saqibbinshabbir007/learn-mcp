# Step 12: Background Work with Queues

Live MCP URL: https://learn-mcp-step-12.saqibshabbir.workers.dev/mcp

## What I built

- **`bulk_import_orders`** (admins only). It takes CSV text with the header `order_date,customer_email,product,quantity`, where each line is one order of one product. It:
  1. checks the header and the size (at most 1,000 rows and 100,000 characters);
  2. records the import in a new `imports` table in Neon;
  3. splits the rows into batches of 50 and sends them to the `learn-mcp-step-12-order-imports` queue;
  4. returns the import ID straight away.
- **A queue consumer** in the same Worker as `/mcp`. It turns each row into an order, or records why it could not.
- **A dead-letter consumer** for `learn-mcp-step-12-order-imports-dlq`. It marks the rows of messages that ran out of retries as failed, so the import still finishes instead of waiting forever.
- **`get_import_status`** (read-only). It shows rows done, failed and pending, and whether the import is finished. It lists up to ten failed rows in full and groups the rest by reason. It shows only the caller's own imports in their company.

## Queues in plain words

- **Producer and consumer.** The producer is the tool, which sends messages. The consumer is the Worker's `queue()` handler, which Cloudflare calls with batches of messages.
- **Batching.** The consumer gets up to 5 messages (250 rows) at once, or whatever arrived within 2 seconds.
- **At-least-once delivery.** Every message is delivered, but some may come twice, so the consumer must be safe to run twice.
- **Retries.** If a message is not acknowledged, it comes back later. I retry with a growing delay, up to 3 retries (4 tries in all).
- **Dead-letter queue.** A message that still fails after its retries moves there instead of being lost. A dead-letter queue with no consumer keeps messages for four days and then deletes them, so mine has a consumer.

The queue names carry the step number. A queue has one consumer, so step 13, which copies this config, would otherwise take step 12's messages.

## Message shape and tenant envelope

Each message is `{ envelope: { orgId, userId, requestId }, import_id, rows: [{ row_no, fields }] }`. The envelope comes from the step 7 tenant context, built from the verified token. The consumer takes the company and user only from the envelope, never from the CSV. A `company` column in the file would mean nothing.

## How the consumer stays safe

For each message, the consumer:

1. Validates the message with Zod. A malformed message is acknowledged and logged, because retrying it can never help.
2. Builds the tenant context from the envelope, and reaches Neon through the step 7 tenant router, so row-level security applies.
3. Reads the import. Row-level security hides any other company's import, and the import must have been started by the envelope's user. If not, the message is dropped and nothing is written.
4. Before every row, checks in D1 that the user is still an admin of the company. If they were removed or demoted mid-run, the import stops with a recorded reason: "no longer a member" or "no longer an admin". No more orders are written.
5. Validates the row (date, email, product, quantity). It places the order with the same `placeOrder` as `create_order` and `submit_draft`, and records the outcome in `import_rows`.

## Idempotency

There are two keys:

- **The order.** Each order is created with `client_ref = imp:<importId>:<rowNo>`. This is the unique column from step 11, checked under the company's order lock. If a message is delivered again, even one that crashed after saving the order but before recording the row, it finds the existing order instead of making another.
- **The row.** Each row's outcome is recorded once under `(org_id, import_id, row_no)` with `ON CONFLICT DO NOTHING`, and rows already recorded are skipped.

Tests deliver the same batch twice, and replay a crashed attempt. In both cases, each order still exists exactly once.

## Which errors retry

| Error | What happens |
| --- | --- |
| A bad row (wrong date, unknown product or customer, bad quantity) | Recorded as failed with its reason; the rest of the batch goes on. Retrying could not fix the data. |
| A malformed message, an unknown import, a wrong company or user | Acknowledged and logged. Retrying could not help. |
| The user is no longer an admin or a member | The import is marked refused with the reason. No retry. |
| The database or network failing | The whole message is retried with a delay. Rows already done are skipped, so this is safe. After the retries, the dead-letter consumer marks its rows failed. |

## Tenant isolation

`imports` and `import_rows` are both under forced row-level security on `app.tenant_id`. They are in the step 6 data matrix and in the query check, which now covers 17 tables. The tests also prove:

- a message carrying one company's import ID under another company's envelope writes nothing;
- a user who did not start an import cannot drive it;
- `get_import_status` shows another person's import as not found.

## File uploads, later

For now the CSV travels as text inside the tool call, through the model's context, so I keep the size limit with a clear error. With the MCP File Uploads extension, `bulk_import_orders` would change like this:

1. It would hand the client a pre-signed upload URL for Cloudflare R2, under a key such as `org:<orgId>:imports:<importId>.csv`.
2. The client would send the file there directly over HTTPS.
3. The tool, or an R2 event, would queue the import with the R2 key in place of the rows.

The consumer would then read its batch from R2. Everything after that stays the same, and the file never passes through the model.

## Infrastructure note

The Cloudflare account has reached its limit of 10 Hyperdrive configs. Step 12 has its own D1, KV, queues and Durable Object namespace, but reuses step 11's Hyperdrive configs, so it runs on Neon branch `step-11` (and step 10's enterprise branch). Migration 0012 only adds two new tables, so step 11 keeps working on the same branch. Raising the limit needs the Workers Paid plan.

## Sample CSV and prompts

`samples/orders-import.csv` has 10 rows: 6 good ones, and 4 deliberately bad ones (a day-first date, a product not in the catalog, an unknown customer, a quantity of 0).

1. "Import these orders" (paste the CSV). The model should confirm, call `bulk_import_orders`, and report the import ID.
2. "How is my import going?" Ask again until it says finished: 6 done, 4 failed, with the reasons.
3. As a member: the same import is refused, admins only.

**Where to look in Cloudflare:** open the dashboard, then Storage and Databases, then **Queues**, then `learn-mcp-step-12-order-imports`. It shows messages sent, acknowledged and retried, and its consumer. The `-dlq` queue shows anything that ran out of retries.

## Tests

`npm test` runs 145 tests in the Workers runtime:

- one end-to-end test through the real local queue, from the tool to the consumer to `get_import_status`;
- consumer tests that deliver batches by hand: a duplicate delivery, a crash replay, a demotion and a removal mid-run, a wrong company, a malformed message, and dead letters;
- CSV reader tests.

CI is `.github/workflows/step-12.yml`.

## Tested in Claude and ChatGPT

- **Claude:** I added a custom connector with the `/mcp` URL, signed in with my Stockroom account and allowed access. I asked Claude to bulk import three orders for Karachi Foods, one of them for a product that is not in the catalog (Olive Oil 1L). `bulk_import_orders` queued the rows and `get_import_status` reported 2 done and 1 failed. The first run showed a gap: the reason for the failed row was only in `structuredContent`, so Claude could not say why it failed. I added the failed rows and their reasons to the text summary in steps 12 to 20 and redeployed. On the second run Claude said the catalog has no product with that name and did not swap in a different product on its own (`claude.png`).
- **ChatGPT:** I asked ChatGPT to bulk import two orders for Al Noor Traders, one for Sella Rice 5kg and one for Olive Oil 1L, which is not in our catalog. ChatGPT asked for my permission first; after I allowed it, the import finished with 1 row done and 1 failed, and it gave the reason: "Unknown product: Olive Oil 1L". The first time, ChatGPT marked the tool description as a "Suspicious Instruction" because it said "Confirm with the user before calling it". I rewrote that line, and the same lines in steps 8 to 21, as plain facts ("It creates real orders."), and the warning went away. Screenshot: `chatgpt.png`.

## Reflection

- **What I learned:** a queue is for many independent pieces of work. At-least-once delivery means I design every write to be safe twice, rather than trying to prevent duplicates.
- **What was hard:** deciding which errors should retry. Bad data never should; a database outage always should. Keeping the two apart made the consumer simple.
- **What I will learn next on my own:** queue metrics and alerting on a growing dead-letter queue, and R2 pre-signed uploads for the file upload version.
