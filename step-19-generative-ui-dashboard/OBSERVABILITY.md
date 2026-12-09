# Observability: where to look when something breaks

The server is one Worker, `learn-mcp-step-19`. `wrangler.jsonc` turns on Workers Logs and traces for every request (head sampling rate 1). Both are in the Cloudflare dashboard under **Workers & Pages**, then **learn-mcp-step-19**, then **Observability**.

## What is recorded

**Logs.** Every line is one JSON object, so Workers Logs can filter on its fields.

- **`event: "tool_call"`:** one line per tool call. It has:
  - `tool`, `orgId`, `userId` and `clientId`;
  - `requestId`, the same ID as the audit row and the tenant envelope;
  - `outcome`: `ok`, `error`, `refused`, `rate_limited` or `input_required`;
  - `errorType`, the error's class only, when the handler threw;
  - `durationMs`.

  It never has arguments, results, record text, emails or tokens. `test/observability.test.ts` checks this.
- **Background work** logs its own events:
  - `import_refused`, `import_message_retry` and `import_message_dropped` for imports;
  - `report_published`, `report_cancelled` and `report_ended` for the report Workflow;
  - `events_relayed`, `event_delivered`, `event_message_failed`, `event_dead_letter` and `subscription_dropped` for events.

  The cron's line is `cron_relay` with `actor: "service:event-relay"`. Other lines:
  - `scope_refused` when a token lacks a scope;
  - `tool_database_error` and `postgres_connection_error` when Postgres fails;
  - `member_removed` after a confirmed removal.
- **Invocation logs** add one line per request: method, path, status, CPU and wall time.

**Traces.** Cloudflare traces every request, `fetch`, and binding call (KV, D1, Durable Objects, Queues, Workflows, Hyperdrive) on its own. My custom spans, from `src/observability/trace.ts`, add:

| Span | Where | Attributes |
| --- | --- | --- |
| `tool <name>` | Every tool call (`src/security/audit.ts`) | `mcp.tool`, `stockroom.org_id`, `stockroom.request_id` |
| `db.read` and `db.write` | Every tenant transaction (`src/tenant/router.ts`) | `stockroom.org_id`, `stockroom.tier` |
| `queue.send` | Import and event queue sends | `stockroom.queue`, `stockroom.kind`, `stockroom.messages`, `stockroom.org_id` |
| `workflow.create`, `workflow.send_event` and `workflow.terminate` | Report runs, answers, approvals and cancels | `stockroom.workflow` or `stockroom.event`, `stockroom.org_id` |

A failed span records only the error's class, because messages can carry record text.

**Audit.** `audit_log` in Postgres has one row per tool call, kept for investigation. Admins read it with `list_audit_log`. See SECURITY.md, risk 10.

## Where to look

| Symptom | First look | Then |
| --- | --- | --- |
| A user says a tool "did nothing" | Workers Logs, filter `event = tool_call` and `userId = <id>`; read `outcome` | `refused` means role or scope, so check their membership in D1. `input_required` means a confirmation was never answered. `rate_limited` means they hit 20 writes or 120 reads a minute. |
| A tool is slow | Traces, filter by the `tool <name>` span; open one trace | If `db.read` or `db.write` dominates, look at the query and Neon's monitoring. If a `fetch` dominates, it is the embeddings or a webhook. |
| `401` or `403` for everyone | Invocation logs for `/mcp`, by status | `401` everywhere means `BETTER_AUTH_URL` or the JWKS changed. `403` with `insufficient_scope` means the client connected without `stockroom:read` or `stockroom:write`. |
| An import is stuck | `get_import_status`, then logs for `import_*` with that `requestId` | The queue's dashboard page shows backlog and retries. Messages that keep failing are logged as `import_message_retry`, then go to `learn-mcp-step-19-order-imports-dlq`. |
| A report never finishes | `get_report_status`, then **Workflows**, then `learn-mcp-step-19-sales-report`, then the run | Each step's retries and errors are on the run. A run waiting at `waitForEvent` needs an answer or an approval. |
| Webhooks not arriving | Logs for `event_message_failed`, `event_dead_letter` and `subscription_dropped` | `410` from the receiver drops the subscription. Check the URL still passes `checkWebhookUrl`, and the `-events-dlq` queue. |
| Errors after a deploy | Workers Logs, filter `outcome = error`, group by `tool` and `errorType` | Compare with the version in **Deployments**; roll back there if needed. |

## Metrics

The Worker's **Metrics** tab shows requests, errors, CPU time and duration per version. Queues and Workflows have their own metrics pages. For per-tool rates I use Workers Logs' query builder on the `tool_call` lines: count by `tool` and `outcome`, and P95 of `durationMs` by `tool`.
