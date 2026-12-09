import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { RequestStateCodec } from "@modelcontextprotocol/server";
import { ConfirmFields, confirmDestructive, type ConfirmState } from "../security/confirm";
import { InputProblem } from "../inventory/inventory";
import { createPurchaseOrder, type PurchaseOrder } from "../purchasing/orders";
import { widgetMeta } from "../ui/widgets";
import { PoOutput, poView, type PurchasingDeps } from "../purchasing/tools";
import type { Draft, UserState } from "./user-state";
import { MAX_DRAFT_LINES } from "./user-state";

const DraftSchema = z.object({
  id: z.string(),
  supplier: z.string().nullable(),
  note: z.string().nullable(),
  items: z.array(z.object({ sku: z.string(), quantity: z.number() })),
  created_at: z.string(),
  updated_at: z.string(),
});

const DraftOutput = z.object({ draft: DraftSchema.nullable() });
const ClearOutput = z.object({
  draft: DraftSchema.nullable().optional(),
  confirmation_required: z.boolean().optional(),
  confirmation_token: z.string().optional(),
});

const AddToDraftInput = z.object({
  items: z
    .array(
      z.object({
        sku: z.string().trim().min(2).max(32).regex(/^[A-Za-z0-9][A-Za-z0-9-]*$/, "A SKU is letters, digits and dashes").describe("Product SKU, for example BOX-S."),
        quantity: z.number().int().min(1).max(100_000).describe("How many to add. Added to any quantity already in the draft."),
      }),
    )
    .max(MAX_DRAFT_LINES)
    .describe("Products to add. May be empty when only the supplier or note changes."),
  supplier: z.string().trim().min(1).max(120).optional().describe("The supplier to order from. Sets or changes the draft's supplier."),
  note: z.string().trim().max(1000).optional().describe("A note for the supplier."),
});

function describe(draft: Draft): string {
  const lines = draft.items.map((line) => `${line.quantity} x ${line.sku}`).join(", ") || "no products yet";
  return `Purchase-order draft for ${draft.supplier ?? "no supplier yet"}: ${lines}.`;
}

function fail(text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}

/** Logs the kind of failure only, never the error text, which may hold data. */
function failure(tool: string, error: unknown, requestId: string): CallToolResult {
  console.error(JSON.stringify({ event: "tool_error", tool, requestId, kind: (error as Error)?.name ?? "unknown" }));
  return fail("The draft could not be reached just now. Nothing was changed. Try again in a moment.");
}

/**
 * Purchase-order drafts, built over several messages ("add 20 boxes... and
 * tape... from Mehran") and kept in the user's own UserState object. The
 * object is chosen from the verified company and user (stub), never by input.
 */
