# Observability: where to look when something breaks

The server is one Worker, `learn-mcp-step-21`. `wrangler.jsonc` turns on Workers Logs and traces for every request (head sampling rate 1). Both are in the Cloudflare dashboard under **Workers & Pages**, then **learn-mcp-step-21**, then **Observability**.

## What is recorded

**Logs.** Every line is one JSON object, so Workers Logs can filter on its fields.

- **`event: "tool_call"`:** one line per tool call. It has:
  - `tool`, `orgId`, `userId` and `clientId`;
  - `requestId`, the same ID as the audit row and the tenant envelope;
  - `outcome`: `ok`, `error`, `refused`, `rate_limited` or `input_required`;
  - `errorType`, the error's class only, when the handler threw;
  - `durationMs`.

  It never has arguments, results, record text, emails or tokens. `test/observability.test.ts` checks this.
- **The purchase-order Workflow** logs `po_sent`, `po_reminder`, `po_expired` (no delivery after the last reminder) and `po_stopped` (cancelled at run time because the approver was demoted, the creator removed or the plan ended; the order's `stage` holds the reason). The tools log `po_run_not_started` and `po_event_not_delivered` when the Workflow cannot be reached; the order stands in Postgres either way.
- **Other lines:**
  - `tool_error` with the Postgres error code (never its message) when a data call fails;
  - `postgres_connection_error` when Postgres cannot be reached;
  - `scope_refused` when a token lacks a scope;
  - `stripe_webhook` and `checkout_error` for billing;
  - `member_removed` after a confirmed removal;
  - `audit_write_failed` if an audit row could not be written.
- **Invocation logs** add one line per request: method, path, status, CPU and wall time.

**Traces.** Cloudflare traces every request, `fetch`, and binding call (KV, D1, Durable Objects, Workflows, Hyperdrive) on its own. My custom spans, from `src/observability/trace.ts`, add:

| Span | Where | Attributes |
| --- | --- | --- |
| `tool <name>` | Every tool call (`src/security/audit.ts`) | `mcp.tool`, `stockroom.org_id`, `stockroom.request_id` |
| `db.read` and `db.write` | Every tenant transaction (`src/tenant/router.ts`) | `stockroom.org_id`, `stockroom.tier` |
| `db.billing_lookup` | The Stripe webhook's narrow company lookup | none |
| `workflow.create` and `workflow.send_event` | A purchase order's run started, and woken by a decision or a delivery | `stockroom.event`, `stockroom.org_id` |

A failed span records only the error's class, because messages can carry record text.

**Audit.** `audit_log` in Postgres has one row per tool call, kept for investigation. Managers read it with `list_audit_log`. See SECURITY.md, risk 13.

## Where to look

| Symptom | First look | Then |
| --- | --- | --- |
| A user says a tool "did nothing" | Workers Logs, filter `event = tool_call` and `userId = <id>`; read `outcome` | `refused` means role or scope, so check their membership in D1. `input_required` means a confirmation was never answered. `rate_limited` means they hit 20 writes or 120 reads a minute. |
| A tool is slow | Traces, filter by the `tool <name>` span; open one trace | If `db.read` or `db.write` dominates, look at the query and Neon's monitoring. If a `fetch` dominates, it is Stripe. |
| `401` or `403` for everyone | Invocation logs for `/mcp`, by status | `401` everywhere means `BETTER_AUTH_URL` or the JWKS changed. `403` with `insufficient_scope` means the client connected without `stockroom:read` or `stockroom:write`. |
| An approved order never shows as sent | `get_purchase_order` (its `stage` says why), then **Workflows**, then `learn-mcp-step-21-purchase-order`, then the instance named by the order's `run_id` | A `po_stopped` line means the run cancelled it, and the order's `stage` says why. A run stuck at "wait for a decision" never got the event: look for `po_event_not_delivered`; approving again re-sends it. |
| Reminders not going out | The run's steps "wait for delivery N" and "reminder N" | The wait between reminders is the company's `reminder_days` setting, read when the order is sent. |
| Errors after a deploy | Workers Logs, filter `outcome = error`, group by `tool` and `errorType` | Compare with the version in **Deployments**; roll back there if needed. |

## Metrics

The Worker's **Metrics** tab shows requests, errors, CPU time and duration per version. Workflows have their own metrics page. For per-tool rates I use Workers Logs' query builder on the `tool_call` lines: count by `tool` and `outcome`, and P95 of `durationMs` by `tool`.
