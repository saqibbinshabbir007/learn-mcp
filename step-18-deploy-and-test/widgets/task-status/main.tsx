// TaskStatus: follows one sales report run (step 14). It opens with the result
// of generate_sales_report or start_sales_report (a run ID), then polls
// get_report_status through the host until the report is built, and shows the
// progress, then the totals. An admin can approve the report from here.
import { useEffect, useRef, useState } from "react";
import { callTool, money, mount, useWidget } from "../shared/app";

type Summary = {
  from: string;
  to: string;
  orders: number;
  revenue: number;
  partial: boolean;
  months: { month: string; orders: number; revenue: number }[];
  top_products: { product: string; quantity: number; revenue: number }[];
  top_customers: { customer: string; orders: number; revenue: number }[];
  customers_buying: number;
};
type Status = {
  run_id: string;
  from: string;
  to: string;
  status: string;
  stage: string;
  error: string | null;
  summary: Summary | null;
  published_at: string | null;
};
type Opened = { run_id?: string; summary?: Summary | null; status?: string };

const FINAL = new Set(["published", "refused", "expired", "failed", "cancelled"]);
const LABEL: Record<string, string> = {
  running: "Building",
  awaiting_confirmation: "Needs your answer",
  awaiting_approval: "Waiting for approval",
  published: "Published",
  refused: "Refused",
  expired: "Expired",
  failed: "Failed",
  cancelled: "Cancelled",
};

/** "reading orders: 120 of 300" gives a fraction; any other stage shows an empty or full track. */
function progressOf(status: Status): number {
  if (status.summary) return 1;
  const match = /(\d+) of (\d+)/.exec(status.stage);
  return match ? Math.min(1, Number(match[1]) / Math.max(1, Number(match[2]))) : 0.05;
}

function TaskStatus() {
  const { app, data, error } = useWidget<Opened>("TaskStatus");
  const [status, setStatus] = useState<Status | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const runId = data?.run_id ?? status?.run_id;

  useEffect(() => {
    if (!app || !runId) return;
    let stopped = false;
    async function poll() {
      const result = await callTool<Status>(app!, "get_report_status", { run_id: runId });
      if (stopped) return;
      if (!result.ok) return setProblem(result.message);
      setStatus(result.data);
      // Keep polling while the run can still change on its own.
      if (!FINAL.has(result.data.status)) timer.current = setTimeout(() => void poll(), result.data.summary ? 5000 : 1500);
    }
    void poll();
    return () => {
      stopped = true;
      if (timer.current) clearTimeout(timer.current);
    };
  }, [app, runId]);

  async function approve() {
    if (!app || !status) return;
    setBusy(true);
    setProblem(null);
    const result = await callTool<{ approved: boolean }>(app, "approve_report", { run_id: status.run_id });
    setBusy(false);
    if (!result.ok) return setProblem(result.message);
    void app.updateModelContext({ content: [{ type: "text", text: `The user approved sales report ${status.run_id} in the report widget.` }] });
    const refreshed = await callTool<Status>(app, "get_report_status", { run_id: status.run_id });
    if (refreshed.ok) setStatus(refreshed.data);
  }

  if (error) return <div className="card"><p className="error">{error}</p></div>;
  if (!status) return <div className="card"><p className="muted">{runId ? "Loading the report…" : "Waiting for the report to start…"}</p></div>;

  const s = status.summary;
  const tone = status.status === "published" ? "ok" : ["refused", "failed", "cancelled", "expired"].includes(status.status) ? "bad" : "";
  return (
    <div className="card">
      <div className="head">
        <h1>Sales report</h1>
        <span className={`pill ${tone}`}>{LABEL[status.status] ?? status.status}</span>
      </div>
      <p className="muted">
        {status.from} to {status.to} · {status.stage}
      </p>
      {!s && !FINAL.has(status.status) && (
        <div className="track" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(progressOf(status) * 100)}>
          <div style={{ width: `${Math.round(progressOf(status) * 100)}%` }} />
        </div>
      )}
      {status.error && <p className="error">{status.error}</p>}
      {s && (
        <>
          <div className="tiles">
            <div className="tile"><span className="muted">Revenue</span><b>{money(s.revenue)}</b></div>
            <div className="tile"><span className="muted">Orders</span><b>{s.orders}</b></div>
            <div className="tile"><span className="muted">Customers</span><b>{s.customers_buying}</b></div>
          </div>
          <table>
            <thead>
              <tr><th>Top products</th><th className="num">Units</th><th className="num">Revenue</th></tr>
            </thead>
            <tbody>
              {s.top_products.slice(0, 5).map((p) => (
                <tr key={p.product}><td>{p.product}</td><td className="num">{p.quantity}</td><td className="num">{money(p.revenue)}</td></tr>
              ))}
            </tbody>
          </table>
          {s.partial && <p className="muted">This range has more orders than one report reads; the totals cover the first part.</p>}
        </>
      )}
      {status.status === "awaiting_approval" && (
        <div className="footer">
          <span className="muted">An admin approves the report before it is published.</span>
          <button className="primary" disabled={busy} onClick={() => void approve()}>{busy ? "Approving…" : "Approve and publish"}</button>
        </div>
      )}
      {problem && <p className="error" role="alert">{problem}</p>}
    </div>
  );
}

mount(<TaskStatus />);
