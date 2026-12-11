// Purchasing tools: the reorder form, purchase orders, approval, receiving
// and cancelling. Staff create and receive orders; only managers (company
// admins) approve, reject or cancel them. Each order has one approval
// Workflow run, started when the order is made.
import type { CallToolResult, McpServer, RequestStateCodec } from "@modelcontextprotocol/server";
import { z } from "zod";
import { userName } from "../auth/identity";
import { InputProblem, suggestReorders } from "../inventory/inventory";
import { fail, failure, managersOnly, ok } from "../inventory/results";
import { span } from "../observability/trace";
import { ConfirmFields, confirmDestructive, type ConfirmState } from "../security/confirm";
import { tenantEnvelope, type TenantContext } from "../tenant/context";
import type { TenantDb } from "../tenant/router";
import { widgetMeta } from "../ui/widgets";
import { DECISION_EVENT, DELIVERY_EVENT, type Decision, type Delivery, type PoWorkflowParams } from "./approval";
import {
  MAX_PO_LINES,
  PO_STATUSES,
  cancelPurchaseOrder,
  createPurchaseOrder,
  decidePurchaseOrder,
  listPurchaseOrders,
  parsePoId,
  receivePurchaseOrder,
  requirePurchaseOrder,
  type PurchaseOrder,
} from "./orders";

export const PoOutput = z.object({
  po_id: z.string(),
  po_no: z.string(),
  supplier: z.string(),
  supplier_email: z.string().nullable(),
  status: z.enum(PO_STATUSES),
  stage: z.string(),
  note: z.string().nullable(),
  created_by: z.string(),
  approved_by: z.string().nullable(),
  decision_note: z.string().nullable(),
  reminders_sent: z.number(),
  created_at: z.string(),
  sent_at: z.string().nullable(),
  received_at: z.string().nullable(),
  lines: z.array(
    z.object({ line_no: z.number(), sku: z.string(), name: z.string(), unit: z.string(), quantity: z.number(), unit_cost: z.number(), line_total: z.number(), received_qty: z.number() }),
  ),
  total: z.number(),
  currency: z.string(),
  /** What the person looking at the order may do next, for the purchase-order card's buttons. */
  can_decide: z.boolean(),
  can_receive: z.boolean(),
  already_done: z.boolean().optional(),
});
export type PoView = z.infer<typeof PoOutput>;

const PoRef = z.string().trim().min(1).max(20).describe("The purchase order number, for example PO-00012.");
const Item = z.object({
  sku: z.string().trim().min(2).max(32).regex(/^[A-Za-z0-9][A-Za-z0-9-]*$/, "A SKU is letters, digits and dashes").describe("Product SKU, for example BOX-S."),
  quantity: z.number().int().min(1).max(100_000),
});

export type PurchasingDeps = {
  ctx: TenantContext;
  db: TenantDb;
  d1: D1Database;
  workflow: Workflow<PoWorkflowParams>;
  confirm: RequestStateCodec<ConfirmState>;
  currency: () => Promise<string>;
};

/** The order as the card shows it: people by name, and what this caller may do next. */
export async function poView(deps: Pick<PurchasingDeps, "ctx" | "d1" | "currency">, po: PurchaseOrder, extra: { already_done?: boolean } = {}): Promise<PoView> {
  const nameOf = async (id: string | null) => (id ? ((await userName(deps.d1, id))?.name ?? "a former member") : null);
  const { run_id: _run, ...rest } = po;
  return {
    ...rest,
    created_by: (await nameOf(po.created_by)) ?? "unknown",
    approved_by: await nameOf(po.approved_by),
    currency: await deps.currency(),
    can_decide: deps.ctx.role === "admin" && po.status === "pending_approval",
    can_receive: po.status === "sent" || po.status === "overdue",
    ...extra,
  };
}

function describePo(po: PoView): string {
  const lines = po.lines.map((l) => `${l.quantity} ${l.unit} ${l.sku}`).join(", ");
  return `${po.po_no} to ${po.supplier}: ${lines}; total ${po.currency} ${po.total.toLocaleString("en-US")}. Status ${po.status.replace("_", " ")}: ${po.stage}.`;
}

/**
 * Starts the order's approval run. The order is already saved, so if this
 * fails the order still exists; approve_purchase_order starts the run then.
 */
