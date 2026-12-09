// What the purchase-order Workflow is started with, and the events it waits for.
//
// The envelope (company, user, request) comes from the verified tenant
// context of the call that created the order, never from tool input. The
// Workflow rebuilds its database access from it and re-checks the people in
// it before each consequential step.
import { z } from "zod";
import { PlanCode } from "../billing/plans";

export const PoWorkflowParams = z.object({
  envelope: z.object({ orgId: z.string().min(1).max(64), userId: z.string().min(1).max(64), requestId: z.string().min(1).max(64) }),
  po_id: z.string().regex(/^\d{1,12}$/),
  /** The company's plan when the order was created; a downgrade since then stops the send. */
  plan: PlanCode.optional(),
});
export type PoWorkflowParams = z.infer<typeof PoWorkflowParams>;

/** Sent by approve_purchase_order after the decision is saved. */
export const DECISION_EVENT = "po-decision";
export const Decision = z.object({ approver_id: z.string().min(1).max(64), decision: z.enum(["approve", "reject"]), request_id: z.string().min(1).max(64) });
export type Decision = z.infer<typeof Decision>;

/** Sent by receive_purchase_order after the delivery is recorded. */
export const DELIVERY_EVENT = "po-delivered";
export const Delivery = z.object({ received_by: z.string().min(1).max(64), request_id: z.string().min(1).max(64) });
export type Delivery = z.infer<typeof Delivery>;

/** How long an order waits for a manager before it is cancelled. */
export const APPROVAL_TIMEOUT = "7 days";
/** Reminders before an undelivered order is marked overdue. The days between them are a company setting. */
export const MAX_REMINDERS = 3;
