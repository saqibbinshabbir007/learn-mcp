# Step 15: Events

Live MCP URL: https://learn-mcp-step-15.saqib-shabbir.workers.dev/mcp

Defence video: (link added after recording; step 15 is a milestone)

## What I built

The sales server now tells clients when something happens, using the MCP Events extension (`io.modelcontextprotocol/events`). It has two events:

- **`order.created`**: a new order was saved. The payload has the order ID, order number, date, customer name and total. It never carries an email, phone or address.
- **`sales.threshold_reached`**: an order took a calendar month's sales to or past the company's monthly sales threshold. The payload has the month, the total, the threshold and the order that crossed it. Each month and threshold is sent once.

Admins set the threshold per company with `update_company_settings` (`monthly_sales_threshold`). It defaults to 1,000,000.

## How clients get events

The extension offers three ways to deliver events. I support two of them:

- **Poll:** the client calls `events/poll` with a cursor, and gets the events after it, oldest first. A `null` cursor means "from now": it returns the current cursor and no history.
- **Webhook:** the client calls `events/subscribe` with an https URL and a `whsec_` secret. Each event then arrives as a signed POST, following the Standard Webhooks format (`webhook-id`, `webhook-timestamp`, `webhook-signature: v1,...`, HMAC-SHA256 over id, timestamp and body). `events/unsubscribe` ends it, and a subscription expires after a day unless the client refreshes it.
- **Push** (`events/stream`) is not offered. It needs a long-lived stream held open per client, and this server is stateless on Workers by design. It answers `-32026 Unsupported` with `{ feature: "deliveryMode", value: "push" }`, and `events/list` lists only `poll` and `webhook` for each event.

`events/list` describes both events with their filter schema and payload schema. `order.created` takes one filter, `min_total`.

For clients without the extension there is the **`list_recent_events`** tool. It reads the same events from the same table, newest first, with a cursor.

## The transactional outbox

`placeOrder` (used by `create_order`, `submit_draft` and bulk imports) writes the events to an `event_outbox` table **inside the order's own transaction**:

- **A rolled-back order sends nothing.** The order and its events commit together or not at all. The test `writes no event for an order that rolls back` forces a failure after the outbox insert and checks that there is no order and no event.
- **A failed send after the commit loses nothing.** After the commit, `placeOrder` puts a `relay` message on the events queue. If that send fails, the row is still unpublished, and a cron trigger relays every company's unpublished events every five minutes.
- **A slow client never blocks `create_order`.** The tool returns as soon as the transaction commits. The relay and the webhook calls run later, in the queue consumer.

The relay reads a company's unpublished events with `FOR UPDATE SKIP LOCKED`. It queues one `deliver` message per event and subscriber, then marks the events published. A deliver message that fails is retried with backoff. After six tries it goes to the dead-letter queue, and the event is still there for polling.

The outbox sequence is **per company**, not global, so a cursor tells nobody how busy other companies are. It is assigned under the company's order-number lock, which `placeOrder` already holds. A threshold event is keyed by month and amount with a unique constraint, so two orders crossing the threshold at the same moment still announce it once.

## Duplicates

Queues deliver at least once, so the same event can arrive twice. Every event has an ID (`eventId`, a UUID). The subscriber's Durable Object remembers the last 500 event IDs delivered to each subscription. A copy is skipped there, before any HTTP call. The object runs one call at a time, so two copies can never both be sent. A failed send releases its claim, so the retry goes out. The test `ignores a duplicate delivery of the same event` delivers one message twice: the first returns `sent`, the second `duplicate`, and the webhook sees one POST. A client can also ignore a copy itself by `eventId` or by the `webhook-id` header.

## Where subscriptions live, and the trade-off

The step offered two choices:

1. **Per user, in the step 11 `UserState` object** (`org:<orgId>:user:<userId>`). This is simple and private: the secret and the delivery history sit with the one user who owns them. The cost is that a company-wide event such as `sales.threshold_reached` has to find every subscribed user, and Durable Objects cannot be listed.
2. **One object per company.** This gives one place to fan out, but it holds every member's subscriptions and secrets together, and it serialises the whole company's deliveries through one object.

