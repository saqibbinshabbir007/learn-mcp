// The purchase-order Workflow: one durable run per order.
//
//   created -> wait for a manager's decision (up to 7 days)
//           -> re-check the people, then send the order to the supplier
//           -> wait for the delivery, with a reminder every few days
//           -> overdue after the last reminder
//
// The tools write the decision and the delivery to Neon themselves, so the
// user sees the result at once; the events only wake this run. Each step
// re-reads the order and moves it with an UPDATE guarded by the status it
// moves from, so a repeated step, a lost event or a race with a tool changes
// nothing twice. A run that is waiting uses no CPU.
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import { currentRole } from "../auth/identity";
import { planEnded } from "../billing/runtime";
import type { TenantContext } from "../tenant/context";
import { resolvePlacement, tenantDb, type TenantDb } from "../tenant/router";
import { APPROVAL_TIMEOUT, DECISION_EVENT, DELIVERY_EVENT, MAX_REMINDERS, PoWorkflowParams } from "./approval";
import { getPurchaseOrder, poNumber, type PoStatus } from "./orders";

type WorkflowEnv = { DB: D1Database; HYPERDRIVE: Hyperdrive; CACHE: KVNamespace } & Record<string, unknown>;

const DB_STEP: WorkflowStepConfig = { retries: { limit: 4, delay: "2 seconds", backoff: "exponential" }, timeout: "1 minute" };

export type PoOutcome = { status: PoStatus | "missing"; reason?: string };

const SET_STAGE_SQL = "UPDATE purchase_orders SET stage = $4 WHERE org_id = $1 AND po_id = $2 AND status = $3";
const MOVE_SQL = "UPDATE purchase_orders SET status = $4, stage = $5 WHERE org_id = $1 AND po_id = $2 AND status = $3";

export class PurchaseOrderWorkflow extends WorkflowEntrypoint<WorkflowEnv, PoWorkflowParams> {
  /** The run's tenant database, rebuilt from the envelope (never from anything a user typed). */
  private async tenant(params: PoWorkflowParams): Promise<{ ctx: TenantContext; db: TenantDb }> {
    const { orgId, userId, requestId } = params.envelope;
    const placement = await resolvePlacement(this.env, orgId);
    // Roles are re-checked in D1 before each consequential step; this only fills the type.
    const ctx: TenantContext = { orgId, userId, requestId, role: "member", clientId: "workflow:purchase-order", tier: placement.tier };
    return { ctx, db: tenantDb(this.env, ctx, placement) };
  }

  private async status(db: TenantDb, orgId: string, poId: string) {
    return db.read((q) => getPurchaseOrder(q, orgId, poId));
  }

