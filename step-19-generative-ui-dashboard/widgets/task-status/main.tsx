// TaskStatus: follows one sales report run (step 14). It opens with the result
// of generate_sales_report or start_sales_report (a run ID), then polls
// get_report_status through the host until the report is built, and shows the
// progress, then the totals. An admin can approve the report from here.
import { useEffect, useRef, useState } from "react";
import { Card, DataTable, ErrorCard, Footer, Loading, Notice, ProgressTrack, StatusPill, Tiles, money, type Column } from "../lib";
import { callTool, mount, useWidget } from "../shared/app";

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

  if (error) return <ErrorCard message={error} />;
  if (!status) return <Loading what={runId ? "the report" : "the report as it starts"} />;

  const s = status.summary;
  const tone = status.status === "published" ? "ok" : ["refused", "failed", "cancelled", "expired"].includes(status.status) ? "bad" : undefined;
  return (
    <Card title="Sales report" subtitle={`${status.from} to ${status.to} · ${status.stage}`} actions={<StatusPill tone={tone}>{LABEL[status.status] ?? status.status}</StatusPill>}>
      {!s && !FINAL.has(status.status) && <ProgressTrack fraction={progressOf(status)} label="Report progress" />}
      {status.error && <Notice tone="error">{status.error}</Notice>}
      {s && (
        <>
          <Tiles
            items={[
              { label: "Revenue", value: money(s.revenue) },
              { label: "Orders", value: s.orders },
              { label: "Customers", value: s.customers_buying },
            ]}
          />
          <DataTable columns={PRODUCT_COLUMNS} rows={s.top_products.slice(0, 5)} rowKey={(p) => p.product} />
          {s.partial && <Notice>This range has more orders than one report reads; the totals cover the first part.</Notice>}
        </>
      )}
      {status.status === "awaiting_approval" && (
        <Footer
          left={<span className="muted">An admin approves the report before it is published.</span>}
          right={<button className="primary" disabled={busy} onClick={() => void approve()}>{busy ? "Approving…" : "Approve and publish"}</button>}
        />
      )}
      {problem && <Notice tone="error">{problem}</Notice>}
    </Card>
  );
}

const PRODUCT_COLUMNS: Column<Summary["top_products"][number]>[] = [
  { key: "product", header: "Top products", cell: (p) => p.product },
  { key: "units", header: "Units", numeric: true, cell: (p) => p.quantity },
  { key: "revenue", header: "Revenue", numeric: true, cell: (p) => money(p.revenue) },
];

mount(<TaskStatus />);
