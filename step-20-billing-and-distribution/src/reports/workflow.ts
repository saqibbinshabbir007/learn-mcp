// The generate_sales_report Workflow (steps 13 and 14). Durable execution:
// each step.do() result is saved when the step finishes, so if the run is
// interrupted (a deploy, a crash, a retry) it resumes after the last finished
// step instead of starting again. A failing step is retried on its own.
//
// Step 14 exposes each run as an MCP task. The run reports progress through
// its stage (the task's statusMessage), and a range longer than a year waits
// for the user to confirm the size (the task's input_required state).
//
// Every step is safe to run more than once:
// - "check the requester" and the page reads only read (plus a stage label);
// - "compute totals" is pure arithmetic on saved page results;
// - every write is an UPDATE guarded by the status it moves from, so a second
//   run of the same step changes nothing.
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import { currentRole } from "../auth/identity";
import { planEnded } from "../billing/runtime";
import type { TenantContext } from "../tenant/context";
import { resolvePlacement, tenantDb, type TenantDb } from "../tenant/router";
import {
  Approval,
  APPROVAL_EVENT,
  APPROVAL_TIMEOUT,
  CONFIRM_ABOVE_DAYS,
  Confirmation,
  CONFIRMATION_EVENT,
  CONFIRMATION_TIMEOUT,
  dayAfter,
  daysBetween,
  MAX_PAGES,
  mergePages,
  ReportParams,
  readOrdersPage,
  REPORT_SQL,
  type Partial,
  type PendingInput,
} from "./reports";

type WorkflowEnv = { DB: D1Database; HYPERDRIVE: Hyperdrive; CACHE: KVNamespace } & Record<string, unknown>;

/** Database steps: a few quick retries with backoff, then the run fails with the error. */
const DB_STEP: WorkflowStepConfig = { retries: { limit: 4, delay: "2 seconds", backoff: "exponential" }, timeout: "1 minute" };

export type ReportOutcome = { status: "published" | "refused" | "expired" | "cancelled"; reason?: string };

const NOT_A_MEMBER = "The person who started this report is no longer a member of the company.";

export class SalesReportWorkflow extends WorkflowEntrypoint<WorkflowEnv, ReportParams> {
  /** The run's tenant database, rebuilt from the envelope (never from anything a user typed). */
  private async tenant(params: ReportParams): Promise<{ ctx: TenantContext; db: TenantDb }> {
    const { orgId, userId, requestId } = params.envelope;
    const placement = await resolvePlacement(this.env, orgId);
    // The role is re-checked in the database before each consequential step; this only fills the type.
    const ctx: TenantContext = { orgId, userId, requestId, role: "member", clientId: "workflow:sales-report", tier: placement.tier };
    return { ctx, db: tenantDb(this.env, ctx, placement) };
  }

  private async end(db: TenantDb, orgId: string, runId: string, status: "refused" | "expired", reason: string): Promise<ReportOutcome> {
    await db.write((q) => q.query(REPORT_SQL.END_RUN_SQL, [orgId, runId, status, reason]));
    console.log(JSON.stringify({ event: "report_ended", orgId, runId, status }));
    return { status, reason };
  }

  private async cancel(db: TenantDb, orgId: string, runId: string, reason: string): Promise<ReportOutcome> {
    await db.write((q) => q.query(REPORT_SQL.CANCEL_SQL, [orgId, runId, reason]));
    console.log(JSON.stringify({ event: "report_cancelled", orgId, runId }));
    return { status: "cancelled", reason };
  }

