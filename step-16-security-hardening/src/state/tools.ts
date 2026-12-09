import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { RequestStateCodec } from "@modelcontextprotocol/server";
import { ConfirmFields, confirmDestructive, type ConfirmState } from "../security/confirm";
import { InputProblem, placeOrder } from "../sales/place-order";
import type { TenantContext } from "../tenant/context";
import type { TenantDb } from "../tenant/router";
import type { Draft, UserState } from "./user-state";
import { MAX_DRAFT_LINES } from "./user-state";

const DraftSchema = z.object({
  id: z.string(),
  customer_email: z.string().nullable(),
  order_date: z.string().nullable(),
  items: z.array(z.object({ product: z.string(), quantity: z.number() })),
  created_at: z.string(),
  updated_at: z.string(),
});

const DraftOutput = z.object({ draft: DraftSchema.nullable() });
const ClearOutput = z.object({
  draft: DraftSchema.nullable().optional(),
  confirmation_required: z.boolean().optional(),
  confirmation_token: z.string().optional(),
});

const IsoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD")
  .refine((value) => !Number.isNaN(Date.parse(value)), "Not a real date");

const AddToDraftInput = z.object({
  items: z
    .array(
      z.object({
        product: z.string().trim().min(1).max(200).describe("The product's exact catalog name."),
        quantity: z.number().int().min(1).max(10_000).describe("How many to add. Added to any quantity already in the draft."),
      }),
    )
    .max(MAX_DRAFT_LINES)
    .describe("Products to add. May be empty when only the customer or date changes."),
  customer_email: z.string().trim().email().max(254).optional().describe("The customer's email. Sets or changes the draft's customer."),
  order_date: IsoDate.optional().describe("The order date, YYYY-MM-DD. Leave out for the day it is submitted."),
});

const SubmitOutput = z.object({
  order_id: z.string(),
  order_no: z.string(),
  order_date: z.string(),
  customer: z.string(),
  items: z.array(z.object({ product: z.string(), quantity: z.number(), unit_price: z.number(), line_total: z.number() })),
  total: z.number(),
  already_placed: z.boolean().optional(),
});

function describe(draft: Draft): string {
  const lines = draft.items.map((line) => `${line.quantity} x ${line.product}`).join(", ") || "no products yet";
  return `Draft for ${draft.customer_email ?? "no customer yet"}${draft.order_date ? ` dated ${draft.order_date}` : ""}: ${lines}.`;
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
 * Draft orders, built over several messages and kept in the user's own
 * UserState object. The object is chosen by the caller (stub), never by input.
 */
export function registerDraftTools(
  server: McpServer,
  ctx: TenantContext,
  db: TenantDb,
  state: () => DurableObjectStub<UserState>,
  confirm: RequestStateCodec<ConfirmState>,
): void {
  server.registerTool(
    "add_to_draft",
    {
      title: "Add to the draft order",
      description:
        "Adds products to the user's draft order, and sets its customer or date. Use it when the user builds an order over several messages; " +
        "each call adds to what is already there (quantities add up). Nothing is ordered until submit_draft. " +
        "The draft is the user's own, kept for a day after the last change.",
      inputSchema: AddToDraftInput,
      outputSchema: DraftOutput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ items, customer_email, order_date }) => {
      if (items.length === 0 && !customer_email && !order_date) return fail("Nothing to add: give at least one product, a customer email or a date.");
      try {
        const result = await state().addToDraft({ items, customer_email, order_date });
        if ("problem" in result) return fail(result.problem);
        return { content: [{ type: "text", text: `${describe(result.draft)} Call submit_draft when the user confirms it.` }], structuredContent: { draft: result.draft } };
      } catch (error) {
        return failure("add_to_draft", error, ctx.requestId);
      }
    },
  );

  server.registerTool(
    "view_draft",
    {
      title: "Show the draft order",
      description: "Shows the user's draft order: customer, date and products. Products are checked against the catalog only at submit_draft.",
      inputSchema: z.object({}),
      outputSchema: DraftOutput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const draft = await state().viewDraft();
        return { content: [{ type: "text", text: draft ? describe(draft) : "There is no draft order. Start one with add_to_draft." }], structuredContent: { draft } };
      } catch (error) {
        return failure("view_draft", error, ctx.requestId);
      }
    },
  );

  server.registerTool(
    "clear_draft",
    {
      title: "Clear the draft order",
      description:
        "Throws away the user's draft order. Orders already submitted are not touched. If the draft has products, it asks the user to confirm by typing CLEAR " +
        "(a form where the client supports one, otherwise a confirmation_token to send back with confirm_text).",
      inputSchema: z.object(ConfirmFields),
      outputSchema: ClearOutput,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args, serverCtx) => {
      try {
        const current = await state().viewDraft();
        if (current && current.items.length > 0) {
          const lines = current.items.map((l) => `${l.quantity} x ${l.product}`).join(", ");
          const confirmation = await confirmDestructive(confirm, serverCtx, {
            tool: "clear_draft",
            args: { ...args, draft_id: current.id },
            expect: "CLEAR",
            what: `This throws away your draft order (${lines}).`,
            field: "CLEAR",
          });
          if (!confirmation.confirmed) return confirmation.result;
        }
        const draft = await state().clearDraft();
        return { content: [{ type: "text", text: draft ? "Cleared the draft order." : "There was no draft order to clear." }], structuredContent: { draft: null } };
      } catch (error) {
        return failure("clear_draft", error, ctx.requestId);
      }
    },
  );

  server.registerTool(
    "submit_draft",
    {
      title: "Submit the draft as an order",
      description:
        "Turns the user's draft into a real order in the sales database, then clears the draft. It checks the customer and every product first and, " +
        "if one is wrong, says which and keeps the draft so it can be fixed with add_to_draft or clear_draft. " +
        "Confirm the customer, products and quantities with the user before calling it. Safe to retry: a draft is never ordered twice.",
      inputSchema: z.object({}),
      outputSchema: SubmitOutput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const stub = state();
        const draft = await stub.viewDraft();
        if (!draft || draft.items.length === 0) return fail("There is no draft order with products to submit. Add products with add_to_draft first.");
        if (!draft.customer_email) return fail("The draft has no customer yet. Ask the user for the customer and add it with add_to_draft (customer_email).");
        // The draft's ID goes with the order, so a retry after a lost reply finds this order instead of making a second.
        const order = await placeOrder(
          db.write,
          ctx,
          { customer_email: draft.customer_email, items: draft.items, order_date: draft.order_date ?? undefined },
          draft.id,
        );
        // Cleared only now, after the order is saved. If this fails, the retry above returns the same order.
        await stub.finishDraft(draft.id);
        const text = order.already_placed
          ? `This draft was already submitted as order ${order.order_no}; no second order was made. The draft is now cleared.`
          : `Created order ${order.order_no} for ${order.customer}: ${order.items.length} product(s), total ${order.total}. The draft is cleared.`;
        return { content: [{ type: "text", text }], structuredContent: order };
      } catch (error) {
        if (error instanceof InputProblem) return fail(`${error.message} The draft is kept; fix it with add_to_draft or clear_draft.`);
        return failure("submit_draft", error, ctx.requestId);
      }
    },
  );
}