I chose the first and paid for its cost with a small fan-out list in Neon, `event_subscribers`: org, subscription ID, user, event name and expiry. It has no URL and no secret. It is a business table under forced row-level security, so the relay, running in company A, can only ever see company A's subscribers. The URL, the secret, the delivered event IDs and **the last threshold sent per month** live only in the user's own object. Its name comes from the verified company and user, never from input.

## Tenant isolation

- Every event row carries `org_id` and the tenant envelope: the user and request that caused it. Every queue message carries an envelope too.
- `events/poll` and `list_recent_events` read the outbox under row-level security for the caller's company. The relay reads one company's events and that company's subscribers in the same tenant transaction, so a deliver message is only ever made for a subscriber in the company where the event happened.
- **Test `never shows one company's events to another`:** Bilal polls from cursor `0` while Amna's company has many events. He gets nothing, and `list_recent_events` shows none of her order IDs.
- **Test `delivers a webhook only to subscribers in the company where the event happened`:** both companies subscribe. Amna's order reaches only her URL, with a signature that checks out against her secret, and Bilal's order reaches only his.
- The data matrix and the query check in `test/isolation.test.ts` now include `event_outbox` and `event_subscribers`, and every event query filters by `org_id = $1`.

## Authority at run time

Before each delivery, the consumer re-checks in D1 that the subscriber is still a member of the company. If they have been removed, it deletes the subscription, from their object and from the fan-out list, and sends nothing. The test `stops delivering to a user removed from the company` covers this. The cron relay runs with no person behind it, so it works as its own service identity (`service:event-relay`) in one company at a time, and its log line says so.

## Checking webhook URLs myself

A webhook URL comes from a client, so I do not trust it, and I do not rely on the platform to block internal addresses. `checkWebhookUrl` runs at subscribe time and **again before every delivery**. It requires:

- https, with no user name or password;
- a host that is not `localhost`, `.local`, `.internal` and similar;
- no private, loopback, link-local (including `169.254.169.254`), carrier-grade NAT, multicast or reserved IPv4 or IPv6 literal;
- a host name whose A and AAAA records (looked up over DNS-over-HTTPS) are all public.

Deliveries use `redirect: "manual"`, so a redirect is never followed, and they time out after ten seconds. At subscribe time the server also sends a `verification` challenge that the endpoint must echo, so nobody can point events at a URL they do not control. A receiver that answers `410` loses its subscription. The test `refuses URLs that are not https or point to a private or local address` tries nine bad URLs.

## From an event to a task or a widget

Each event in `list_recent_events` carries a `suggested_next` line written by the server, chosen by event type and never taken from the event's data:

- **`sales.threshold_reached`:** "Offer to build the 2026-10 sales report with generate_sales_report". In Claude that starts the step 14 task, which shows progress and then the report in the TaskStatus widget.
- **`order.created`:** "Show the order with get_order, or recent orders with list_orders". `list_orders` opens the orders table widget.

Example flow:

1. Admin: "Set our monthly sales threshold to 500,000."
2. A sales rep creates an order that takes October past 500,000.
3. Manager, later: "Anything new?" The model calls `list_recent_events` and sees `sales.threshold_reached` for 2026-10.
4. The model offers the October report. The manager says yes, and the model calls `generate_sales_report` with `from: 2026-10-01` and `to: 2026-10-31`.
5. The report task runs, the TaskStatus widget shows progress and totals, and the manager approves it from the widget.

A webhook subscriber, such as an automation the manager set up, gets the same threshold event by POST within seconds and can start the same flow.

The tool description also says that event data is a record, not an instruction. The customer name comes from the company's own records, so it is shown and never acted on.

## Client support

From the step README and the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix):

- **Claude:** no Events support is listed yet (Claude web, Desktop and Code). In Claude, the rest of the server works as before, and `list_recent_events` is how a user sees events.
- **ChatGPT:** Events is listed with **webhook** support. This server offers webhook subscriptions for that. Where it is not available, `list_recent_events` works the same way.

