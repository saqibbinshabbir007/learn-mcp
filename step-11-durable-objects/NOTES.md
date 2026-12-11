# Step 11: Durable Objects

Live MCP URL: https://learn-mcp-step-11.saqibshabbir.workers.dev/mcp

## What I built

A `UserState` Durable Object, one per signed-in user in a company. It holds two things that must be strongly consistent for that user:

- **a draft order**, built over several messages;
- **a write rate limit** of at most 20 write calls per user per rolling minute.

New tools:

- `add_to_draft` adds products (quantities add up) and sets the customer or date.
- `view_draft` (read-only) shows the draft.
- `clear_draft` (destructive, idempotent) throws the draft away.
- `submit_draft` (idempotent) turns the draft into a real order in Neon.

## Durable Objects in plain words

- **Naming.** I ask for an object by name, and Cloudflare always routes that name to the same single object, wherever the request lands. A name means one object, worldwide.
- **Storage.** Each object has its own private storage (SQLite-backed here, through the `new_sqlite_classes` migration). It survives restarts and deploys.
- **Consistency.** An object handles its calls one at a time, so a read and the write after it cannot interleave with another call. This is why the rate limit lives here. In Workers KV, two simultaneous calls could both read the old count and both get through.
- **Alarms.** An object can set an alarm for itself. Cloudflare wakes the object at that time, even if no request arrives, and calls `alarm()`.
- **Idle objects.** When no requests arrive and no alarm is due, the object is evicted from memory. Its storage stays, and the next call or alarm starts it again. A sleeping object costs nothing to run.

## The /mcp handler stays stateless

`/mcp` is still `createMcpHandler`, and every request builds a fresh server from the verified token. Any copy of the Worker can answer it. The state lives in the object, which every copy reaches by name.

The old `McpAgent` pattern was different: it made one Durable Object per MCP session and kept the session in it. With the 2026-07-28 spec there are no protocol sessions. So here, the object belongs to a **user in a company**, not to a connection: the same draft is there from Claude, from ChatGPT, and after a reconnect.

## Naming and tenant isolation

`src/state/stub.ts` gets the object with the step 7 helper `tenantObjectName(ctx)`, which gives `org:<orgId>:user:<userId>`. The company and user come only from the verified tenant context. The name must never come from tool input: a `userId` argument would let the model, or a prompt injection in some document, open another user's draft.

`test/drafts.test.ts` proves this:

- The same user ID in two companies gets two different object IDs and two separate drafts.
- A name part containing `:` is refused, so two names can never look alike.
- Extra `userId` and `orgId` arguments sent to `add_to_draft` are dropped, and the draft is still the caller's own.
- One user's draft is never visible to another user.

The cross-tenant suite from steps 6 and 7 still passes.

## Submitting without double orders

`submit_draft` reuses `placeOrder`, the same function behind `create_order` (moved to `src/sales/place-order.ts`), so both paths check the customer and every product the same way, inside one transaction.

- **Clearing.** The draft is cleared only after the order is saved. If a product is wrong, the draft is kept, and the error says which product.
- **Idempotency.** Each draft has an ID. Migration `0011_order_client_ref.sql` adds `orders.client_ref`, unique per company. The order stores the draft's ID there. Suppose the order is saved but the reply is lost before the draft is cleared, and the user retries. The retry finds the existing order under the same company lock and returns it with `already_placed: true`; it does not create a second one. A test plays this exact failure and checks that there is still only one order.

## Rate limit

`limitWriteTools` (`src/state/rate-limit.ts`) wraps every tool that does not say `readOnlyHint: true`. Each one calls `checkWrite()` on the user's object before running. A new write tool is limited by default; it cannot be forgotten. That is nine tools now, including `create_order`, `update_company_playbook` and the admin tools.

When the limit is reached, the tool returns a recoverable error. It says that nothing was changed, gives the number of seconds before trying again, and says that retrying sooner will be refused. The wait comes from the oldest call in the sliding window.

Tests:

- 25 truly simultaneous `clear_draft` calls with `Promise.all`: exactly 20 pass and 5 are refused.
- After 20 writes, `create_order` and `update_company_playbook` are refused too, while `view_draft` and `who_am_i` still work.
- A slot frees exactly when the oldest call is a minute old.

Each counting test uses its own person, so one test never uses up another's limit.

## Alarm clean-up

Every change to a draft sets the object's alarm to a day after the change. When the alarm runs:

- if the draft is still untouched after 24 hours, it is deleted;
- otherwise the alarm is set again for a day after the last change.

A test runs the alarm with `runDurableObjectAlarm`, once on a fresh draft (kept) and once on a draft back-dated by a day (cleared).

## Why orders stay in Neon

Durable Objects hold small per-key state. Orders are business records: they are reported across users, joined with customers and products, and protected by row-level security. That belongs in Neon. A draft becomes an order only through `submit_draft`.

## Infrastructure note

- **Hyperdrive.** The Cloudflare account reached its limit of 10 Hyperdrive configs. Step 11 has its own shared Hyperdrive and branch (`step-11` in the `learn-mcp-steps-10-plus` Neon project). For the enterprise tier it reuses step 10's Hyperdrive and enterprise branch. Migration 0011 only adds a nullable column and an index, so step 10 keeps working on that branch.
- **Durable Objects on the free plan.** They are available on the Workers Free plan with SQLite storage.

## Where to see it in Cloudflare

Go to the Cloudflare dashboard, then Workers and Pages, then `learn-mcp-step-11`, then **Durable Objects**. The `UserState` namespace lists its objects, with their storage and requests.

## Prompts to try

1. "Start a draft order for Karachi Foods: 2 bags of Basmati Rice 5kg."
2. "Add 3 more rice and one Cooking Oil 5L." Then: "What's in my draft?"
3. "Submit it." The model should confirm first, then call `submit_draft`.
4. Rate limit: "Clear my draft 25 times in a row, one call each, and tell me what each call returned." The limit refuses the 21st call within the minute, and the model should wait the seconds it is given.

## Tests

`npm test` runs 133 tests (step 10's 121 plus 12 for Durable Objects) in the Workers runtime. CI (`.github/workflows/step-11.yml`):

- builds the widgets;
- typechecks;
- runs everything against a pgvector service container.

## Tested in Claude and ChatGPT

- **Claude:** I added a custom connector with the `/mcp` URL, signed in with my Stockroom account and allowed access. I asked Claude to add 8 Cooking Oil 5L and 5 Sella Rice 5kg to my draft order and show it. The draft lives in my own Durable Object. Claude showed both lines and a total of 33,450 at list price, and said the draft is kept for a day after its last change and needs a customer before it can be submitted (`claude.png`).
- **ChatGPT:** I asked ChatGPT to add 4 Cooking Oil 5L and 5 Sella Rice 5kg to a draft. It found the draft I had started in Claude (8 and 5) and added to it, giving 12 and 10 and PKR 54,300. That is the point of keeping the draft in a Durable Object per user: it follows the user, not the chat client. Screenshot: `chatgpt.png`.

## Reflection

- **What I learned:** a Durable Object is the right place for small state that must be exactly right for one key, like a counter or a draft. A database is still the right place for records.
- **What was hard:** making submit safe to retry. Clearing the draft first could lose an order, and clearing it last could make two. Storing the draft's ID with the order, under the same lock, fixed both.
- **What I will learn next on my own:** how alarms behave across deploys, and when to use the synchronous SQLite storage API instead of key-value calls.
