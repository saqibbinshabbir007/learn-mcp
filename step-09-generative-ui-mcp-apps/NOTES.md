# Step 09: Generative UI with MCP Apps

Live MCP URL: https://learn-mcp-step-09.saqibshabbir.workers.dev/mcp

## What I built

The step 8 server now shows real screens in the chat. There are three React widgets, built only with the standard MCP Apps API (`@modelcontextprotocol/ext-apps` 2.0.4), so the same server works in Claude and in ChatGPT.

| Widget | Tool that opens it | What the user can do in it | Tools it calls back |
| --- | --- | --- | --- |
| Orders table (`ui://stockroom/orders-table.html`) | `list_orders` | Read the orders, load the next page, open an order to see its products | `list_orders` with `nextCursor`, `get_order` |
| Sales chart (`ui://stockroom/sales-chart.html`) | `get_sales_summary` | See revenue, orders and units, and regroup the chart by month, product or customer | `get_sales_summary` |
| Order form (`ui://stockroom/order-form.html`) | `open_order_form` (new, read-only) | Pick a customer, products and quantities, see the total, press Create order | `create_order` |

- **How a tool shows a widget.** The tool's `_meta.ui.resourceUri` names the `ui://` resource. I also set the older flat key `ui/resourceUri`, which some hosts still read. The resource is served with the MCP Apps MIME type `text/html;profile=mcp-app`.
- **The tool still returns its normal result.** The structured content is the widget's data, and the text summary is what a client without MCP Apps shows instead.
- **One self-contained file per widget.** `npm run build:widgets` bundles each widget with Vite and `vite-plugin-singlefile`, so every script and style is inlined, because the host's sandboxed iframe may not fetch anything. The script writes the files into `src/ui/widgets.generated.ts`, which the Worker serves. The build is git-ignored and runs before `dev`, `test` and `deploy`.
- **The resources declare no outside origins** (`connectDomains` and `resourceDomains` are empty). A widget reaches data only through `app.callServerTool`, which goes through the host to `/mcp` with the user's own token.
- **Theming and size.**
  - `useHostStyles` applies the host's colors, fonts and radii through its CSS variables. `applyDocumentTheme` follows light and dark, and the fallbacks cover a host that sends nothing.
  - `autoResize` keeps the frame as tall as the content.
  - The widgets have table captions, `aria-pressed` on the chart buttons, keyboard-openable rows and `role="alert"` errors.
- **The model knows what the user did.** After a regroup or a created order, the widget calls `updateModelContext`, so the model knows without a chat message. For example, it will not create the same order twice.
- **A local preview host.** `npm run preview:widgets` (in `preview/`) plays the host's part with the standard `AppBridge` and sample data. I used it to check rendering, the theme switch and the callbacks before deploying.

## How the model picks a widget

This is the "fixed screens" approach from book lesson 20.10: the model chooses one fixed screen per request and the server fills it with data. The tool descriptions say what each screen is for:

- "see or browse orders" gives the table;
- "a chart, a trend or a breakdown" gives the chart;
- "enter or place an order when the details are not settled" gives the form.

`open_order_form` also says that if the user has already confirmed every detail in the chat, the model should call `create_order` directly instead. The server instructions repeat the three choices.

Prompts that should each give a different widget:

1. "Show me our orders from November." The orders table.
2. "Chart our revenue by month this year." The sales chart. Then press "By customer" in the chart.
3. "I want to place an order for Karachi Foods." The order form, with Karachi Foods already chosen.
4. "Which customers bought the most?" The sales chart grouped by customer.

## Tenant isolation

The widget HTML is the same file for every company and holds no data. Every row a widget shows comes from a tool result, and every button calls a tool through the host. The server cannot tell a widget's call from the model's, so each call goes through the same path:

- the token is verified;
- membership is re-checked;
- the company is set in the transaction;
- row-level security applies.

`test/widgets.test.ts` proves it:

- The resources return the same HTML for two companies, with no company data in it.
- `open_order_form` lists only the caller's customers and products. A prefill naming another company's customer is dropped.
- The table's "Show more" cursor taken from one company and replayed by another returns only the second company's orders.
- The form's Create order with another company's customer email is refused, and the error names no other company's customers.
- Opening the form creates nothing.

## Tests

`npm test` runs 111 tests (the 100 from step 8 plus 11 for widgets) in the Workers runtime against a local Postgres with pgvector. CI (`.github/workflows/step-09.yml`):

- builds the widgets;
- typechecks the server and the widgets;
- runs the suite against a pgvector service container.

## Differences between clients (to fill in after testing)

- Claude web and Desktop:
- ChatGPT:

## Tested in Claude and ChatGPT

- **Claude:** I added a custom connector with the `/mcp` URL, signed in with my Stockroom account and allowed access. I asked Claude to open the order form for Karachi Foods. The `open_order_form` widget opened inside the chat with Karachi Foods already picked. I chose Banaspati Ghee 5kg with a quantity of 10 and the widget showed the line total, 27,500. Nothing was booked, because the order is only created when I press Create order (`claude.png`).
- **ChatGPT:** I asked to open the order form for 10 Banaspati Ghee 5kg. The order form widget opened inside ChatGPT with the product and quantity filled in and a total of 27,500, waiting for me to pick a customer. Screenshot: `chatgpt.png`.

## Reflection

- **What I learned:** a widget is a view and nothing more. The data still comes from tool results, and every button is a tool call that the server checks like any other. That is why the widget work did not weaken tenant isolation.
- **What was hard:** fitting React into a sandboxed iframe that may not load anything, and keeping the Worker small. Inlining each bundle into one HTML file solved the first. Measuring the Worker (1.2 MB gzipped, under the 3 MB free limit) showed the second was fine for now.
- **What I will learn next on my own:** sharing one React bundle across the three widgets, to cut the size by two thirds, and how each host handles `requestDisplayMode` for a fullscreen chart.
