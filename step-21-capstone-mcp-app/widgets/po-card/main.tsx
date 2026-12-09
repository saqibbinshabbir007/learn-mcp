// PoCard: opened by create_purchase_order, get_purchase_order,
// approve_purchase_order, receive_purchase_order and submit_po_draft. Shows
// one order and where it is. A manager sees Approve and Reject while it waits;
// anyone sees "Mark received" once it was sent. Each button calls the matching
// tool through the host, which checks the caller's role and company again, so
// hiding a button is a convenience, never the control.
import { useEffect, useState } from "react";
import { Card, DataTable, ErrorCard, Footer, Loading, Notice, ProgressTrack, StatusPill, money, type Column } from "../lib";
import { callTool, mount, useWidget } from "../shared/app";

type Status = "pending_approval" | "approved" | "sent" | "received" | "rejected" | "cancelled" | "overdue";
type Line = { line_no: number; sku: string; name: string; unit: string; quantity: number; unit_cost: number; line_total: number; received_qty: number };
type Po = {
  po_no: string;
  supplier: string;
  supplier_email: string | null;
  status: Status;
  stage: string;
  note: string | null;
  created_by: string;
  approved_by: string | null;
  decision_note: string | null;
  reminders_sent: number;
  created_at: string;
  sent_at: string | null;
  received_at: string | null;
  lines: Line[];
  total: number;
  currency: string;
  can_decide: boolean;
  can_receive: boolean;
};

const STEPS: Status[] = ["pending_approval", "approved", "sent", "received"];
const LABEL: Record<Status, string> = {
  pending_approval: "waiting for approval",
  approved: "approved",
  sent: "sent",
  received: "received",
  rejected: "rejected",
  cancelled: "cancelled",
  overdue: "overdue",
};

function PoCard() {
  const { app, data, error } = useWidget<Po>("PoCard");
  const [po, setPo] = useState<Po | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    if (data?.po_no) setPo(data);
  }, [data]);

  async function act(tool: string, args: Record<string, unknown>, summary: (p: Po) => string) {
    if (!app || !po) return;
    setBusy(true);
    setProblem(null);
    const result = await callTool<Po>(app, tool, { po: po.po_no, ...args });
    setBusy(false);
    if (!result.ok) return setProblem(result.message);
    setPo(result.data);
    void app.updateModelContext({ content: [{ type: "text", text: summary(result.data) }] });
  }

  async function refresh() {
    if (!app || !po) return;
    const result = await callTool<Po>(app, "get_purchase_order", { po: po.po_no });
    if (result.ok) setPo(result.data);
  }

  if (error) return <ErrorCard message={error} />;
  if (!po) return <Loading what="the purchase order" />;

  const step = po.status === "overdue" ? 2 : STEPS.indexOf(po.status);
  const closed = po.status === "rejected" || po.status === "cancelled";
  return (
    <Card
      title={`${po.po_no} · ${po.supplier}`}
      subtitle={`Created ${po.created_at} by ${po.created_by}${po.approved_by ? ` · decided by ${po.approved_by}` : ""}`}
      actions={<StatusPill tone={closed || po.status === "overdue" ? "bad" : po.status === "received" ? "ok" : undefined}>{LABEL[po.status]}</StatusPill>}
    >
      {!closed && <ProgressTrack fraction={(step + 1) / STEPS.length} label={`Step ${step + 1} of ${STEPS.length}: ${LABEL[po.status]}`} />}
      <div className="muted stage">{po.stage}</div>
      <DataTable columns={columns(po)} rows={po.lines} rowKey={(l) => String(l.line_no)} caption={`Lines of ${po.po_no}`} />
      {po.note && <div className="muted">Note for the supplier: {po.note}</div>}
      {po.decision_note && <div className="muted">Decision note: {po.decision_note}</div>}
      {problem && <Notice tone="error">{problem}</Notice>}
      <Footer
        left={
          <span>
            <b>
              {po.currency} {money(po.total)}
            </b>
            {po.supplier_email ? <span className="muted"> · {po.supplier_email}</span> : null}
          </span>
        }
        right={
          <span className="actions">
            {po.status === "approved" && (
              <button onClick={() => void refresh()} disabled={busy}>
                Refresh
              </button>
            )}
            {po.can_decide && (
              <>
                <button disabled={busy} onClick={() => void act("approve_purchase_order", { decision: "reject" }, (p) => `The manager rejected ${p.po_no} from the card.`)}>
                  Reject
                </button>
                <button className="primary" disabled={busy} onClick={() => void act("approve_purchase_order", { decision: "approve" }, (p) => `The manager approved ${p.po_no} from the card; it is being sent.`)}>
                  Approve
                </button>
              </>
            )}
            {po.can_receive && (
              <button className="primary" disabled={busy} onClick={() => void act("receive_purchase_order", {}, (p) => `${p.po_no} was marked received in full from the card; stock is updated.`)}>
                Mark received
              </button>
            )}
          </span>
        }
      />
    </Card>
  );
}

function columns(po: Po): Column<Line>[] {
  const base: Column<Line>[] = [
    { key: "sku", header: "Product", cell: (l) => (<>{l.sku} <span className="muted">{l.name}</span></>) },
    { key: "qty", header: "Quantity", numeric: true, cell: (l) => `${l.quantity} ${l.unit}` },
    { key: "cost", header: "Unit cost", numeric: true, cell: (l) => money(l.unit_cost) },
    { key: "total", header: "Line total", numeric: true, cell: (l) => money(l.line_total) },
  ];
  if (po.status === "received") base.splice(2, 0, { key: "received", header: "Received", numeric: true, cell: (l) => l.received_qty });
  return base;
}

mount(<PoCard />);