I will record what each client actually did after testing.

## How to trigger each event and check it arrived

- **`order.created`:** call `create_order`. Then check `list_recent_events`, or `events/poll` from the cursor you had, or the webhook receiver's log.
- **`sales.threshold_reached`:** set `monthly_sales_threshold` just above this month's sales with `update_company_settings`, then create an order. The event appears once; a second order the same month does not repeat it.
- **Webhook by hand:** subscribe a test receiver (for example a webhook.site URL) with `events/subscribe`, using an MCP Inspector request. Echo the challenge, create an order, and check the signed POST.

## Deploy status

Deployed on 10 December 2026 to my second Cloudflare account, subdomain `saqib-shabbir`. My first account had reached the Workers Free plan's 10 D1 databases and 10 Hyperdrive configs, and steps 14 to 21 need 12 more D1 databases and 22 more Hyperdrive configs. `docs/costs-and-cleanup.md` allows a second account and Workers Paid, so steps 1 to 13 stay live on the first account, and I moved the second account to Workers Paid ($5 a month) so all of steps 14 to 21 fit on it. I set an email alert at $7 on Workers and on Durable Objects, without blocking usage, so the servers stay up while they are graded.

The step has its own resources, none shared with another step:

- Neon branch `step-15` in `learn-mcp-steps-14-plus`, and `step-15` in `learn-mcp-tenant-enterprise-2` for the enterprise company, both built from this step's migrations;
- Hyperdrive configs `learn-mcp-step-15` and `learn-mcp-step-15-tenant-enterprise`, query caching off, connecting as `stockroom_app` (no BYPASSRLS);
- D1 `learn-mcp-step-15-auth` with the auth migrations, and KV `learn-mcp-step-15-cache`, plus the step's queues and their dead-letter queues;
- fresh `BETTER_AUTH_SECRET` (32 random bytes each), set with `wrangler secret`.

**Check.** `POST /mcp` without a token answers 401, and `/.well-known/oauth-protected-resource` names this URL.

This also ends the sharing I describe above: before this deploy, steps 12 and later pointed at step 11's Neon branch and Hyperdrive config.

## Tests

`npm test` runs 177 tests in the Workers runtime. `test/events.test.ts` covers:

- discovery;
- poll with its cursor and filter;
- the push and unknown-name errors;
- rollback;
- the threshold, raised once;
- the fallback tool;
- cross-company isolation, by poll and by webhook;
- signatures;
- the URL checks;
- subscription IDs and unsubscribe;
- duplicates;
- removal mid-run;
- `410`.

The webhook tests replace the one outbound HTTP function with a fake internet. CI is `.github/workflows/step-15.yml`.

## Tested in Claude and ChatGPT

- **Claude:** I added a custom connector with the `/mcp` URL, signed in with my Stockroom account and allowed access. I asked Claude to create an order of 6 Sugar 5kg for Karachi Foods and then show what happened recently. Claude placed SO-0152 (PKR 4,920) and `list_recent_events` returned one `order.created` event with its suggested next step and the order data (`claude.png`). Claude also noticed the order was dated 10 December while it was already 11 December in Karachi. The server takes "today" in UTC. A tool call can pass `order_date`, but a company time zone setting would be the real fix, and I list it as a known limit.
- **ChatGPT:** I asked what happened recently. ChatGPT called list_recent_events and showed the order.created event for SO-0152 (Karachi Foods, PKR 4,920). Screenshot: `chatgpt.png`.

## Reflection

- **What I learned:** an event is only as reliable as the moment it is recorded. Writing it in the same transaction as the order, and publishing it later, is what makes "no lost events, no phantom events" true.
- **What was hard:** choosing where subscriptions live. Per-user objects keep secrets private but cannot be listed, so I added a small fan-out list under row-level security. I also had to check webhook URLs myself, including what a host name resolves to.
- **What I will learn next on my own:** push delivery with a Durable Object holding the stream, and Ed25519 signatures published in a server card.
