import { env } from "cloudflare:workers";
import { introspectWorkflow } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { DECISION_EVENT } from "../src/purchasing/approval";
import { connect } from "./auth-flow";
import { call, type ToolReply } from "./mcp-client";
import { onHand, seedDemoData, withAdmin } from "./inventory-db";
import { newPerson, setRole, type Person } from "./tenancy/people";

// Purchase orders end to end: staff create and receive, managers decide, and
// the approval Workflow sends the order and waits for the delivery with
// reminders. The Workflow runs for real in the local runtime; the
// introspector forces its timeouts where a test needs days to pass.

const workflow = () => (env as unknown as Env).PO_APPROVAL;
const text = (reply: ToolReply) => reply.result?.content?.[0]?.text ?? "";

let maryam: Person; // manager (owner) of the company
let bilal: Person; // staff in Maryam's company
let staffToken: string;
let zaraToken: string; // more staff, so the later tests stay under the 20 writes a minute each user may make
let maryamId: string;
let bilalId: string;

const userIdOf = async (email: string) => (await env.DB.prepare(`SELECT "id" FROM "user" WHERE "email" = ?1`).bind(email).first<{ id: string }>())!.id;

beforeAll(async () => {
  maryam = await newPerson("Maryam Malik");
  bilal = await newPerson("Bilal Butt");
  await seedDemoData(maryam.orgId);
  maryamId = await userIdOf(maryam.email);
  bilalId = await userIdOf(bilal.email);
  await env.DB.prepare(`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?1, ?2, ?3, 'member', ?4)`)
    .bind(crypto.randomUUID(), maryam.orgId, bilalId, new Date().toISOString())
    .run();
  staffToken = (await connect(bilal.browser, bilal.clientId, maryam.orgId)).accessToken;
  const zara = await newPerson("Zara Zaidi");
  await env.DB.prepare(`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?1, ?2, ?3, 'member', ?4)`)
    .bind(crypto.randomUUID(), maryam.orgId, await userIdOf(zara.email), new Date().toISOString())
    .run();
  zaraToken = (await connect(zara.browser, zara.clientId, maryam.orgId)).accessToken;
});

let introspector: Awaited<ReturnType<typeof introspectWorkflow>> | undefined;
afterEach(async () => {
  await introspector?.dispose();
  introspector = undefined;
});

/** Waits until get_purchase_order shows one of the given statuses. */
async function waitForStatus(po: string, ...want: string[]): Promise<Record<string, unknown>> {
  let last: Record<string, unknown> | undefined;
  for (let i = 0; i < 80; i++) {
    last = (await call(maryam.token, "get_purchase_order", { po })).result?.structuredContent;
    if (want.includes(last?.status as string)) return last!;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`${po} never reached ${want.join(" or ")}; last ${JSON.stringify(last)}`);
}

async function createOrder(token: string, supplier: string, items: { sku: string; quantity: number }[], extra: Record<string, unknown> = {}): Promise<string> {
  const reply = await call(token, "create_purchase_order", { supplier, items, ...extra });
  expect(reply.result?.isError, text(reply)).toBeFalsy();
  return reply.result?.structuredContent?.po_no as string;
}

