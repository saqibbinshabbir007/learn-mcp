// SalesChart: shows get_sales_summary as totals and a bar chart. The buttons
// regroup the same date range by month, product or customer by calling
// get_sales_summary again through the host. Built from the widget library.
import { useEffect, useState } from "react";
import { BarList, Card, ColumnChart, ErrorCard, Loading, Notice, Segmented, Tiles, money } from "../lib";
import { callTool, mount, useWidget } from "../shared/app";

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

  if (error) return <ErrorCard message={error} />;
  if (!summary) return <Loading what="sales" />;

  const bars = summary.groups.map((group) => ({ label: String(group[summary.by] ?? ""), value: Number(group.revenue ?? 0) }));
  // Months read left to right in time order; products and customers come largest first.
  if (summary.by === "month") bars.sort((a, b) => a.label.localeCompare(b.label));
  const range = summary.from || summary.to ? `${summary.from ?? "start"} to ${summary.to ?? "today"}` : "All dates";

  return (
    <Card
      title="Sales"
      subtitle={range}
      actions={<Segmented label="Group revenue" options={LABELS} value={summary.by} disabled={busy} onChange={(by) => void regroup(by)} />}
    >
      <Tiles
        items={[
          { label: "Revenue", value: money(summary.totals.revenue) },
          { label: "Orders", value: summary.totals.orders },
          { label: "Units", value: summary.totals.units },
        ]}
      />
      {busy && <Notice>Loading…</Notice>}
      {bars.length === 0 ? <Notice>No sales in this range.</Notice> : summary.by === "month" ? <ColumnChart bars={bars} label="Revenue by month" /> : <BarList bars={bars} />}
      {problem && <Notice tone="error">{problem}</Notice>}
    </Card>
  );
}

mount(<SalesChart />);
