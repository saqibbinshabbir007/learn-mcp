# Step 14: Long-Running Work with Tasks

Live MCP URL: https://learn-mcp-step-14.saqib-shabbir.workers.dev/mcp

## What I built

The step 13 `generate_sales_report` Workflow is now exposed as an MCP task (`io.modelcontextprotocol/tasks`):

- **`generate_sales_report`** builds a report for any date range. For a client that declares the Tasks extension, it returns a task straight away (`resultType: "task"`, `taskId`, `status: "working"`, `ttlMs`, `pollIntervalMs`). The task ID is the Workflow instance ID.
- **`tasks/get`** reads the run:
  - `working`, with progress in `statusMessage`, such as "reading orders: 120 of 151";
  - `input_required`, with an elicitation form;
  - `completed`, with the report inlined as the task's `result`;
  - `failed`, with the error;
  - `cancelled`.
- **`tasks/update`** carries the user's answer to the size question back to the Workflow.
- **`tasks/cancel`** terminates the Workflow instance and records why.
- **A `TaskStatus` widget** (MCP Apps) shows the progress bar, then the totals and top products, with an "Approve and publish" button for admins.
- **`start_sales_report` and `get_report_status`** stay as the fallback for clients without Tasks.

## The task lifecycle

`working`, then sometimes `input_required` and back to `working`, then one of the terminal states: `completed`, `failed` or `cancelled`. Once a task is terminal, it never changes.

The server decides per request whether to make a task. The client only says, in its per-request capabilities, that it can handle one. The extension has no task flag on `tools/call` and no `tasks/list`, and the final result comes inside `tasks/get`, not from a separate method.

## How it is wired

The MCP SDK (2.4.0) ships a Skills extension but not the Tasks extension yet. So `src/reports/tasks.ts` registers the three methods on the low-level server, the same way the SDK's skills extension registers its own, and declares `io.modelcontextprotocol/tasks` in the server's capabilities.

- **Client support.** It reads the client's declared capabilities from the request envelope. A client that did not declare the extension gets an ordinary tool result from `generate_sales_report`. If it calls `tasks/*` anyway, it gets error `-32021` ("Missing required client capability").
- **Mapping.** Task status comes from the `sales_reports` row (stage, status, question, report) and from the Workflow instance (errored, terminated).
- **Report done.** Once the report is built, the task is `completed`. Publishing stays a separate admin decision through `approve_report`, so the task does not hang for days waiting for approval.

## Asking before a large report (input_required)

A range longer than a year makes the Workflow stop before reading any orders:

1. A step records the question (`pending_input`) and moves the run to `awaiting_confirmation`. `tasks/get` shows it as `input_required`, with an `inputRequests` entry: an `elicitation/create` form that states the size ("2025-01-01 to 2026-12-31, more than a year: 151 orders. Build it?") and asks for one `confirm` field.
2. The Workflow waits with `step.waitForEvent` (one-day timeout). The instance sleeps and uses no CPU.
3. `tasks/update` sends the answer as an event. The `user_id` in the event is the verified caller, never input.
4. The next step checks three things:
   - the answer is for this question;
   - it comes from the person who started the run;
   - that person is still a member of the company **when the answer arrives**.

   If any check fails, or the user declined, the task is cancelled with a clear reason. If nobody answers within the day, it is cancelled too.

Clients without Tasks use a plain two-call confirmation instead. The first call returns the size and asks the model to confirm with the user. The second call passes `confirmed_size: true`.

## Tenant isolation

- Every task method looks the run up in Neon under row-level security, and only for the user who started it. A task ID from another company, or another user, gets `-32602` ("Task not found"), and its Workflow instance is never read, updated or terminated.
- The test `refuses another company's task ID in tasks/get, tasks/update and tasks/cancel` does exactly that. Afterwards the owner's task is still `input_required`, and the instance is not terminated.
- Task IDs are random UUIDs, the run's params carry the tenant envelope, and every Workflow step reaches Neon through the tenant router.

## Authority at run time

The test `cancels a task whose user was removed while it waited in input_required`:

1. starts a large report;
2. waits for `input_required`;
3. removes the user from the company in D1.

The removed user's `tasks/update` is refused with HTTP 403. The test then delivers an answer to the Workflow anyway, as if it had been sent just before the removal. The Workflow re-checks membership and cancels the task with "no longer a member". Nothing is built.

## Cancellation

`tasks/cancel` terminates the Workflow instance (`instance.terminate()`) and marks the run `cancelled`. The test checks that the instance status is `terminated`, and that `tasks/get` then says `cancelled`.

