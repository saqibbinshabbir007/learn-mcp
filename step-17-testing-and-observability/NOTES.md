# Step 17: Testing and Observability

Live MCP URL: https://learn-mcp-step-17.saqib-shabbir.workers.dev/mcp

## What I did

- **Tests.** The suite runs in the Workers runtime with Cloudflare's Vitest plugin and our real bindings, against a real Postgres with pgvector. It has 195 tests in 18 files:
  - unit tests for the core logic: CSV parsing, schemas, confirmations, spans;
  - integration tests that call `/mcp` as real signed-in users;
  - the cross-tenant suites, which prove one company cannot see or change another's data.
- **Evals.** `evals/` has 30 prompts from a sales manager and staff, each with the expected tool, arguments and widget. `npm run evals` runs the automated part. There is also a manual pass sheet and a review of the whole tool set.
- **Observability.**
  - One structured JSON log line per tool call.
  - Workers Logs and traces on for every request.
  - Custom spans around tool calls, tenant transactions, queue sends and Workflow calls.
  - `OBSERVABILITY.md` says where to look when something breaks.
- **Architecture.** `ARCHITECTURE.md` lists nine boundaries, and `scripts/check-architecture.sh` enforces them. CI runs it and the tests on every push.

## The test plan, and what each layer catches

| Layer | Catches | Misses |
| --- | --- | --- |
| Unit tests (CSV parser, schemas, codec, span helper) | Logic bugs in one function, fast and exact | Wiring: auth, scopes, tenant context, the SDK |
| Integration tests over MCP (signed-in users, real D1, Postgres, Durable Objects, queues, Workflows) | Anything a real client would hit: auth, scopes, row-level security, confirmations, background work, Tasks and Events | Whether a model picks the right tool from a plain-English request |
| Cross-tenant suites (step 7 on) | A leak or a write across companies, including planted bugs | Same as above |
| Evals (choice only, then the connector) | Tool names, descriptions and schemas that confuse the model; overlapping tools | Widgets: the connector returns none |
| Manual pass in claude.ai, Desktop and ChatGPT | Widgets, forms, client quirks, the real experience | Anything not in the 30 prompts |

**What each part of the server is tested by:**

- every tool, resource and skill: the sales, company, drafts, search, imports, reports, tasks, events and security suites;
- widgets: the widget resource tests plus the manual pass;
- Durable Objects: drafts, rate limits and subscriptions;
- queue consumers: imports and events, including retries and dead letters;
- the Workflow: the reports suite;
- Tasks and Events: their own suites;
- auth: the auth-flow and security suites;
- isolation: the isolation matrix and the cross-tenant suite.

## The architecture check

I wrote the rules from what the code does today:

- only `src/sales/db.ts` imports the driver, opens a transaction or sets the tenant;
- only the router reads connection strings;
- only the stub names Durable Objects;
- only the tenant context builds `org:` names;
- only `index.ts` reads secrets;
- no tool input has a company or user ID;
- outbound HTTP only from four files.

The first run failed on two places I had not changed:

- a comment in `src/sales/tools.ts` mentioning `forTenant()`;
- the Worker's own `async fetch(...)` handler.

Both were the rule's pattern, not real crossings. So the check now skips comment lines, and the fetch rule matches calls, not method definitions. The code was right and the rule was too broad.

Then, on purpose, I added `import { Client } from "pg";` to the top of `src/sales/tools.ts` without committing it, and ran the check. It printed:

```text
FAIL [driver import] src/sales/tools.ts:1:import { Client } from "pg";
check-architecture: 1 rule violation(s). See ARCHITECTURE.md.
```

and exited with code 1. I undid the edit, and it printed `check-architecture: all 9 rules hold.` I also renamed `src` for a moment: the check exited with code 2 and `folder src is missing, so the rules cannot be checked`, so a missing folder fails instead of passing.

## Evals

- **Choice only.** `scripts/evals.ts` reads the tool definitions from the staging server's `tools/list`, or from `evals/tools.json` when no server is given. A test keeps `tools.json` equal to the real `tools/list`. The script sends each prompt to the Claude API with those tools and records the tool and arguments the model chose. Nothing runs.
- **Connector run.** With `EVAL_SERVER_URL` and `EVAL_TOKEN` set, it sends the 19 read-only prompts with the staging server attached through the MCP connector, which really calls the tools. Write prompts stay out, and widgets are checked by hand.
- **Results** go to `evals/results/<date>-choice.md` and `<date>-connector.md`.