describe("creating an order", () => {
  it("lets staff create an order, priced at what the supplier charges, waiting for a manager", async () => {
    const reply = await call(staffToken, "create_purchase_order", {
      supplier: "mehran",
      items: [{ sku: "BOX-S", quantity: 50 }, { sku: "tape-48", quantity: 30 }, { sku: "BOX-S", quantity: 10 }],
      note: "Deliver before Friday",
    });
    expect(reply.result?.isError, text(reply)).toBeFalsy();
    expect(reply.result?.structuredContent).toMatchObject({
      supplier: "Mehran Packaging",
      status: "pending_approval",
      created_by: "Bilal Butt",
      total: 60 * 950 + 30 * 1800,
      can_decide: false,
      lines: [
        { sku: "BOX-S", quantity: 60, unit_cost: 950 },
        { sku: "TAPE-48", quantity: 30, unit_cost: 1800 },
      ],
    });
    // On order now counts in the stock table.
    const box = (await call(staffToken, "get_product", { sku: "BOX-S" })).result?.structuredContent;
    expect(box?.on_order).toBe(60);
  });

  it("refuses an unknown SKU and a product the supplier does not sell, naming them, and creates nothing", async () => {
    const count = () => withAdmin(async (c) => (await c.query("SELECT count(*)::int AS n FROM purchase_orders WHERE org_id = $1", [maryam.orgId])).rows[0].n);
    const before = await count();
    const unknown = await call(staffToken, "create_purchase_order", { supplier: "Mehran", items: [{ sku: "NOPE-1", quantity: 1 }] });
    expect(text(unknown)).toContain("No product with SKU NOPE-1");
    const notSold = await call(staffToken, "create_purchase_order", { supplier: "Mehran", items: [{ sku: "BOX-L", quantity: 1 }, { sku: "SOAP-HW", quantity: 2 }] });
    expect(text(notSold)).toContain("Mehran Packaging has no price for SOAP-HW");
    expect(await count()).toBe(before);
  });

  it("returns the same order for a retried request with the same client_ref", async () => {
    const args = { supplier: "Indus", items: [{ sku: "SCREW-35", quantity: 40 }], client_ref: `retry-${crypto.randomUUID()}` };
    const first = await call(staffToken, "create_purchase_order", args);
    const again = await call(staffToken, "create_purchase_order", args);
    expect(again.result?.structuredContent).toMatchObject({ po_no: first.result?.structuredContent?.po_no, already_done: true });
    expect(text(again)).toContain("no second order");
  });
});

describe("approval, sending and delivery", () => {
  it("refuses a decision from staff, then a manager's approval sends the order", async () => {
    const po = await createOrder(staffToken, "Ravi", [{ sku: "SOAP-HW", quantity: 24 }]);
    const refused = await call(staffToken, "approve_purchase_order", { po, decision: "approve" });
    expect(text(refused)).toContain("Only managers");
    expect((await waitForStatus(po, "pending_approval")).status).toBe("pending_approval");

    const approved = await call(maryam.token, "approve_purchase_order", { po, decision: "approve" });
    expect(approved.result?.structuredContent).toMatchObject({ status: "approved", approved_by: "Maryam Malik" });
    const sent = await waitForStatus(po, "sent");
    expect(sent.stage).toBe("sent to Ravi Cleaning Products (trade@ravicleaning.pk), waiting for delivery");
    expect(sent.can_receive).toBe(true);
    // Deciding twice is refused: the order is no longer waiting.
    expect(text(await call(maryam.token, "approve_purchase_order", { po, decision: "reject" }))).toContain("not waiting for approval");
  });

  it("receives a delivery into stock once, even when the call is retried", async () => {
    const po = await createOrder(staffToken, "Khyber", [{ sku: "PEN-BLUE", quantity: 20 }]);
    await call(maryam.token, "approve_purchase_order", { po, decision: "approve" });
    await waitForStatus(po, "sent");
    const before = await onHand(maryam.orgId, "PEN-BLUE");
    const received = await call(staffToken, "receive_purchase_order", { po });
    expect(received.result?.structuredContent).toMatchObject({ status: "received", lines: [{ sku: "PEN-BLUE", received_qty: 20 }] });
    const again = await call(staffToken, "receive_purchase_order", { po });
    expect(again.result?.structuredContent?.already_done).toBe(true);
    expect(await onHand(maryam.orgId, "PEN-BLUE")).toBe(before! + 20);
  });

  it("records a short delivery as it arrived", async () => {
    const po = await createOrder(staffToken, "Indus", [{ sku: "GLOVE-L", quantity: 25 }, { sku: "CUTTER-18", quantity: 20 }]);
    await call(maryam.token, "approve_purchase_order", { po, decision: "approve" });
    await waitForStatus(po, "sent");
    const [glove, cutter] = [await onHand(maryam.orgId, "GLOVE-L"), await onHand(maryam.orgId, "CUTTER-18")];
    const reply = await call(staffToken, "receive_purchase_order", { po, received: [{ sku: "cutter-18", quantity: 12 }] });
    expect(text(reply)).toContain("Short: CUTTER-18 12 of 20");
    expect(await onHand(maryam.orgId, "GLOVE-L")).toBe(glove! + 25);
    expect(await onHand(maryam.orgId, "CUTTER-18")).toBe(cutter! + 12);
  });

  it("refuses to receive an order that was never sent", async () => {
    const po = await createOrder(staffToken, "Mehran", [{ sku: "WRAP-50", quantity: 5 }]);
    expect(text(await call(staffToken, "receive_purchase_order", { po }))).toContain("Only an order that was sent");
  });

  it("closes a rejected order, which then no longer counts as on order", async () => {
    const po = await createOrder(staffToken, "Mehran", [{ sku: "BOX-L", quantity: 40 }]);
    const rejected = await call(maryam.token, "approve_purchase_order", { po, decision: "reject", note: "Too many" });
    expect(rejected.result?.structuredContent).toMatchObject({ status: "rejected", decision_note: "Too many" });
    expect((await call(maryam.token, "get_product", { sku: "BOX-L" })).result?.structuredContent?.on_order).toBe(0);
  });
});

