// The widgets, served as ui:// resources with the standard MCP Apps
// MIME type. A tool shows one by naming its URI in _meta.ui.resourceUri; a
// host without MCP Apps ignores that and shows the tool's text instead.
import { RESOURCE_MIME_TYPE, RESOURCE_URI_META_KEY, registerAppResource } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { WIDGET_HTML } from "./widgets.generated";

export const WIDGETS = {
  stockTable: {
    uri: "ui://stockroom/stock-table.html",
    file: "stock-table",
    title: "Stock table",
    description: "The company's products with stock on hand, reorder point, quantity on order and status, with filters and paging.",
  },
  reorderForm: {
    uri: "ui://stockroom/reorder-form.html",
    file: "reorder-form",
    title: "Reorder form",
    description: "Suggested purchase orders for low stock, grouped by supplier, with quantities the user can change before creating each order.",
  },
  poCard: {
    uri: "ui://stockroom/po-card.html",
    file: "po-card",
    title: "Purchase-order card",
    description: "One purchase order: supplier, lines, total and where it is in approval and delivery, with approve and receive buttons for the people allowed to use them.",
  },
  kpiDashboard: {
    uri: "ui://stockroom/kpi-dashboard.html",
    file: "kpi-dashboard",
    title: "Inventory dashboard",
    description: "Stock value, low and out-of-stock counts, open and overdue purchase orders, spend against last month and units issued per week.",
  },
  myPlan: {
    uri: "ui://stockroom/my-plan.html",
    file: "my-plan",
    title: "My plan",
    description: "The company's plan and this month's usage against its limit, with an upgrade link for managers that opens Stripe outside the chat.",
  },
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
