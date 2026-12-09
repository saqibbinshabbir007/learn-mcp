// Sample answers for the widget preview. samples.json holds real results the
// tools returned for the demo company (scripts/lib/demo-inventory.ts), so the
// shapes match the server exactly. A few calls are answered by changing them.
import samples from "./samples.json";

type Result = { content: { type: "text"; text: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean };
type StockRow = { sku: string; status: string };

const recorded = samples as unknown as Record<string, Result>;
const copy = (key: string): Result => structuredClone(recorded[key]!);

export function sampleCall(name: string, args: Record<string, unknown>): Result {
  switch (name) {
    case "list_stock": {
      const result = copy("list_stock");
      const filter = (args.filter as string) ?? "all";
      const content = result.structuredContent!;
      const rows = content.rows as StockRow[];
      content.rows = filter === "all" ? rows : rows.filter((r) => (filter === "out" ? r.status === "out" : r.status !== "ok"));
      content.filter = filter;
      return result;
    }
    case "approve_purchase_order":
    case "receive_purchase_order": {
      const result = copy("create_purchase_order");
      const status = name === "receive_purchase_order" ? "received" : args.decision === "reject" ? "rejected" : "approved";
      Object.assign(result.structuredContent!, { status, stage: status === "approved" ? "approved, sending to the supplier" : status, can_decide: false, can_receive: false });
      return result;
    }
    default:
      return recorded[name] ? copy(name) : { content: [{ type: "text", text: `No sample for ${name}` }], isError: true };
  }
}

export const SAMPLE = {
  "stock-table": { tool: "list_stock", input: {} },
  "reorder-form": { tool: "open_reorder_form", input: {} },
  "po-card": { tool: "create_purchase_order", input: { supplier: "Mehran", items: [{ sku: "BOX-S", quantity: 50 }, { sku: "TAPE-48", quantity: 30 }] } },
  "kpi-dashboard": { tool: "get_inventory_kpis", input: {} },
  "my-plan": { tool: "get_my_plan", input: {} },
} as const;