describe("the Workflow's waits", () => {
  it("sends a reminder each time a delivery is late, then marks the order overdue, which can still be received", { timeout: 60_000 }, async () => {
    introspector = await introspectWorkflow(workflow());
    await introspector.modifyAll(async (m) => {
      for (const n of [1, 2, 3]) await m.forceEventTimeout({ name: `wait for delivery ${n}` });
    });
    const po = await createOrder(staffToken, "Khyber", [{ sku: "A4-80", quantity: 10 }]);
    await call(maryam.token, "approve_purchase_order", { po, decision: "approve" });
    const overdue = await waitForStatus(po, "overdue");
    expect(overdue).toMatchObject({ reminders_sent: 3, stage: expect.stringContaining("no delivery after 3 reminders") });
    const [instance] = await introspector.get();
    await instance!.waitForStatus("complete");
    // Late, but it came: receiving still works on an overdue order.
    expect((await call(staffToken, "receive_purchase_order", { po })).result?.structuredContent?.status).toBe("received");
  });

  it("cancels an order that no manager approved in time", { timeout: 60_000 }, async () => {
    introspector = await introspectWorkflow(workflow());
    await introspector.modifyAll(async (m) => {
      await m.forceEventTimeout({ name: "wait for a decision" });
    });
    const po = await createOrder(staffToken, "Mehran", [{ sku: "BOX-S", quantity: 5 }]);
    const cancelled = await waitForStatus(po, "cancelled");
    expect(cancelled.stage).toContain("No manager approved it within 7 days");
  });
});

describe("authority at run time", () => {
  it("does not send an order whose approver was demoted before it went out", { timeout: 60_000 }, async () => {
    // A second manager, Nadia, who approves and is then demoted before the run sends.
    const nadia = await newPerson("Nadia Naqvi");
    const nadiaId = await userIdOf(nadia.email);
    await env.DB.prepare(`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?1, ?2, ?3, 'admin', ?4)`)
      .bind(crypto.randomUUID(), maryam.orgId, nadiaId, new Date().toISOString())
      .run();
    const po = await createOrder(staffToken, "Ravi", [{ sku: "BLEACH-5", quantity: 10 }]);
    const poId = po.replace(/^PO-0*/, "");
    // Her decision is saved, then she is demoted, then the run is woken.
    await withAdmin((c) => c.query("UPDATE purchase_orders SET status = 'approved', approved_by = $3, decided_at = now() WHERE org_id = $1 AND po_id = $2", [maryam.orgId, poId, nadiaId]));
    await setRole(nadia.email, maryam.orgId, "member");
    const runId = await withAdmin(async (c) => (await c.query("SELECT run_id::text AS id FROM purchase_orders WHERE org_id = $1 AND po_id = $2", [maryam.orgId, poId])).rows[0].id);
    await (await workflow().get(runId)).sendEvent({ type: DECISION_EVENT, payload: { approver_id: nadiaId, decision: "approve", request_id: "test" } });
    const stopped = await waitForStatus(po, "cancelled", "sent");
    expect(stopped).toMatchObject({ status: "cancelled", stage: expect.stringContaining("no longer a manager") });
  });

  it("does not send an order whose creator left the company", { timeout: 60_000 }, async () => {
    const po = await createOrder(staffToken, "Indus", [{ sku: "SCREW-35", quantity: 5 }]);
    await env.DB.prepare(`DELETE FROM "member" WHERE "organizationId" = ?1 AND "userId" = ?2`).bind(maryam.orgId, bilalId).run();
    await call(maryam.token, "approve_purchase_order", { po, decision: "approve" });
    const stopped = await waitForStatus(po, "cancelled", "sent");
    expect(stopped).toMatchObject({ status: "cancelled", stage: expect.stringContaining("no longer a member") });
    // Bilal rejoins for the tests below.
    await env.DB.prepare(`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?1, ?2, ?3, 'member', ?4)`)
      .bind(crypto.randomUUID(), maryam.orgId, bilalId, new Date().toISOString())
      .run();
  });
});