  async run(event: WorkflowEvent<ReportParams>, step: WorkflowStep): Promise<ReportOutcome> {
    const params = ReportParams.parse(event.payload);
    const runId = event.instanceId;
    const { orgId, userId } = params.envelope;
    const range = { from: params.from, to: params.to };

    const start = await step.do("check the requester", DB_STEP, async () => {
      const { db } = await this.tenant(params);
      if (!(await currentRole(this.env.DB, userId, orgId))) {
        await this.end(db, orgId, runId, "refused", NOT_A_MEMBER);
        return { ok: false, orders: 0 };
      }
      // Step 20: the plan it was started on must still be the company's.
      const ended = await planEnded(this.env, orgId, params.plan);
      if (ended) {
        await this.cancel(db, orgId, runId, ended);
        return { ok: false, orders: 0, ended };
      }
      const orders = (await db.read((q) => q.query<{ orders: number }>(REPORT_SQL.COUNT_ORDERS_SQL, [orgId, range.from, dayAfter(range.to)]))).rows[0]!.orders;
      await db.write((q) => q.query(REPORT_SQL.SET_STAGE_SQL, [orgId, runId, `reading ${orders} orders`]));
      return { ok: true, orders };
    });
    if (!start.ok) return "ended" in start && start.ended ? { status: "cancelled", reason: start.ended } : { status: "refused", reason: NOT_A_MEMBER };

    // A range longer than a year: ask the user to confirm the size before reading it (the task's input_required).
    if (daysBetween(range.from, range.to) > CONFIRM_ABOVE_DAYS && !params.confirmed) {
      const pending: PendingInput = {
        key: `confirm-size-${runId}`,
        orders: start.orders,
        message: `This report covers ${range.from} to ${range.to}, more than a year: ${start.orders} orders. Build it?`,
      };
      await step.do("ask to confirm the size", DB_STEP, async () => {
        const { db } = await this.tenant(params);
        await db.write((q) => q.query(REPORT_SQL.ASK_SQL, [orgId, runId, JSON.stringify(pending)]));
      });

      // The instance sleeps here, using no CPU, until tasks/update sends the answer or the timeout passes.
      let answer: Confirmation | null = null;
      try {
        const received = await step.waitForEvent<Confirmation>("wait for size confirmation", { type: CONFIRMATION_EVENT, timeout: CONFIRMATION_TIMEOUT });
        answer = Confirmation.parse(received.payload);
      } catch {
        answer = null;
      }

      const go = await step.do("check the confirmation", DB_STEP, async () => {
        const { db } = await this.tenant(params);
        if (!answer) return this.cancel(db, orgId, runId, `Nobody confirmed the size within ${CONFIRMATION_TIMEOUT}, so the report was cancelled.`);
        // The answer must come from the person who started the run, for this question.
        if (answer.user_id !== userId || answer.key !== pending.key) return this.cancel(db, orgId, runId, "The answer did not come from the person who started this report.");
        // Authority at run time: they may have been removed while the run waited.
        if (!(await currentRole(this.env.DB, userId, orgId))) return this.cancel(db, orgId, runId, `${NOT_A_MEMBER} The report was cancelled while it waited for confirmation.`);
        if (!answer.confirmed) return this.cancel(db, orgId, runId, "The user chose not to build a report this large.");
        const ended = await planEnded(this.env, orgId, params.plan);
        if (ended) return this.cancel(db, orgId, runId, ended);
        await db.write((q) => q.query(REPORT_SQL.ANSWERED_SQL, [orgId, runId]));
        return null;
      });
      if (go) return go;
    }

    // One step per page of orders, so a retry re-reads one page, and each page's totals are saved as it finishes.
    const pages: Partial[] = [];
    let cursor = "0";
    let partial = true;
    let read = 0;
    for (let page = 1; page <= MAX_PAGES; page++) {
      const result = await step.do(`read orders page ${page}`, DB_STEP, async () => {
        const { db } = await this.tenant(params);
        const pageResult = await db.read((q) => readOrdersPage(q, orgId, range, cursor));
        // Progress for the task's statusMessage.
        const stage = `reading orders: ${read + pageResult.partial.orders} of ${start.orders}`;
        await db.write((q) => q.query(REPORT_SQL.SET_STAGE_SQL, [orgId, runId, stage]));
        return pageResult;
      });
      pages.push(result.partial);
      read += result.partial.orders;
      if (!result.next) {
        partial = false;
        break;
      }
      cursor = result.next;
    }

    const summary = await step.do("compute totals", async () => mergePages(range, pages, partial));

    const saved = await step.do("save report", DB_STEP, async () => {
      const { db } = await this.tenant(params);
      // Authority at run time: the requester may have been removed while the pages were read.
      if (!(await currentRole(this.env.DB, userId, orgId))) {
        await this.end(db, orgId, runId, "refused", NOT_A_MEMBER);
        return false;
      }
      const ended = await planEnded(this.env, orgId, params.plan);
      if (ended) {
        await this.cancel(db, orgId, runId, ended);
        return ended;
      }
      await db.write((q) => q.query(REPORT_SQL.SAVE_SUMMARY_SQL, [orgId, runId, JSON.stringify(summary)]));
      return true;
    });
    if (typeof saved === "string") return { status: "cancelled", reason: saved };
    if (!saved) return { status: "refused", reason: NOT_A_MEMBER };

    // The instance waits here, using no CPU, until approve_report sends the event or the timeout passes.
    let approval: Approval;
    try {
      const received = await step.waitForEvent<Approval>("wait for approval", { type: APPROVAL_EVENT, timeout: APPROVAL_TIMEOUT });
      approval = Approval.parse(received.payload);
    } catch {
      return step.do("mark expired", DB_STEP, async () => {
        const { db } = await this.tenant(params);
        return this.end(db, orgId, runId, "expired", `No admin approved the report within ${APPROVAL_TIMEOUT}.`);
      });
    }

    return step.do("publish", DB_STEP, async (): Promise<ReportOutcome> => {
      const { db } = await this.tenant(params);
      // Re-checked right before publishing: the approver must still be an admin, and the requester still a member.
      const approverRole = await currentRole(this.env.DB, approval.approver_id, orgId);
      if (approverRole !== "admin") {
        return this.end(db, orgId, runId, "refused", "The admin who approved this report is no longer an admin of the company, so it was not published.");
      }
      if (!(await currentRole(this.env.DB, userId, orgId))) {
        return this.end(db, orgId, runId, "refused", `${NOT_A_MEMBER} So it was not published.`);
      }
      // Step 20: a subscription cancelled while the report waited for approval stops it here.
      const ended = await planEnded(this.env, orgId, params.plan);
      if (ended) return this.cancel(db, orgId, runId, ended);
      await db.write((q) => q.query(REPORT_SQL.PUBLISH_SQL, [orgId, runId, approval.approver_id]));
      console.log(JSON.stringify({ event: "report_published", orgId, runId, requestId: approval.request_id }));
      return { status: "published" };
    });
  }
}
