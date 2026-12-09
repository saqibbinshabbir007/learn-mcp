import { env } from "cloudflare:workers";
import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import worker from "../src/index";
import { parseCsv, readImport } from "../src/imports/csv";
import type { ImportMessage } from "../src/imports/imports";
import { call } from "./mcp-client";
import { seedDemoData, withAdmin } from "./sales-db";
import { newPerson, setRole, type Person } from "./tenancy/people";

// Step 12: bulk order imports through a queue. The tool records the import and
// queues its rows; the consumer turns rows into orders. Delivery is at least
// once, so these tests deliver batches by hand, twice, out of turn and from the
// wrong company, as well as end to end through the real local queue.

const QUEUE = "learn-mcp-step-16-order-imports";
const DLQ = "learn-mcp-step-16-order-imports-dlq";
const DATE = "2026-11-15";

type Admin = Person & { userId: string; customer: string };

async function seededAdmin(name: string): Promise<Admin> {
  const person = await newPerson(name);
  await seedDemoData(person.orgId);
  const user = await env.DB.prepare(`SELECT "id" FROM "user" WHERE "email" = ?1`).bind(person.email).first<{ id: string }>();
  const customer = await withAdmin(async (c) => (await c.query("SELECT email FROM customers WHERE org_id = $1 AND name = 'Karachi Foods'", [person.orgId])).rows[0].email);
  return { ...person, userId: user!.id, customer };
}

/** Records an import directly, as the tool would, without queueing anything. */
async function recordImport(orgId: string, userId: string, totalRows: number): Promise<string> {
  return withAdmin(async (c) => {
    await c.query("BEGIN");
    await c.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const id = (await c.query("INSERT INTO imports (org_id, started_by, total_rows) VALUES ($1, $2, $3) RETURNING import_id::text AS id", [orgId, userId, totalRows])).rows[0].id as string;
    await c.query("COMMIT");
    return id;
  });
}

/** Delivers one batch to the Worker's queue handler, and returns what it acknowledged and retried. */
async function deliver(queue: string, bodies: unknown[], attempts = 1) {
  const batch = createMessageBatch(
    queue,
    bodies.map((body, i) => ({ id: `msg-${crypto.randomUUID()}-${i}`, timestamp: new Date(), attempts, body })),
  );
  const ctx = createExecutionContext();
  await worker.queue(batch);
  return getQueueResult(batch, ctx);
}

const message = (a: Admin, importId: string, rows: [number, string[]][], orgId = a.orgId, userId = a.userId): ImportMessage => ({
  envelope: { orgId, userId, requestId: crypto.randomUUID() },
  import_id: importId,
  rows: rows.map(([row_no, fields]) => ({ row_no, fields })),
});

