// KpiCards: opened by get_sales_kpis. Shows the headline numbers for a period
// with their change, the six-month revenue trend and target progress. The
// period buttons call get_sales_kpis again through the host, which checks the
// caller's company again like any call. Built from the widget library.
import { useEffect, useState } from "react";
import { Card, ErrorCard, GoalBar, KpiGrid, Loading, Notice, Segmented, Sparkline, money, type Kpi } from "../lib";
import { callTool, mount, useWidget } from "../shared/app";

type Period = "this_month" | "last_month" | "this_quarter" | "this_year";
type Kpis = {
  period: Period;
  label: string;
  from: string;
  to: string;
  compared_to: string;
  currency: string;
  kpis: Kpi[];
  target: { amount: number; achieved_pct: number } | null;
  trend: { month: string; revenue: number }[];
};

const PERIOD_LABELS: Record<Period, string> = { this_month: "Month", last_month: "Last month", this_quarter: "Quarter", this_year: "Year" };

function KpiCards() {
  const { app, data, input, error } = useWidget<Kpis, { as_of?: string }>("KpiCards");
  const [view, setView] = useState<Kpis | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    if (data) setView(data);
  }, [data]);

  async function switchTo(period: Period) {
    if (!app || !view || period === view.period) return;
    setBusy(true);
    setProblem(null);
    const result = await callTool<Kpis>(app, "get_sales_kpis", { period, ...(input?.as_of ? { as_of: input.as_of } : {}) });
    setBusy(false);
    if (!result.ok) return setProblem(result.message);
    setView(result.data);
    void app.updateModelContext({ content: [{ type: "text", text: `The KPI cards now show ${result.data.label.toLowerCase()} (${result.data.from} to ${result.data.to}).` }] });
  }

  if (error) return <ErrorCard message={error} />;
  if (!view) return <Loading what="the sales numbers" />;

  const revenue = view.kpis.find((k) => k.key === "revenue");
  return (
    <Card
      title={view.label}
      subtitle={`${view.from} to ${view.to} · ${view.currency}`}
      actions={<Segmented label="Period" options={PERIOD_LABELS} value={view.period} disabled={busy} onChange={(p) => void switchTo(p)} />}
    >
      <KpiGrid kpis={view.kpis} currency={view.currency} comparedTo={view.compared_to} />
      <div className="muted">Revenue, last six months</div>
      <Sparkline
        values={view.trend.map((t) => t.revenue)}
        label={`Revenue by month: ${view.trend.map((t) => `${t.month} ${money(t.revenue)}`).join(", ")}`}
      />
      {view.target && revenue ? (
        <GoalBar achieved={revenue.value} target={view.target.amount} currency={view.currency} />
      ) : (
        <Notice>No revenue target yet. An admin can set one in the company playbook.</Notice>
      )}
      {busy && <Notice>Loading…</Notice>}
      {problem && <Notice tone="error">{problem}</Notice>}
    </Card>
  );
}

mount(<KpiCards />);
