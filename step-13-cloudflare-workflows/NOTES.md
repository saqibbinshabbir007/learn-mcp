# Step 13: Durable Jobs with Cloudflare Workflows

Live MCP URL: https://learn-mcp-step-13.saqibshabbir.workers.dev/mcp

## What I built

A `generate_sales_report` Workflow (class `SalesReportWorkflow`, Workflow `learn-mcp-step-13-sales-report`) in the same Worker as `/mcp`. It reads a year of orders from Neon in pages and computes the totals by month, product and customer. It saves the report to a new `sales_reports` table, waits for an admin's approval, and then publishes it.

Three tools drive it:

- **`start_sales_report`** (any member) records the run in Neon, creates the Workflow instance with the step 7 tenant envelope as its params, and returns the run ID straight away.
- **`get_report_status`** (read-only) shows the status, the step the run is on, any error, and the report once it is built.
- **`approve_report`** (admins only) sends the approval event to the run.

## Workflows in plain words

- **Durable execution.** A Workflow is a function whose progress is saved. Each `step.do()` result is stored when the step finishes. If the run is interrupted, by a deploy, a crash or a failure, it resumes after the last finished step instead of starting again.
- **Steps.** Named units of work. The name is the key to the saved result, so step names must be the same on every run.
- **Retries.** A failing step is retried on its own, with its own limit and backoff. Mine allow 4 retries with an exponential delay starting at 2 seconds. After that, the run fails with the error.
- **`step.sleep`.** Pauses the run for a set time without using CPU.
- **`step.waitForEvent`.** Pauses until an event of a given type is sent to this instance, or until a timeout. While it waits, the instance is hibernated: it uses no CPU and costs nothing, and the state stays saved. When `approve_report` sends the event, the run wakes up and goes on.

## The steps

| Step | What it does | Why it is safe to retry |
| --- | --- | --- |
| `check the requester` | Re-checks that the starter is still a member, and sets the stage to "reading orders" | Reads, plus an idempotent stage label |
| `read orders page N` | Reads 200 orders after a cursor (keyset on `order_id`) and adds them up | Read-only; a retry re-reads one page, not the year |
| `compute totals` | Merges the pages: 12 months, top 10 products and customers | Pure arithmetic on saved results |
| `save report` | Re-checks the starter, then saves the summary as `awaiting_approval` | An UPDATE that applies only from `running` |
| `wait for approval` | `waitForEvent("report-approval", 7 days)` | Nothing to repeat |
| `publish` | Re-checks the approver (still admin) and the starter (still member), then publishes | An UPDATE that applies only from `awaiting_approval` |
| `mark expired` | Runs if no approval arrives in 7 days | An UPDATE guarded by status |

Each page is its own step, so the saved results stay small (totals, not rows). A year larger than 50 pages (10,000 orders) is marked partial instead of running without end. A test reads the same year in pages of 25 and in one page, and checks that the totals are identical.

## Tenant isolation

- The instance params are the tenant envelope `{ orgId, userId, requestId }` and the year. Every step reaches Neon through the step 7 tenant router, built from the envelope, so row-level security applies to every query.
- `start_sales_report` records the run in `sales_reports` under the company first. `get_report_status` and `approve_report` look the run up there before they touch the Workflow instance. A run ID from another company is "not found", and its instance is never read or sent an event. A test tries both with another company's run ID.
- `sales_reports` is under forced row-level security and is in the data matrix and the query check, which now covers 18 tables.

## Authority at run time

The approval may arrive days after the run started. So the `publish` step re-checks D1 right before it writes:

- the approver must still be an admin of the company;
- the person who started the run must still be a member.

If either has lost the right, the run ends as `refused` with a clear reason, and the report is not published. Tests:

- **Demotion.** The approval event comes from an admin, and the approver is demoted before publish runs. The report is not published, and the reason says the approver is no longer an admin.
- **Removal.** The starter is removed mid-run. The next step that checks refuses the run.
- **Member.** A member can start and follow a report, but `approve_report` refuses them.

## Failures and retries

- **A retried step.** A test makes `save report` fail twice, as if Neon were briefly unreachable. The Workflow retries just that step, the run carries on, and there is exactly one report row.
- **A step that keeps failing.** A test makes `compute totals` always fail. The instance ends as errored, and `get_report_status` shows `failed` with the error message.
- **Expiry.** A test forces the approval timeout, and the run ends as `expired`.

## Infrastructure note

As in step 12, the Hyperdrive limit means step 13 reuses step 11's Hyperdrive configs, and so Neon branch `step-11`. Migration 0013 only adds the `sales_reports` table. Step 13 has its own D1, KV, queues (`learn-mcp-step-13-order-imports` and `-dlq`) and Workflow.

## Prompts to try

1. "Build our 2026 sales report." This calls `start_sales_report` and gives back a run ID.
2. "Is it ready?" The model calls `get_report_status` until the status is `awaiting_approval`, then shows the totals.
3. As an admin: "Approve it." This calls `approve_report`, then `get_report_status` shows `published`.
4. As a member: "Approve the report." Refused, admins only.

**Where to watch the runs:** open the Cloudflare dashboard, then Compute, then **Workflows**, then `learn-mcp-step-13-sales-report`. Each instance shows its steps, each step's output and retries, and a waiting instance shows the pending event. To see a retry in production, run a report while the shared Neon branch is suspended or briefly unreachable: the page steps show failed attempts and then success.

## Tests

`npm test` runs 154 tests in the Workers runtime. The Workflow tests run the real Workflow locally and use the introspector to:

- wait for steps;
- fail a step on purpose;
- deliver the approval event;
- force the approval timeout.

CI is `.github/workflows/step-13.yml`.

## Tested in Claude and ChatGPT

- **Claude:** I added a custom connector with the `/mcp` URL, signed in with my Stockroom account and allowed access. I asked Claude to start the monthly sales report for November 2026. The report runs by year, so Claude started the 2026 report and told me so. The Workflow built it and stopped at `awaiting_approval`. As an admin I approved it and the status became published: 139 orders and PKR 1,931,520 for the year so far (`claude.png`).
- **ChatGPT:** I asked ChatGPT to start the 2026 report and check its status. The first answer showed the Workflow running at the "starting" step; when I asked again it had finished and was waiting for approval, with 1,931,520 revenue from 139 orders. The connector did not work at first because I had added it in Plugins without finishing the sign-in; after Connect and Allow access it worked. Screenshot: `chatgpt.png`.

## Reflection

- **What I learned:** a Workflow is one job with ordered steps that survives failures, where a queue is many independent pieces. Saving each step's result means I design the steps, not the recovery.
- **What was hard:** knowing where to re-check authority. The approval can be days old, so the check has to sit in the publish step itself, right before the write.
- **What I will learn next on my own:** how instance versions behave when I deploy a change to the Workflow while runs are waiting for approval.
