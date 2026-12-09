# Release checklist

Use one copy of this list per release, in the release's pull request or in `CHANGELOG.md`.

## Before

- [ ] **Version.** Bump `version` in `package.json` with semantic versioning:
  - patch for a fix;
  - minor for a new tool, field or widget;
  - major when a tool is removed or renamed, an input becomes stricter, or scopes change, because clients must reconnect or their prompts break.
- [ ] **Changelog.** Write the release's section in `CHANGELOG.md`: added, changed, fixed, removed, and anything users must do (reconnect, new consent).
- [ ] **Local checks.** `npm run release:check` passes: the architecture check, the environment check, the typecheck and all tests.
- [ ] **Neon migrations on staging.** `npm run db:migrate` against the staging branch. They only add; nothing is dropped or renamed in the same release that stops using it.
- [ ] **Staging.** After merging to `main`, CI deploys staging and the staging smoke check passes, which includes tenant isolation.
- [ ] **Eval gate.** It passes: at least 90 percent of the prompts pick the right tool.
- [ ] **Manual pass on staging.** `TEST-PLAN.md` passes for every tool the release changes, in claude.ai and ChatGPT.
- [ ] **Neon migrations on production.** `npm run db:migrate` against the production branch.

## Gradual rollout

When the release changes behaviour that users rely on, roll it out to a share of traffic first, instead of the all-at-once CI deploy:

1. `npx wrangler versions upload --message "v1.1.0"` uploads the new version without serving it.
2. `npx wrangler versions deploy <new-id>@10% <current-id>@90%` serves it to 10 percent of requests.
3. Watch it for 30 minutes (see below). Then go to 50 percent, then 100 percent with `npx wrangler versions deploy <new-id>@100%`.

Durable Objects and the purchase-order Workflow run on whichever version handles them, and a run can wait for days, so both versions must accept each other's stored state, Workflow parameters and events. That is why migrations, drafts and event payloads only ever add fields, and Workflow step names never change once released.

## What to watch after each release

In the Cloudflare dashboard, **Workers & Pages**, then **learn-mcp-step-21**, then **Observability** (see `OBSERVABILITY.md`):

- **Errors:** the `tool_call` lines with `outcome = error`, grouped by `tool` and `errorType`, against the hour before.
- **Refusals:** `refused` and `scope_refused`. A jump means a role or scope change hit real users.
- **Latency:** P95 of `durationMs` by `tool`, and the `db.read` and `db.write` spans in traces.
- **The approval Workflow:** runs that error, and `po_stopped`, `po_run_not_started` and `po_event_not_delivered` lines.
- **Metrics by version:** the Worker's metrics split by version during a gradual rollout.

## Rollback

- **One command:** `npx wrangler rollback` returns to the previous version. During a gradual rollout, `npx wrangler versions deploy <old-id>@100%` does the same.
- **Bindings:** a rollback does not undo D1, Neon or KV changes. That is fine because migrations only add, so the old version still works on the new schema.
- **When to roll back:** errors above 1 percent of calls, any cross-company result, or a tool every client fails. Then fix forward in a new release.
- **Afterwards:** add a line to `CHANGELOG.md` saying what was rolled back and why.