export function registerDraftTools(
  server: McpServer,
  deps: Pick<PurchasingDeps, "ctx" | "db" | "d1" | "currency">,
  state: () => DurableObjectStub<UserState>,
  confirm: RequestStateCodec<ConfirmState>,
  startRun: (po: PurchaseOrder) => Promise<void>,
): void {
  const { ctx, db } = deps;

  server.registerTool(
    "add_to_po_draft",
    {
      title: "Add to the purchase-order draft",
      description:
        "Adds products to the user's purchase-order draft, and sets its supplier or note. Use it when the user builds an order over several messages; " +
        "each call adds to what is there (quantities add up). Nothing is ordered until submit_po_draft. The draft is the user's own, kept for a day after the last change.",
      inputSchema: AddToDraftInput,
      outputSchema: DraftOutput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ items, supplier, note }) => {
      if (items.length === 0 && !supplier && !note) return fail("Nothing to add: give at least one product, a supplier or a note.");
      try {
        const result = await state().addToDraft({ items, supplier, note });
        if ("problem" in result) return fail(result.problem);
        return { content: [{ type: "text", text: `${describe(result.draft)} Call submit_po_draft when the user confirms it.` }], structuredContent: { draft: result.draft } };
      } catch (error) {
        return failure("add_to_po_draft", error, ctx.requestId);
      }
    },
  );

  server.registerTool(
    "view_po_draft",
    {
      title: "Show the purchase-order draft",
      description: "Shows the user's purchase-order draft: supplier, note and products. Products and prices are checked only at submit_po_draft.",
      inputSchema: z.object({}),
      outputSchema: DraftOutput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const draft = await state().viewDraft();
        return { content: [{ type: "text", text: draft ? describe(draft) : "There is no purchase-order draft. Start one with add_to_po_draft." }], structuredContent: { draft } };
      } catch (error) {
        return failure("view_po_draft", error, ctx.requestId);
      }
    },
  );

  server.registerTool(
    "clear_po_draft",
    {
      title: "Clear the purchase-order draft",
      description:
        "Throws away the user's purchase-order draft. Orders already created are not touched. If the draft has products, it asks the user to confirm by typing CLEAR " +
        "(a form where the client supports one, otherwise a confirmation_token to send back with confirm_text).",
      inputSchema: z.object(ConfirmFields),
      outputSchema: ClearOutput,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args, serverCtx) => {
      try {
        const current = await state().viewDraft();
        if (current && current.items.length > 0) {
          const lines = current.items.map((l) => `${l.quantity} x ${l.sku}`).join(", ");
          const confirmation = await confirmDestructive(confirm, serverCtx, {
            tool: "clear_po_draft",
            args: { ...args, draft_id: current.id },
            expect: "CLEAR",
            what: `This throws away your purchase-order draft (${lines}).`,
            field: "CLEAR",
          });
          if (!confirmation.confirmed) return confirmation.result;
        }
        const draft = await state().clearDraft();
        return { content: [{ type: "text", text: draft ? "Cleared the purchase-order draft." : "There was no draft to clear." }], structuredContent: { draft: null } };
      } catch (error) {
        return failure("clear_po_draft", error, ctx.requestId);
      }
    },
  );

  server.registerTool(
    "submit_po_draft",
    {
      title: "Submit the draft as a purchase order",
      description:
        "Turns the user's draft into a purchase order waiting for a manager's approval, then clears the draft. It checks the supplier, every SKU and the supplier's prices first and, " +
        "if one is wrong, says which and keeps the draft so it can be fixed. Confirm the supplier, products and quantities with the user first. " +
        "Safe to retry: a draft is never ordered twice. Opens the purchase-order card.",
      inputSchema: z.object({}),
      outputSchema: PoOutput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: widgetMeta("poCard"),
    },
    async () => {
      try {
        const stub = state();
        const draft = await stub.viewDraft();
        if (!draft || draft.items.length === 0) return fail("There is no draft with products to submit. Add products with add_to_po_draft first.");
        if (!draft.supplier) return fail("The draft has no supplier yet. Ask the user which supplier and add it with add_to_po_draft (supplier).");
        // The draft's ID goes with the order, so a retry after a lost reply finds this order instead of making a second.
        const made = await db.write((q) =>
          createPurchaseOrder(q, ctx.orgId, ctx.userId, { supplier: draft.supplier!, items: draft.items, note: draft.note ?? undefined }, `draft:${draft.id}`),
        );
        if (!made.already_created) await startRun(made.po);
        // Cleared only now, after the order is saved. If this fails, the retry above returns the same order.
        await stub.finishDraft(draft.id);
        const view = await poView(deps, made.po, { already_done: made.already_created });
        const text = made.already_created
          ? `This draft was already submitted as ${view.po_no}; no second order was made. The draft is now cleared.`
          : `Created ${view.po_no} to ${view.supplier}, total ${view.currency} ${view.total.toLocaleString("en-US")}, waiting for a manager's approval. The draft is cleared.`;
        return { content: [{ type: "text", text }], structuredContent: view };
      } catch (error) {
        if (error instanceof InputProblem) return fail(`${error.message} The draft is kept; fix it with add_to_po_draft or clear_po_draft.`);
        return failure("submit_po_draft", error, ctx.requestId);
      }
    },
  );
}