My Anthropic API key has no credits yet. So the automated run is ready but not run, and the full manual pass in `evals/manual-pass.md` stands in for it, as the step allows: all 30 prompts in claude.ai and ChatGPT, with first-pass and final results.

`evals/tool-review.md` reviews the whole tool set and proposes seven changes for me to decide. The main ones:

- "what's new?" sits between `list_recent_events` and `list_orders`;
- `generate_sales_report` and `start_sales_report` start the same Workflow;
- there are three ways to make an order.

## One tool end to end: list_orders, with its trace

1. A request reaches `/mcp`. The guard verifies the token and the `stockroom:read` scope and resolves the company.
2. The `tool list_orders` span opens.
3. The handler calls `db.read`. That is one span with `stockroom.org_id` and `stockroom.tier`, and inside it the Hyperdrive query that Cloudflare traces on its own.
4. The result carries the untrusted-content mark and the orders-table widget.
5. When the span closes, one log line is written: `{"event":"tool_call","tool":"list_orders","orgId":...,"outcome":"ok","durationMs":...}`. One `audit_log` row is written too, with the same `requestId`.

## One tenant-isolation decision

Log lines and span attributes carry `orgId`, but never record text, emails or arguments. A support engineer looking at one company's problem can filter by `orgId` and see only that company's calls. The logs themselves hold nothing from another company's records that could leak through a dashboard or an export. `test/observability.test.ts` checks that a call with a customer name in its arguments leaves no trace of that name in the logs.

## Deploy status

Deployed on 10 December 2026 to my second Cloudflare account, subdomain `saqib-shabbir`. My first account had reached the Workers Free plan's 10 D1 databases and 10 Hyperdrive configs, and steps 14 to 21 need 12 more D1 databases and 22 more Hyperdrive configs. `docs/costs-and-cleanup.md` allows a second account and Workers Paid, so steps 1 to 13 stay live on the first account, and I moved the second account to Workers Paid ($5 a month) so all of steps 14 to 21 fit on it. I set an email alert at $7 on Workers and on Durable Objects, without blocking usage, so the servers stay up while they are graded.

The step has its own resources, none shared with another step:

- Neon branch `step-17` in `learn-mcp-steps-14-plus`, and `step-17` in `learn-mcp-tenant-enterprise-2` for the enterprise company, both built from this step's migrations;
- Hyperdrive configs `learn-mcp-step-17` and `learn-mcp-step-17-tenant-enterprise`, query caching off, connecting as `stockroom_app` (no BYPASSRLS);
- D1 `learn-mcp-step-17-auth` with the auth migrations, and KV `learn-mcp-step-17-cache`, plus the step's queues and their dead-letter queues;
- fresh `BETTER_AUTH_SECRET` and `CONFIRMATION_SECRET` (32 random bytes each), set with `wrangler secret`.

**Check.** `POST /mcp` without a token answers 401, and `/.well-known/oauth-protected-resource` names this URL.

This also ends the sharing I describe above: before this deploy, steps 12 and later pointed at step 11's Neon branch and Hyperdrive config.

After the first sign-in I will:

- trigger calls from Claude and ChatGPT;
- take the screenshots of passing CI, the eval results and a trace of a tool call in the dashboard.

## Tested in Claude and ChatGPT

- **Claude:** I added a custom connector with the `/mcp` URL, signed in with my Stockroom account and allowed access. I asked which customers bought the most this year and how many orders each placed. `answer_business_question` returned all nine customers with their city, order count and revenue. Al Noor Traders led with PKR 328,330 across 18 orders, and Claude pointed out that Quetta Mart placed only one order (`claude.png`).
- **ChatGPT:** I asked for our top 5 customers by revenue with their orders. ChatGPT showed Lahore Traders first at 348,860 from 18 orders, then Al Noor Traders, Sialkot Cash & Carry, Peshawar Grocers and Rawal Mart. Screenshot: `chatgpt.png`.

## Reflection

- **What I learned:** tests, evals and observability answer different questions: does the code work, does the model use it right, and what happened in production. None of them replaces the others.
- **What was hard:** writing architecture rules a text search can enforce without false alarms. My first rules flagged a comment and the Worker's own `fetch` handler, and I had to decide whether the rule or the code was wrong.
- **What I will learn next on my own:** exporting Workers traces to an OpenTelemetry backend, and running the evals on every pull request with a fixed budget.