const importState = (orgId: string, importId: string) =>
  withAdmin(async (c) => ({
    record: (await c.query("SELECT status, refused_reason FROM imports WHERE org_id = $1 AND import_id = $2::uuid", [orgId, importId])).rows[0] as { status: string; refused_reason: string | null },
    rows: (await c.query("SELECT row_no, status, error FROM import_rows WHERE org_id = $1 AND import_id = $2::uuid ORDER BY row_no", [orgId, importId])).rows as { row_no: number; status: string; error: string | null }[],
    orders: (await c.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND client_ref LIKE $2", [orgId, `imp:${importId}:%`])).rows[0].n as number,
  }));

let zara: Admin;
let other: Admin; // an admin of another company, never changed by a test
beforeAll(async () => {
  zara = await seededAdmin("Zara Zaidi");
  other = await seededAdmin("Faisal Farooq");
});

describe("the CSV reader", () => {
  it("reads quoted fields with commas and quotes, and CRLF line endings", () => {
    expect(parseCsv('a,"b, c","say ""hi"""\r\n1,2,3\n')).toEqual([["a", "b, c", 'say "hi"'], ["1", "2", "3"]]);
  });

  it("checks the header, the row count and the size before anything is queued", () => {
    expect(readImport("date,email,product,qty\n1,2,3,4")).toMatchObject({ problem: expect.stringContaining("header order_date,customer_email,product,quantity") });
    expect(readImport("order_date,customer_email,product,quantity\n")).toMatchObject({ problem: expect.stringContaining("no rows") });
    const many = ["order_date,customer_email,product,quantity", ...Array.from({ length: 1001 }, () => `${DATE},a@b.co,Tea,1`)].join("\n");
    expect(readImport(many)).toMatchObject({ problem: expect.stringContaining("limit is 1000") });
    expect(readImport("x".repeat(100_001))).toMatchObject({ problem: expect.stringContaining("limit is 100000") });
  });
});

describe("bulk_import_orders, end to end through the local queue", () => {
  it("returns an import ID at once, then the consumer adds good rows and explains bad ones", { timeout: 60_000 }, async () => {
    const csv = [
      "order_date,customer_email,product,quantity",
      `${DATE},${zara.customer},Basmati Rice 5kg,4`,
      `${DATE},${zara.customer},"Cooking Oil 5L",2`,
      `15/11/2026,${zara.customer},Cooking Oil 5L,1`,
      `${DATE},${zara.customer},Moon Cheese,1`,
      `${DATE},nobody@example.com,Cooking Oil 5L,1`,
      `${DATE},${zara.customer},Cooking Oil 5L,0`,
    ].join("\n");
    const started = await call(zara.token, "bulk_import_orders", { csv });
    expect(started.result?.isError).toBeFalsy();
    const importId = started.result?.structuredContent?.import_id as string;
    expect(started.result?.structuredContent).toMatchObject({ total_rows: 6, messages: 1 });

    let status: Record<string, any> | undefined; // any: the status shape is checked below
    for (let i = 0; i < 60; i++) {
      status = (await call(zara.token, "get_import_status", { import_id: importId })).result?.structuredContent;
      if (status?.finished) break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    expect(status).toMatchObject({ status: "finished", finished: true, total_rows: 6, rows_done: 2, rows_failed: 4, rows_pending: 0 });
    const errors = (status!.failed_rows as { row: number; error: string }[]).map((r) => `${r.row} ${r.error}`);
    expect(errors).toEqual([
      expect.stringMatching(/^3 Bad order_date/),
      expect.stringMatching(/^4 Unknown product: Moon Cheese/),
      expect.stringMatching(/^5 Unknown customer: nobody@example.com/),
      expect.stringMatching(/^6 Bad quantity/),
    ]);
    expect((await importState(zara.orgId, importId)).orders).toBe(2);

    // Leaving out the ID shows the latest import.
    const latest = await call(zara.token, "get_import_status");
    expect(latest.result?.structuredContent?.import_id).toBe(importId);
  });

  it("refuses a member, and a bad header, without recording anything", async () => {
    const member = await seededAdmin("Kamran Khan");
    await setRole(member.email, member.orgId, "member");
    const refused = await call(member.token, "bulk_import_orders", { csv: `order_date,customer_email,product,quantity\n${DATE},a@b.co,Tea,1` });
    expect(refused.result?.content?.[0]?.text).toContain("Only company admins");
    const header = await call(zara.token, "bulk_import_orders", { csv: "when,who,what,how many\n1,2,3,4" });
    expect(header.result?.isError).toBe(true);
    expect(header.result?.content?.[0]?.text).toContain("The first line must be the header");
  });
});

describe("the consumer", () => {
  it("is idempotent: the same batch delivered twice creates each order once", async () => {
    const importId = await recordImport(zara.orgId, zara.userId, 2);
    const body = message(zara, importId, [
      [1, [DATE, zara.customer, "Basmati Rice 5kg", "1"]],
      [2, [DATE, zara.customer, "Cooking Oil 5L", "3"]],
    ]);
    const first = await deliver(QUEUE, [body]);
    expect(first.explicitAcks).toHaveLength(1);
    const second = await deliver(QUEUE, [body], 2);
    expect(second.explicitAcks).toHaveLength(1);
    const state = await importState(zara.orgId, importId);
    expect(state.orders).toBe(2);
    expect(state.rows.map((r) => r.status)).toEqual(["done", "done"]);
    expect(state.record.status).toBe("finished");
  });

  it("finds the order a crashed attempt already saved, instead of making a second", async () => {
    const importId = await recordImport(zara.orgId, zara.userId, 1);
    const body = message(zara, importId, [[1, [DATE, zara.customer, "Cooking Oil 5L", "5"]]]);
    await deliver(QUEUE, [body]);
    // The attempt saved the order but "crashed" before recording the row: forget the row and deliver again.
    await withAdmin((c) => c.query("DELETE FROM import_rows WHERE org_id = $1 AND import_id = $2::uuid", [zara.orgId, importId]));
    await withAdmin((c) => c.query("UPDATE imports SET status = 'running' WHERE org_id = $1 AND import_id = $2::uuid", [zara.orgId, importId]));
    await deliver(QUEUE, [body], 2);
    const state = await importState(zara.orgId, importId);
    expect(state.orders).toBe(1);
    expect(state.rows).toEqual([expect.objectContaining({ row_no: 1, status: "done" })]);
  });

  it("stops the import with a reason when the person who started it was demoted mid-run", async () => {
    const admin = await seededAdmin("Danish Dar");
    const importId = await recordImport(admin.orgId, admin.userId, 2);
    await setRole(admin.email, admin.orgId, "member");
    await deliver(QUEUE, [message(admin, importId, [[1, [DATE, admin.customer, "Cooking Oil 5L", "1"]], [2, [DATE, admin.customer, "Cooking Oil 5L", "1"]]])]);
    const state = await importState(admin.orgId, importId);
    expect(state.record).toEqual({ status: "refused", refused_reason: expect.stringContaining("no longer an admin") });
    expect(state.orders).toBe(0);
  });

  it("stops the import when the person who started it was removed from the company", async () => {
    const admin = await seededAdmin("Rabia Rana");
    const importId = await recordImport(admin.orgId, admin.userId, 1);
    await env.DB.prepare(`DELETE FROM "member" WHERE "userId" = ?1 AND "organizationId" = ?2`).bind(admin.userId, admin.orgId).run();
    await deliver(QUEUE, [message(admin, importId, [[1, [DATE, admin.customer, "Cooking Oil 5L", "1"]]])]);
    const state = await importState(admin.orgId, importId);
    expect(state.record).toEqual({ status: "refused", refused_reason: expect.stringContaining("no longer a member") });
    expect(state.orders).toBe(0);
  });

  it("drops a message whose envelope names another company or user, and writes nothing", async () => {
    const importId = await recordImport(zara.orgId, zara.userId, 1);
    const rows: [number, string[]][] = [[1, [DATE, other.customer, "Cooking Oil 5L", "1"]]];
    // Zara's import ID under Faisal's company: row-level security hides the import, so nothing happens.
    const wrongCompany = await deliver(QUEUE, [message(other, importId, rows, other.orgId, other.userId)]);
    expect(wrongCompany.explicitAcks).toHaveLength(1);
    // Zara's company, but a user who did not start the import.
    await deliver(QUEUE, [message(zara, importId, rows, zara.orgId, other.userId)]);
    expect((await importState(zara.orgId, importId)).rows).toEqual([]);
    expect((await importState(other.orgId, importId)).orders).toBe(0);
  });

  it("acknowledges a malformed message instead of retrying it forever", async () => {
    const result = await deliver(QUEUE, [{ hello: "world" }]);
    expect(result.explicitAcks).toHaveLength(1);
    expect(result.retryMessages).toHaveLength(0);
  });

  it("marks a dead letter's rows failed, so the import still finishes", async () => {
    const importId = await recordImport(zara.orgId, zara.userId, 2);
    await deliver(DLQ, [message(zara, importId, [[1, [DATE, zara.customer, "Cooking Oil 5L", "1"]], [2, [DATE, zara.customer, "Cooking Oil 5L", "1"]]])]);
    const state = await importState(zara.orgId, importId);
    expect(state.record.status).toBe("finished");
    expect(state.rows.every((r) => r.status === "failed" && r.error?.startsWith("Not processed"))).toBe(true);
    expect(state.orders).toBe(0);
  });
});

describe("get_import_status", () => {
  it("shows only the caller's own imports", async () => {
    const importId = await recordImport(zara.orgId, zara.userId, 1);
    const reply = await call(other.token, "get_import_status", { import_id: importId });
    expect(reply.result?.isError).toBe(true);
    expect(reply.result?.content?.[0]?.text).toContain("No import with that ID");
    // Faisal started no import of their own (the one above was only delivered under his company, and dropped).
    const none = await call(other.token, "get_import_status");
    expect(none.result?.content?.[0]?.text).toContain("not started an import");
  });
});