describe("cancelling", () => {
  it("lets only a manager cancel, after typing CANCEL, and stops the order's run", { timeout: 60_000 }, async () => {
    const po = await createOrder(zaraToken, "Mehran", [{ sku: "WRAP-50", quantity: 4 }]);
    expect(text(await call(zaraToken, "cancel_purchase_order", { po }))).toContain("Only managers");
    const ask = await call(maryam.token, "cancel_purchase_order", { po });
    const token = ask.result?.structuredContent?.confirmation_token as string;
    const done = await call(maryam.token, "cancel_purchase_order", { po, confirmation_token: token, confirm_text: "CANCEL" });
    expect(done.result?.structuredContent).toMatchObject({ status: "cancelled" });
    const runId = await withAdmin(async (c) => (await c.query("SELECT run_id::text AS id FROM purchase_orders WHERE org_id = $1 AND po_id = $2", [maryam.orgId, po.replace(/^PO-0*/, "")])).rows[0].id);
    expect((await (await workflow().get(runId)).status()).status).toBe("terminated");
    // A cancelled order cannot be approved afterwards.
    expect(text(await call(maryam.token, "approve_purchase_order", { po, decision: "approve" }))).toContain("not waiting for approval");
  });
});

describe("a purchase-order draft over several messages", () => {
  it("adds up quantities across calls, keeps the draft per user, and submits it once", async () => {
    await call(zaraToken, "add_to_po_draft", { items: [{ sku: "SOAP-HW", quantity: 10 }], supplier: "Ravi" });
    await call(zaraToken, "add_to_po_draft", { items: [{ sku: "soap-hw", quantity: 6 }, { sku: "MOP-PRO", quantity: 15 }] });
    const viewed = await call(zaraToken, "view_po_draft");
    expect(viewed.result?.structuredContent?.draft).toMatchObject({ supplier: "Ravi", items: [{ sku: "SOAP-HW", quantity: 16 }, { sku: "MOP-PRO", quantity: 15 }] });
    // The manager's own draft is separate.
    expect((await call(maryam.token, "view_po_draft")).result?.structuredContent?.draft).toBeNull();

    const submitted = await call(zaraToken, "submit_po_draft");
    expect(submitted.result?.structuredContent).toMatchObject({ supplier: "Ravi Cleaning Products", status: "pending_approval", total: 16 * 3200 + 15 * 450 });
    expect((await call(zaraToken, "view_po_draft")).result?.structuredContent?.draft).toBeNull();
    expect(text(await call(zaraToken, "submit_po_draft"))).toContain("no draft");
  });

  it("keeps the draft when a product is wrong, saying which", async () => {
    await call(zaraToken, "add_to_po_draft", { items: [{ sku: "BOX-S", quantity: 5 }], supplier: "Ravi" });
    const reply = await call(zaraToken, "submit_po_draft");
    expect(text(reply)).toContain("Ravi Cleaning Products has no price for BOX-S");
    expect(text(reply)).toContain("The draft is kept");
    expect((await call(zaraToken, "view_po_draft")).result?.structuredContent?.draft).not.toBeNull();
  });
});