  async run(event: WorkflowEvent<PoWorkflowParams>, step: WorkflowStep): Promise<PoOutcome> {
    const params = PoWorkflowParams.parse(event.payload);
    const { orgId } = params.envelope;
    const poId = params.po_id;

    // 1. Where is the order? The decision may already be saved if the event raced this run's start.
    let status = await step.do("read the order", DB_STEP, async () => {
      const { db } = await this.tenant(params);
      return (await this.status(db, orgId, poId))?.status ?? "missing";
    });

    // 2. Wait for a manager, unless that already happened.
    if (status === "pending_approval") {
      try {
        await step.waitForEvent("wait for a decision", { type: DECISION_EVENT, timeout: APPROVAL_TIMEOUT });
      } catch {
        // Nobody decided in time: the order is cancelled, so it stops counting as stock on order.
        return step.do("cancel unapproved", DB_STEP, async (): Promise<PoOutcome> => {
          const { db } = await this.tenant(params);
          const reason = `No manager approved it within ${APPROVAL_TIMEOUT}, so it was cancelled.`;
          await db.write((q) => q.query(MOVE_SQL, [orgId, poId, "pending_approval", "cancelled", reason]));
          console.log(JSON.stringify({ event: "po_expired", orgId, poId }));
          return { status: "cancelled", reason };
        });
      }
      status = await step.do("read the decision", DB_STEP, async () => {
        const { db } = await this.tenant(params);
        return (await this.status(db, orgId, poId))?.status ?? "missing";
      });
    }
    if (status !== "approved") return { status };

    // 3. Send. Authority at run time: the approver must still be a manager, and the
    // person who asked for the order still a member, right before it goes out.
    const sent = await step.do("send to the supplier", DB_STEP, async (): Promise<PoOutcome & { reminderDays?: number }> => {
      const { db } = await this.tenant(params);
      const po = await this.status(db, orgId, poId);
      if (!po || po.status !== "approved") return { status: po?.status ?? "missing" };
      const stop = async (reason: string): Promise<PoOutcome> => {
        await db.write((q) => q.query(MOVE_SQL, [orgId, poId, "approved", "cancelled", reason]));
        console.log(JSON.stringify({ event: "po_stopped", orgId, poId }));
        return { status: "cancelled", reason };
      };
      if (!po.approved_by || (await currentRole(this.env.DB, po.approved_by, orgId)) !== "admin") {
        return stop("The manager who approved it is no longer a manager of the company, so it was not sent.");
      }
      if (!(await currentRole(this.env.DB, params.envelope.userId, orgId))) {
        return stop("The person who created it is no longer a member of the company, so it was not sent.");
      }
      const ended = await planEnded(this.env, orgId, params.plan);
      if (ended) return stop(ended);
      const days = (await db.read((q) => q.query<{ reminder_days: number }>("SELECT reminder_days FROM company_settings WHERE org_id = $1", [orgId]))).rows[0]?.reminder_days ?? 2;
      await db.write((q) =>
        q.query("UPDATE purchase_orders SET status = 'sent', stage = $3, sent_at = now() WHERE org_id = $1 AND po_id = $2 AND status = 'approved'", [
          orgId,
          poId,
          `sent to ${po.supplier}${po.supplier_email ? ` (${po.supplier_email})` : ""}, waiting for delivery`,
        ]),
      );
      console.log(JSON.stringify({ event: "po_sent", orgId, poId, supplierEmailOnFile: Boolean(po.supplier_email) }));
      return { status: "sent", reminderDays: days };
    });
    if (sent.status !== "sent") return sent;
    const wait = `${sent.reminderDays ?? 2} days` as const;

    // 4. Wait for the delivery. Each timeout is a reminder; the last one marks the order overdue.
    for (let reminder = 1; reminder <= MAX_REMINDERS; reminder++) {
      try {
        await step.waitForEvent(`wait for delivery ${reminder}`, { type: DELIVERY_EVENT, timeout: wait });
        return { status: "received" };
      } catch {
        const outcome = await step.do(`reminder ${reminder}`, DB_STEP, async (): Promise<PoOutcome | null> => {
          const { db } = await this.tenant(params);
          const po = await this.status(db, orgId, poId);
          // Received or cancelled while we waited (a lost event): nothing more to do.
          if (!po || (po.status !== "sent" && po.status !== "overdue")) return { status: po?.status ?? "missing" };
          if (reminder < MAX_REMINDERS) {
            const stage = `reminder ${reminder} of ${MAX_REMINDERS}: delivery not confirmed ${wait} after the last check; chase ${po.supplier}`;
            await db.write((q) => q.query(`${SET_STAGE_SQL.replace("SET stage = $4", "SET stage = $4, reminders_sent = $5")}`, [orgId, poId, po.status, stage, reminder]));
          } else {
            const stage = `overdue: no delivery after ${MAX_REMINDERS} reminders; chase ${po.supplier} or cancel it`;
            await db.write((q) => q.query("UPDATE purchase_orders SET status = 'overdue', stage = $3, reminders_sent = $4 WHERE org_id = $1 AND po_id = $2 AND status = 'sent'", [orgId, poId, stage, reminder]));
          }
          console.log(JSON.stringify({ event: "po_reminder", orgId, poId, po: poNumber(poId), reminder }));
          return null;
        });
        if (outcome) return outcome;
      }
    }
    return { status: "overdue" };
  }
}
