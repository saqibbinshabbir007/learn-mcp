# Architecture: the Stockroom sales server's boundaries

Most of this server's code is written with a coding agent, so I do not read every line of every change. Instead I govern its shape. This file lists the boundaries the code must keep. `scripts/check-architecture.sh` checks every rule a text search can check, and CI runs it on every push.

**How rules change:** a change to a rule and a change to the code it governs never go in the same commit. An agent may propose a new rule or a change to one. I decide it and commit it on its own first.

## Modules

| Folder | What it owns |
| --- | --- |
| `src/index.ts` | The Worker entry. It verifies tokens, enforces scopes and size limits, builds the per-request server, dispatches queues and the cron, and is the only reader of secrets. |
| `src/tenant/` | The tenant context (company, user, role, tier) per request, the tenant envelope for background work, tenant-scoped names, and the tenant router that picks the database. |
| `src/sales/db.ts` | The only code that talks to Postgres. It owns the driver, the transaction and `set_config('app.tenant_id', ...)`. |
| `src/state/` | The `UserState` Durable Object (drafts, rate limits, subscriptions, delivered events) and the one function that names it. |
| `src/sales/`, `src/dashboard/`, `src/billing/`, `src/company/`, `src/search/`, `src/imports/`, `src/reports/`, `src/events/`, `src/skills/` | Features. Each registers its tools and gets data through a `TenantDb` it is handed. |
| `src/security/` | Scopes, confirmations, the audit log and the untrusted-content marking. |
| `src/observability/` | Spans for traces. |
| `src/ui/`, `widgets/` | The MCP Apps widgets and their registration. Widgets are built from `widgets/lib` (step 19). |

## Rules

Each rule says where the thing may happen, and the check's name for it.

1. **Only `src/sales/db.ts` imports the Postgres driver** (`driver import`). Tools, resources, widgets and background handlers never import `pg`. They receive a `TenantDb` or a `Queryable`.
2. **Only `src/sales/db.ts` opens a transaction or sets the tenant** (`transaction and tenant setting`). `BEGIN`, `set_config` and `app.tenant_id` appear nowhere else. So no code path can run a query outside a transaction that has the company set, and row-level security always has a tenant to check.
3. **Only `src/sales/db.ts` and `src/tenant/router.ts` create a connection** (`connections`). Everything else goes through the router's `read` and `write`, which also put each transaction in the trace.
4. **Only those two files read Hyperdrive connection strings** (`connection strings`). Tools never know whether a company is on the shared or a dedicated database.
5. **Only `src/state/stub.ts` turns a name into a Durable Object ID** (`Durable Object names`), and it takes the name from `tenantObjectName`. No Durable Object is ever named from tool input.
6. **Only `src/tenant/context.ts` builds names that start with the company** (`tenant keys`). KV keys, Durable Object names and cache keys all come from its helpers.
7. **Only `src/index.ts` reads secrets from `env`** (`secrets`): the auth and confirmation secrets, and from step 20 the Stripe secret key and webhook signing secret. It hands features what they need, for example a confirmation codec or a Stripe client, and never the secret itself.
8. **No tool input has a company or user ID** (`no tenant IDs in tool input`). The company and user come only from the verified token. The four files the check allows have such fields only in the internal tenant envelope, the token claims and the audit log's output, never in a tool's input.
9. **Outbound HTTP only from the files built for it** (`outbound fetch`):
   - webhook delivery, through `src/events/webhook.ts`, which checks every URL;
   - client metadata documents, in `src/auth/cimd-fetch.ts`;
   - embeddings, in `src/search/embed.ts`;
   - the sign-in pages' own calls back to `/api/auth`, in `src/auth/pages.ts`;
   - the Stripe API (Checkout sessions, test mode only), in `src/billing/stripe.ts` (step 20).

## What the check cannot catch

The check is a text search, so it cannot see:

- a rule broken through an alias or a re-export, for example a feature importing the driver through another module;
- a name built by concatenation instead of a template;
- a secret read through a computed property;
- code that does the right thing in the wrong order;
- any rule about behaviour rather than names.

Other layers cover those:

- **Row-level security** in Postgres refuses cross-company rows, whatever the code does.
- **The cross-tenant and isolation suites** run in CI on every push.
- **Review of each change.**

## Proof that the check fails

I added `import { Client } from "pg";` to the top of `src/sales/tools.ts`, without committing it, and ran `npm run check:architecture`:

```text
FAIL [driver import] src/sales/tools.ts:1:import { Client } from "pg";
check-architecture: 1 rule violation(s). See ARCHITECTURE.md.
```

It exited with code 1. After I undid the edit it printed `check-architecture: all 9 rules hold.` With the `src` folder renamed it exited with code 2 and `folder src is missing, so the rules cannot be checked`, so a missing folder fails rather than passes.
