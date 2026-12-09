// The widgets, served as ui:// resources with the standard MCP Apps
// MIME type. A tool shows one by naming its URI in _meta.ui.resourceUri; a
// host without MCP Apps ignores that and shows the tool's text instead.
import { RESOURCE_MIME_TYPE, RESOURCE_URI_META_KEY, registerAppResource } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { WIDGET_HTML } from "./widgets.generated";

export const WIDGETS = {
  ordersTable: { uri: "ui://stockroom/orders-table.html", file: "orders-table", title: "Orders table", description: "A table of the company's orders with paging and order details." },
  salesChart: { uri: "ui://stockroom/sales-chart.html", file: "sales-chart", title: "Sales chart", description: "Sales totals and a revenue chart by month, product or customer." },
  orderForm: { uri: "ui://stockroom/order-form.html", file: "order-form", title: "Order form", description: "A form to create an order for one of the company's customers." },
  taskStatus: { uri: "ui://stockroom/task-status.html", file: "task-status", title: "Report status", description: "The progress of a sales report run, then the finished report." },
  myPlan: { uri: "ui://stockroom/my-plan.html", file: "my-plan", title: "My plan", description: "The company's plan and this month's usage against its limit, with an upgrade link for admins that opens Stripe outside the chat." },
  kpiCards: { uri: "ui://stockroom/kpi-cards.html", file: "kpi-cards", title: "KPI cards", description: "Headline sales numbers for a period, each against the previous period, with a revenue trend and target progress." },
} as const;

export type WidgetName = keyof typeof WIDGETS;

/** _meta for a tool that shows a widget: the standard key, plus the older flat key some hosts still read. */
export function widgetMeta(name: WidgetName): { ui: { resourceUri: string }; [RESOURCE_URI_META_KEY]: string } {
  const uri = WIDGETS[name].uri;
  return { ui: { resourceUri: uri }, [RESOURCE_URI_META_KEY]: uri };
}

/** Registers every widget. The HTML is the same for every company: data only arrives in tool results. */
export function registerWidgets(server: McpServer): void {
  for (const widget of Object.values(WIDGETS)) {
    registerAppResource(
      server,
      widget.title,
      widget.uri,
      {
        description: widget.description,
        // No external origins: the widget loads nothing and calls tools only through the host.
        _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] }, prefersBorder: false } },
      },
      async () => ({
        contents: [{ uri: widget.uri, mimeType: RESOURCE_MIME_TYPE, text: WIDGET_HTML[widget.file] }],
      }),
    );
  }
}