## Migration 0014 and the shared branch

Migration 0014 adds a date range, the pending question, `updated_at` (kept by a trigger) and the new statuses to `sales_reports`. Steps 11 to 13 share one Neon branch because of the Hyperdrive limit, and step 13 still inserts only a year. So a trigger fills the range from the year, and a test checks that a step 13 style insert still works.

## Client support

From the step README and the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix):

- **Claude:** Tasks is generally available in Claude and Claude Code for Pro, Max and Ultra plans since 24 November 2026, and still rolling out to Team and Enterprise.
- **ChatGPT:** the matrix lists no Tasks support yet, so ChatGPT uses the fallback tools: a run ID, `get_report_status`, and the two-call confirmation.

I will record what each client actually did after testing.

## Deploy status

Deployed on 10 December 2026 to my second Cloudflare account, subdomain `saqib-shabbir`. My first account had reached the Workers Free plan's 10 D1 databases and 10 Hyperdrive configs, and steps 14 to 21 need 12 more D1 databases and 22 more Hyperdrive configs. `docs/costs-and-cleanup.md` allows a second account and Workers Paid, so steps 1 to 13 stay live on the first account, and I moved the second account to Workers Paid ($5 a month) so all of steps 14 to 21 fit on it. I set an email alert at $7 on Workers and on Durable Objects, without blocking usage, so the servers stay up while they are graded.

The step has its own resources, none shared with another step:

- Neon branch `step-14` in `learn-mcp-steps-14-plus`, and `step-14` in `learn-mcp-tenant-enterprise-2` for the enterprise company, both built from this step's migrations;
- Hyperdrive configs `learn-mcp-step-14` and `learn-mcp-step-14-tenant-enterprise`, query caching off, connecting as `stockroom_app` (no BYPASSRLS);
- D1 `learn-mcp-step-14-auth` with the auth migrations, and KV `learn-mcp-step-14-cache`, plus the step's queues and their dead-letter queues;
- fresh `BETTER_AUTH_SECRET` (32 random bytes each), set with `wrangler secret`.

**Check.** `POST /mcp` without a token answers 401, and `/.well-known/oauth-protected-resource` names this URL.

This also ends the sharing I describe above: before this deploy, steps 12 and later pointed at step 11's Neon branch and Hyperdrive config.

## Test plan per client

1. "Build our sales report for 2026." In Claude this becomes a task: progress appears, then the report. In ChatGPT it returns a run ID, and the widget polls it.
2. "Build a report from January 2025 to December 2026." Claude shows the confirmation form ("151 orders. Build it?"): accept it, and the task finishes. ChatGPT asks in chat, then calls again with `confirmed_size: true`.
3. Start a two-year report and cancel it from the client. The task shows `cancelled`, and the Workflow run shows `terminated` in the Cloudflare dashboard (Workflows, then `learn-mcp-step-14-sales-report`).
4. As an admin: "Approve the report", or use the widget's button.

## Tests

`npm test` runs 165 tests in the Workers runtime. The `test/tasks.test.ts` suite covers:

- a task from start to finished report;
- `input_required` with accept, and with decline;
- cancel terminating the Workflow;
- the `-32021` refusal;
- another company's task ID;
- removal while the task waits;
- both fallbacks.

CI is `.github/workflows/step-14.yml`.

## Tested in Claude and ChatGPT

- **Claude:** I added a custom connector with the `/mcp` URL, signed in with my Stockroom account and allowed access. I asked Claude to generate the 2026 sales report as a task. `generate_sales_report` runs on the step 13 Workflow, and the report widget showed revenue of PKR 1,931,520, 139 orders, 9 customers, the top five products and an Approve and publish button, since an admin approves a report before it is published (`claude.png`).
- **ChatGPT:** I asked for a November 2026 report. ChatGPT does not run MCP Tasks yet, so it used the run ID fallback: it started the report, then on the next check showed 176,140 revenue from 13 orders, awaiting approval. Screenshot: `chatgpt.png`.

## Reflection

- **What I learned:** a task is the standard MCP face of long work. The client gets a handle at once and polls it, and the same Workflow does the work underneath.
- **What was hard:** the SDK does not support the Tasks extension yet, so I read the extension's specification and wrote the three methods myself. I also found that the SDK moves `inputResponses` off the request before my handler runs.
- **What I will learn next on my own:** task notifications through `subscriptions/listen`, so a client can stop polling.
