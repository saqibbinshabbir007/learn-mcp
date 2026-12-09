// SalesChart: shows get_sales_summary as totals and a bar chart. The buttons
// regroup the same date range by month, product or customer by calling
// get_sales_summary again through the host. Plain SVG keeps the bundle small.
import { useEffect, useState } from "react";
import { callTool, money, mount, useWidget } from "../shared/app";

type By = "month" | "product" | "customer";
type Summary = {
  by: By;
  from: string | null;
  to: string | null;
  totals: { orders: number; units: number; revenue: number };
  groups: Record<string, string | number | boolean | null>[];
};

const LABELS: Record<By, string> = { month: "By month", product: "By product", customer: "By customer" };

function SalesChart() {
  const { app, data, error } = useWidget<Summary>("SalesChart");
  const [summary, setSummary] = useState<Summary | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    if (data) setSummary(data);
  }, [data]);

  async function regroup(by: By) {
    if (!app || !summary || by === summary.by) return;
    setBusy(true);
    setProblem(null);
    const args: Record<string, unknown> = { by };
    if (summary.from) args.from = summary.from;
    if (summary.to) args.to = summary.to;
    const result = await callTool<Summary>(app, "get_sales_summary", args);
    setBusy(false);
    if (!result.ok) return setProblem(result.message);
    setSummary(result.data);
    // Tell the model, without a chat message, what the user is now looking at.
    void app.updateModelContext({ content: [{ type: "text", text: `The sales chart now shows revenue grouped by ${by}.` }] });
  }

  if (error) return <div className="card"><p className="error">{error}</p></div>;
  if (!summary) return <div className="card"><p className="muted">Loading sales…</p></div>;

  const bars = summary.groups.map((group) => ({ label: String(group[summary.by] ?? ""), value: Number(group.revenue ?? 0) }));
  // Months read left to right in time order; products and customers come largest first.
  if (summary.by === "month") bars.sort((a, b) => a.label.localeCompare(b.label));
  const range = summary.from || summary.to ? `${summary.from ?? "start"} to ${summary.to ?? "today"}` : "All dates";

  return (
    <div className="card">
      <div className="head">
        <h1>Sales</h1>
        <span className="muted">{range}</span>
      </div>
      <div className="tiles">
        <div className="tile"><span className="muted">Revenue</span><b>{money(summary.totals.revenue)}</b></div>
        <div className="tile"><span className="muted">Orders</span><b>{summary.totals.orders}</b></div>
        <div className="tile"><span className="muted">Units</span><b>{summary.totals.units}</b></div>
      </div>
      <div className="head">
        <div className="segmented" role="group" aria-label="Group revenue">
          {(Object.keys(LABELS) as By[]).map((by) => (
            <button key={by} aria-pressed={summary.by === by} disabled={busy} onClick={() => void regroup(by)}>
              {LABELS[by]}
            </button>
          ))}
        </div>
        {busy && <span className="muted">Loading…</span>}
      </div>
      {bars.length === 0 ? <p className="muted">No sales in this range.</p> : summary.by === "month" ? <Columns bars={bars} /> : <Rows bars={bars} />}
      {problem && <p className="error" role="alert">{problem}</p>}
    </div>
  );
}

type Bar = { label: string; value: number };

/** Vertical columns, for months. */
function Columns({ bars }: { bars: Bar[] }) {
  const max = Math.max(...bars.map((bar) => bar.value), 1);
  const width = 560;
  const height = 180;
  const slot = width / bars.length;
  return (
    <svg viewBox={`0 0 ${width} ${height + 34}`} width="100%" role="img" aria-label={`Revenue by month: ${bars.map((b) => `${b.label} ${money(b.value)}`).join(", ")}`}>
      {bars.map((bar, i) => {
        const h = Math.max(2, (bar.value / max) * height);
        return (
          <g key={bar.label}>
            <title>{`${bar.label}: ${money(bar.value)}`}</title>
            <rect x={i * slot + slot * 0.18} y={height - h + 14} width={slot * 0.64} height={h} rx={3} fill="var(--accent)" />
            <text x={i * slot + slot / 2} y={height + 30} textAnchor="middle" fontSize="11" fill="var(--text-muted)">
              {bar.label.slice(2)}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

/** Horizontal bars with names, for products and customers. */
function Rows({ bars }: { bars: Bar[] }) {
  const max = Math.max(...bars.map((bar) => bar.value), 1);
  return (
    <table>
      <tbody>
        {bars.map((bar) => (
          <tr key={bar.label}>
            <td style={{ width: "38%" }}>{bar.label}</td>
            <td>
              <div style={{ height: 10, borderRadius: 3, background: "var(--accent)", width: `${Math.max(1, (bar.value / max) * 100)}%` }} />
            </td>
            <td className="num" style={{ width: 110 }}>{money(bar.value)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

mount(<SalesChart />);