export async function startRun(deps: PurchasingDeps, po: PurchaseOrder): Promise<void> {
  const params: PoWorkflowParams = { envelope: tenantEnvelope(deps.ctx), po_id: po.po_id, plan: deps.ctx.plan?.code };
  try {
    await span("workflow.create", { "stockroom.org_id": deps.ctx.orgId }, () => deps.workflow.create({ id: po.run_id, params }));
  } catch (error) {
    // Already started (a retried call), or the Workflow is unreachable: the order stands either way.
    console.error(JSON.stringify({ event: "po_run_not_started", orgId: deps.ctx.orgId, requestId: deps.ctx.requestId, kind: (error as Error)?.name ?? "unknown" }));
  }
}

/** Wakes the order's run with an event, starting the run first if it never started. */
async function wakeRun(deps: PurchasingDeps, po: PurchaseOrder, type: string, payload: Decision | Delivery): Promise<void> {
  try {
    await span("workflow.send_event", { "stockroom.event": type, "stockroom.org_id": deps.ctx.orgId }, async () => {
      let instance: WorkflowInstance;
      try {
        instance = await deps.workflow.get(po.run_id);
      } catch {
        // The run was never started (see startRun). Starting it now: it reads the saved decision and goes on.
        instance = await deps.workflow.create({ id: po.run_id, params: { envelope: { orgId: deps.ctx.orgId, userId: po.created_by, requestId: deps.ctx.requestId }, po_id: po.po_id, plan: deps.ctx.plan?.code } });
      }
      await instance.sendEvent({ type, payload });
    });
  } catch (error) {
    // A finished run (an overdue order received late) has nobody waiting: the database already has the result.
    console.log(JSON.stringify({ event: "po_event_not_delivered", orgId: deps.ctx.orgId, requestId: deps.ctx.requestId, type, kind: (error as Error)?.name ?? "unknown" }));
  }
}

