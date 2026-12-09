// The queue consumers for order imports. Delivery is at least once, so every
// write here is idempotent: each row becomes an order whose client_ref is
// "imp:<importId>:<rowNo>", and each row's outcome is recorded once under
// (import, row number). A message handled twice changes nothing.
import { currentRole } from "../auth/identity";
import { planEnded } from "../billing/runtime";
import { InputProblem, placeOrder } from "../sales/place-order";
import type { TenantContext } from "../tenant/context";
import { resolvePlacement, tenantDb, type TenantDb } from "../tenant/router";
import { checkRow, finishIfComplete, getImport, IMPORT_SQL, ImportMessage, recordRow } from "./imports";

type ConsumerEnv = { DB: D1Database; HYPERDRIVE: Hyperdrive; CACHE: KVNamespace } & Record<string, unknown>;

/** A message that can never succeed (bad shape, unknown import): retrying would not help, so it is acknowledged and logged. */
class Unprocessable extends Error {}

const log = (event: string, fields: Record<string, unknown>) => console.log(JSON.stringify({ event, ...fields }));

/** Who may import orders: admins only, checked when the import starts and again before every row. */
const MAY_IMPORT = "admin";

/** The tenant context for background work, rebuilt from the envelope and the database, never from the CSV. */
async function contextFor(env: ConsumerEnv, envelope: ImportMessage["envelope"]): Promise<{ ctx: TenantContext; db: TenantDb }> {
  const placement = await resolvePlacement(env, envelope.orgId);
  const ctx: TenantContext = {
    orgId: envelope.orgId,
    userId: envelope.userId,
    // Re-checked before each write below; this value only fills the type.
    role: "member",
    clientId: "queue:order-imports",
    tier: placement.tier,
    requestId: envelope.requestId,
  };
  return { ctx, db: tenantDb(env, ctx, placement) };
}

/** Short labels before the colon, so get_import_status can group failures. */
function rowError(error: InputProblem): string {
  const text = error.message;
  const email = /No customer has the email (\S+?)\.\s/.exec(text)?.[1];
  if (email) return `Unknown customer: ${email}`;
  const product = /^Not in the catalog: ([^.]+)\./.exec(text)?.[1];
  if (product) return `Unknown product: ${product}`;
  if (text.includes("in the future")) return `Future date: ${text}`;
  return `Rejected: ${text}`;
}

export async function processImportMessage(env: ConsumerEnv, body: unknown): Promise<void> {
  const parsed = ImportMessage.safeParse(body);
  if (!parsed.success) throw new Unprocessable("message does not match ImportMessage");
  const { envelope, import_id: importId, rows } = parsed.data;
  const { ctx, db } = await contextFor(env, envelope);

  // The import must belong to the envelope's company (row-level security hides
  // any other company's) and to the user in the envelope.
  const record = await db.read((q) => getImport(q, envelope.orgId, importId));
  if (!record || record.started_by !== envelope.userId) throw new Unprocessable("import not found for this company and user");
  if (record.status !== "running") return;

  const already = new Set((await db.read((q) => q.query<{ row_no: number }>(IMPORT_SQL.ROWS_DONE_SQL, [ctx.orgId, importId, rows.map((r) => r.row_no)]))).rows.map((r) => r.row_no));

  for (const row of rows) {
    if (already.has(row.row_no)) continue;
    // Authority at run time: the user may have been removed or demoted since the import started.
    const role = await currentRole(env.DB, envelope.userId, envelope.orgId);
    if (role !== MAY_IMPORT) {
      const reason = role
        ? "Stopped: the person who started this import is no longer an admin of the company."
        : "Stopped: the person who started this import is no longer a member of the company.";
      await db.write((q) => q.query(IMPORT_SQL.REFUSE_SQL, [ctx.orgId, importId, reason]));
      log("import_refused", { orgId: ctx.orgId, importId, requestId: ctx.requestId, stillMember: Boolean(role) });
      return;
    }
    // Step 20: the plan the import was started on must still be the company's.
    const ended = await planEnded(env, envelope.orgId, parsed.data.plan);
    if (ended) {
      await db.write((q) => q.query(IMPORT_SQL.REFUSE_SQL, [ctx.orgId, importId, ended]));
      log("import_stopped_plan", { orgId: ctx.orgId, importId, requestId: ctx.requestId });
      return;
    }

    const checked = checkRow(row);
    if (!checked.ok) {
      await db.write((q) => recordRow(q, ctx.orgId, importId, { row_no: row.row_no, status: "failed", error: checked.error }));
      continue;
    }
    try {
      const { order_date, customer_email, product, quantity } = checked.fields;
      // The client_ref makes the order itself idempotent: a retry finds it instead of making another.
      const order = await placeOrder(db.write, { ...ctx, role }, { customer_email, order_date, items: [{ product, quantity }] }, `imp:${importId}:${row.row_no}`);
      await db.write((q) => recordRow(q, ctx.orgId, importId, { row_no: row.row_no, status: "done", order_no: order.order_no }));
    } catch (error) {
      if (!(error instanceof InputProblem)) throw error; // the database or network: retry the message
      await db.write((q) => recordRow(q, ctx.orgId, importId, { row_no: row.row_no, status: "failed", error: rowError(error) }));
    }
  }
  await db.write((q) => finishIfComplete(q, ctx.orgId, importId));
}

/**
 * The dead-letter consumer: messages that ran out of retries. Their rows are
 * marked failed, so the import still finishes instead of waiting forever.
 */
export async function processDeadLetter(env: ConsumerEnv, body: unknown): Promise<void> {
  const parsed = ImportMessage.safeParse(body);
  if (!parsed.success) throw new Unprocessable("dead letter does not match ImportMessage");
  const { envelope, import_id: importId, rows } = parsed.data;
  const { ctx, db } = await contextFor(env, envelope);
  const record = await db.read((q) => getImport(q, envelope.orgId, importId));
  if (!record) throw new Unprocessable("import not found for this company");
  await db.write(async (q) => {
    for (const row of rows) {
      await recordRow(q, ctx.orgId, importId, { row_no: row.row_no, status: "failed", error: "Not processed: the row's batch failed after several tries. Import it again later." });
    }
    await finishIfComplete(q, ctx.orgId, importId);
  });
}

/**
 * Handles one batch from either queue. Each message is acknowledged or retried
 * on its own, so one bad message does not hold back the others.
 */
export async function handleImportQueue(batch: MessageBatch<unknown>, env: ConsumerEnv): Promise<void> {
  const deadLetters = batch.queue.endsWith("-dlq");
  for (const message of batch.messages) {
    try {
      if (deadLetters) await processDeadLetter(env, message.body);
      else await processImportMessage(env, message.body);
      message.ack();
    } catch (error) {
      if (error instanceof Unprocessable) {
        log("import_message_dropped", { queue: batch.queue, id: message.id, reason: error.message });
        message.ack();
      } else {
        log("import_message_retry", { queue: batch.queue, id: message.id, attempts: message.attempts, kind: (error as Error)?.name ?? "unknown" });
        // Back off a little more each time; after max_retries it goes to the dead-letter queue.
        message.retry({ delaySeconds: Math.min(60, 5 * message.attempts) });
      }
    }
  }
}
