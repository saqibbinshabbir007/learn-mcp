// KpiDashboard: opened by get_inventory_kpis. The stockroom at a glance: stock
// value, low and out-of-stock counts, purchase orders, spend against last
// month, units issued per week and the most-issued products. "Show low stock"
// asks the host to send a follow-up message, so the model opens the stock table.
import { Card, ColumnChart, ErrorCard, Footer, KpiGrid, Loading, Notice, BarList, type Kpi } from "../lib";
import { mount, useWidget } from "../shared/app";

type Kpis = {
  as_of: string;
  currency: string;
  stock_value: number;
  products: number;
  low_stock: number;
  out_of_stock: number;
  open_orders: number;
  open_order_value: number;
  overdue_orders: number;
  awaiting_approval: number;
  spend_this_month: number;
  spend_last_month: number;
  issued_by_week: { week: string; units: number }[];
  top_issued: { sku: string; name: string; units: number }[];
};

const change = (now: number, before: number) => (before === 0 ? null : Math.round(((now - before) / before) * 1000) / 10);

function KpiDashboard() {
  const { app, data, error } = useWidget<Kpis>("KpiDashboard");
  if (error) return <ErrorCard message={error} />;
  if (!data) return <Loading what="the stockroom numbers" />;

  const kpis: Kpi[] = [
    { key: "value", label: "Stock value", value: data.stock_value, previous: null, change_pct: null, good_when: "up", format: "money" },
    { key: "low", label: "Low or out of stock", value: data.low_stock, previous: null, change_pct: null, good_when: "down", format: "count" },
    { key: "open", label: "Open purchase orders", value: data.open_orders, previous: null, change_pct: null, good_when: "down", format: "count" },
    {
      key: "spend",
      label: "Spend this month",
      value: data.spend_this_month,
      previous: data.spend_last_month,
      change_pct: change(data.spend_this_month, data.spend_last_month),
      good_when: "down",
      format: "money",
    },
  ];

  async function ask(text: string) {
    await app?.sendMessage({ role: "user", content: [{ type: "text", text }] });
  }

  return (
    <Card title="Stockroom overview" subtitle={`As of ${data.as_of} · ${data.currency}`}>
      <KpiGrid kpis={kpis} currency={data.currency} comparedTo="last month" />
      {(data.awaiting_approval > 0 || data.overdue_orders > 0 || data.out_of_stock > 0) && (
        <Notice tone="error">
          {[
            data.out_of_stock ? `${data.out_of_stock} out of stock` : "",
            data.awaiting_approval ? `${data.awaiting_approval} order${data.awaiting_approval === 1 ? "" : "s"} waiting for approval` : "",
            data.overdue_orders ? `${data.overdue_orders} overdue` : "",
          ]
            .filter(Boolean)
            .join(" · ")}
        </Notice>
      )}
      <div className="muted">Units issued per week, last eight weeks</div>
      <ColumnChart bars={data.issued_by_week.map((w) => ({ label: w.week.slice(5), value: w.units }))} label={`Units issued per week: ${data.issued_by_week.map((w) => `${w.week} ${w.units}`).join(", ")}`} />
      {data.top_issued.length > 0 && (
        <>
          <div className="muted">Most issued, last 30 days</div>
          <BarList bars={data.top_issued.map((p) => ({ label: `${p.sku} ${p.name}`, value: p.units }))} />
        </>
      )}
      <Footer
        left={<span className="muted">{data.products} products tracked</span>}
        right={
          app && (
            <span className="actions">
              <button onClick={() => void ask("Show me the products that are low or out of stock.")}>Show low stock</button>
              <button className="primary" onClick={() => void ask("What should we reorder?")}>Plan reorders</button>
            </span>
          )
        }
      />
    </Card>
  );
}

mount(<KpiDashboard />);