export function registerPurchasingTools(server: McpServer, deps: PurchasingDeps): void {
  const { ctx, db } = deps;
  const isManager = ctx.role === "admin";

  server.registerTool(
    "open_reorder_form",
    {
      title: "Reorder form",
      description:
        "Works out what to reorder now: every product at or below its reorder point, less what is already on order, grouped by preferred supplier with quantities and costs. " +
        "Use it for 'what should we order', 'reorder low stock' or after a stock movement says a product is low. Opens the reorder form in clients that show apps, " +
        "where the user adjusts quantities and creates one purchase order per supplier; elsewhere, create_purchase_order creates one purchase order directly.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        currency: z.string(),
        groups: z.array(
          z.object({
            supplier: z.string(),
            lead_time_days: z.number(),
            total: z.number(),
            lines: z.array(z.object({ sku: z.string(), name: z.string(), unit: z.string(), on_hand: z.number(), on_order: z.number(), reorder_point: z.number(), quantity: z.number(), unit_cost: z.number() })),
          }),
        ),
        no_supplier: z.array(z.string()),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: widgetMeta("reorderForm"),
    },
    async () => {
      try {
        const plan = await db.read((q) => suggestReorders(q, ctx.orgId));
        const currency = await deps.currency();
        const text = plan.groups.length
          ? `Suggested orders: ${plan.groups.map((g) => `${g.supplier}: ${g.lines.map((l) => `${l.quantity} ${l.sku}`).join(", ")} (${currency} ${g.total.toLocaleString("en-US")})`).join("; ")}.`
          : "Nothing needs reordering: every product is above its reorder point or already on order.";
        const extra = plan.no_supplier.length ? ` ${plan.no_supplier.join(", ")} need a preferred supplier before they can be ordered.` : "";
        return ok(text + extra, { currency, ...plan });
      } catch (error) {
        return failure("open_reorder_form", ctx.requestId, error);
      }
    },
  );

  server.registerTool(
    "create_purchase_order",
    {
      title: "Create a purchase order",
      description:
        "Creates a purchase order to one supplier, priced at what that supplier charges, and sends it for a manager's approval. Nothing goes to the supplier until a manager approves it. " +
        "Confirm the supplier, products and quantities with the user before calling. client_ref (any text unique to this request) makes a retry safe. Opens the purchase-order card.",
      inputSchema: z.object({
        supplier: z.string().trim().min(1).max(120).describe("The supplier's name as list_suppliers shows it."),
        items: z.array(Item).min(1).max(MAX_PO_LINES),
        note: z.string().trim().max(1000).optional().describe("A note for the supplier, for example delivery instructions."),
        client_ref: z.string().trim().min(8).max(100).optional().describe("Optional. The same value on a retry returns the order already made instead of a second one."),
      }),
      outputSchema: PoOutput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: widgetMeta("poCard"),
    },
    async ({ supplier, items, note, client_ref }) => {
      try {
        const made = await db.write((q) => createPurchaseOrder(q, ctx.orgId, ctx.userId, { supplier, items, note }, client_ref ? `req:${client_ref}` : undefined));
        if (!made.already_created) await startRun(deps, made.po);
        const view = await poView(deps, made.po, { already_done: made.already_created });
        const lead = made.already_created ? "This request already made the order below; no second order was created. " : "Created. ";
        return ok(`${lead}${describePo(view)} A manager approves it with approve_purchase_order.`, view);
      } catch (error) {
        return failure("create_purchase_order", ctx.requestId, error);
      }
    },
  );

  server.registerTool(
    "list_purchase_orders",
    {
      title: "Purchase orders",
      description: "Lists the company's purchase orders, newest first: open ones by default (waiting for approval, approved, sent, overdue), or all, or one status.",
      inputSchema: z.object({ status: z.enum(["open", "all", ...PO_STATUSES]).default("open") }),
      outputSchema: z.object({
        status: z.string(),
        currency: z.string(),
        orders: z.array(z.object({ po_id: z.string(), po_no: z.string(), supplier: z.string(), status: z.enum(PO_STATUSES), stage: z.string(), created_at: z.string(), lines: z.number(), total: z.number() })),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ status }) => {
      try {
        const orders = await db.read((q) => listPurchaseOrders(q, ctx.orgId, status));
        const currency = await deps.currency();
        const text = orders.length
          ? orders.map((o) => `${o.po_no} ${o.supplier}, ${o.status.replace("_", " ")}, ${currency} ${o.total.toLocaleString("en-US")}`).join("; ")
          : `No ${status === "all" ? "" : `${status.replace("_", " ")} `}purchase orders.`;
        return ok(text, { status, currency, orders });
      } catch (error) {
        return failure("list_purchase_orders", ctx.requestId, error);
      }
    },
  );

  server.registerTool(
    "get_purchase_order",
    {
      title: "Purchase order",
      description:
        "Shows one purchase order: supplier, lines and total, status, and what its approval run is doing now (waiting for a manager, waiting for delivery, reminders sent). Opens the purchase-order card.",
      inputSchema: z.object({ po: PoRef }),
      outputSchema: PoOutput,
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: widgetMeta("poCard"),
    },
    async ({ po }) => {
      try {
        const order = await db.read((q) => requirePurchaseOrder(q, ctx.orgId, parsePoId(po)));
        const view = await poView(deps, order);
        return ok(describePo(view), view);
      } catch (error) {
        return failure("get_purchase_order", ctx.requestId, error);
      }
    },
  );

  server.registerTool(
    "approve_purchase_order",
    {
      title: "Approve or reject a purchase order (managers)",
      description:
        "A manager's decision on an order waiting for approval. approve sends it to the supplier and starts waiting for the delivery, with reminders; reject closes it. " +
        "Managers only; staff get a permission error, so do not retry. Show the order to the manager first.",
      inputSchema: z.object({
        po: PoRef,
        decision: z.enum(["approve", "reject"]),
        note: z.string().trim().max(500).optional().describe("Why, for a rejection or a condition."),
      }),
      outputSchema: PoOutput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      _meta: widgetMeta("poCard"),
    },
    async ({ po, decision, note }) => {
      if (!isManager) return managersOnly("approve or reject purchase orders");
      try {
        const order = await db.write((q) => decidePurchaseOrder(q, ctx.orgId, parsePoId(po), ctx.userId, decision, note));
        await wakeRun(deps, order, DECISION_EVENT, { approver_id: ctx.userId, decision, request_id: ctx.requestId });
        const view = await poView(deps, order);
        const next = decision === "approve" ? " It is being sent to the supplier now; get_purchase_order shows when it has gone." : "";
        return ok(`${decision === "approve" ? "Approved" : "Rejected"}. ${describePo(view)}${next}`, view);
      } catch (error) {
        return failure("approve_purchase_order", ctx.requestId, error);
      }
    },
  );

  server.registerTool(
    "receive_purchase_order",
    {
      title: "Receive a delivery",
      description:
        "Records the delivery of a sent purchase order: adds the received quantities to stock and closes the order. Leave received out when everything arrived; " +
        "otherwise list the SKUs whose quantity differs. Safe to retry: a delivery is never added twice.",
      inputSchema: z.object({
        po: PoRef,
        received: z.array(z.object({ sku: Item.shape.sku, quantity: z.number().int().min(0).max(200_000) })).max(MAX_PO_LINES).optional().describe("Only lines that did not arrive in full."),
      }),
      outputSchema: PoOutput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: widgetMeta("poCard"),
    },
    async ({ po, received }) => {
      try {
        const result = await db.write((q) => receivePurchaseOrder(q, ctx.orgId, ctx.userId, parsePoId(po), received));
        if (!result.already_received) await wakeRun(deps, result.po, DELIVERY_EVENT, { received_by: ctx.userId, request_id: ctx.requestId });
        const view = await poView(deps, result.po, { already_done: result.already_received });
        const short = view.lines.filter((l) => l.received_qty < l.quantity).map((l) => `${l.sku} ${l.received_qty} of ${l.quantity}`);
        const text = result.already_received
          ? `${view.po_no} was already received; nothing was added again.`
          : `Received ${view.po_no}: stock updated.${short.length ? ` Short: ${short.join(", ")}.` : " Everything arrived."}`;
        return ok(text, view);
      } catch (error) {
        return failure("receive_purchase_order", ctx.requestId, error);
      }
    },
  );

  server.registerTool(
    "cancel_purchase_order",
    {
      title: "Cancel a purchase order (managers)",
      description:
        "Cancels an order that has not been received, and stops its approval run. If it was already sent, tell the supplier too. Managers only. " +
        "Asks the user to confirm by typing CANCEL (a form where the client supports one, otherwise a confirmation_token to send back with confirm_text).",
      inputSchema: z.object({ po: PoRef, reason: z.string().trim().max(500).optional(), ...ConfirmFields }),
      outputSchema: PoOutput.partial().extend({ confirmation_required: z.boolean().optional(), confirmation_token: z.string().optional() }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args, serverCtx): Promise<CallToolResult> => {
      if (!isManager) return managersOnly("cancel purchase orders");
      try {
        const poId = parsePoId(args.po);
        const current = await db.read((q) => requirePurchaseOrder(q, ctx.orgId, poId));
        if (current.status === "cancelled") return ok(`${current.po_no} is already cancelled.`, await poView(deps, current, { already_done: true }));
        const confirmation = await confirmDestructive(deps.confirm, serverCtx, {
          tool: "cancel_purchase_order",
          args: { ...args, po: poId },
          expect: "CANCEL",
          field: "CANCEL",
          what: `This cancels ${current.po_no} to ${current.supplier} (${current.lines.length} lines, total ${await deps.currency()} ${current.total.toLocaleString("en-US")}).${current.status === "sent" || current.status === "overdue" ? " It was already sent, so the supplier must be told as well." : ""}`,
        });
        if (!confirmation.confirmed) return confirmation.result;
        const { po, was } = await db.write((q) => cancelPurchaseOrder(q, ctx.orgId, poId, ctx.userId, args.reason));
        try {
          await (await deps.workflow.get(po.run_id)).terminate();
        } catch {
          // No run, or it already finished: nothing is waiting on this order.
        }
        const view = await poView(deps, po);
        return ok(`Cancelled ${po.po_no}.${was === "sent" || was === "overdue" ? ` It had been sent: tell ${po.supplier}${po.supplier_email ? ` at ${po.supplier_email}` : ""}.` : ""}`, view);
      } catch (error) {
        if (error instanceof InputProblem) return fail(error.message);
        return failure("cancel_purchase_order", ctx.requestId, error);
      }
    },
  );
}
