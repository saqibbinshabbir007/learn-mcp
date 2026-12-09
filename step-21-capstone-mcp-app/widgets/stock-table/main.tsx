// StockTable: opened by list_stock. Shows a page of products with stock on
// hand, reorder point, quantity on order and status. The filter buttons and
// "Show more" call list_stock again, and selecting a row calls get_product;
// both go through the host, so the server checks the caller's company again.
import { useEffect, useState } from "react";
import { Card, DataTable, ErrorCard, Footer, Loading, Notice, Segmented, StatusPill, Tiles, money, type Column } from "../lib";
import { callTool, mount, useWidget } from "../shared/app";

type Filter = "all" | "low" | "out";
type Row = { sku: string; name: string; unit: string; on_hand: number; reorder_point: number; reorder_qty: number; on_order: number; status: "ok" | "low" | "out"; supplier: string | null; unit_cost: number | null };
type Page = { filter: Filter; search: string | null; rows: Row[]; next_cursor: string | null; counts: { products: number; low: number; out: number }; currency: string };
type Input = { filter?: Filter; search?: string; supplier?: string };
type Product = Row & { suppliers: { supplier: string; unit_cost: number; preferred: boolean; lead_time_days: number }[]; recent_movements: { at: string; kind: string; quantity: number; note: string | null }[] };

const FILTERS: Record<Filter, string> = { all: "All", low: "Low", out: "Out" };

function StockTable() {
  const { app, data, input, error } = useWidget<Page, Input>("StockTable");
  const [page, setPage] = useState<Page | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [detail, setDetail] = useState<Product | null>(null);

  useEffect(() => {
    if (data) {
      setPage(data);
      setDetail(null);
    }
  }, [data]);

  const query = (extra: Record<string, unknown>) => ({ ...(input?.search ? { search: input.search } : {}), ...(input?.supplier ? { supplier: input.supplier } : {}), ...extra });

  async function switchTo(filter: Filter) {
    if (!app || !page || filter === page.filter) return;
    setBusy(true);
    setProblem(null);
    const result = await callTool<Page>(app, "list_stock", query({ filter }));
    setBusy(false);
    if (!result.ok) return setProblem(result.message);
    setPage(result.data);
    setDetail(null);
  }

  async function showMore() {
    if (!app || !page?.next_cursor) return;
    setBusy(true);
    setProblem(null);
    const result = await callTool<Page>(app, "list_stock", query({ filter: page.filter, cursor: page.next_cursor }));
    setBusy(false);
    if (!result.ok) return setProblem(result.message);
    setPage({ ...result.data, rows: [...page.rows, ...result.data.rows] });
  }

  async function open(row: Row) {
    if (!app) return;
    if (detail?.sku === row.sku) return setDetail(null);
    setProblem(null);
    const result = await callTool<Product>(app, "get_product", { sku: row.sku });
    if (!result.ok) return setProblem(result.message);
    setDetail(result.data);
  }

  if (error) return <ErrorCard message={error} />;
  if (!page) return <Loading what="stock levels" />;

  return (
    <Card
      title="Stock"
      subtitle={page.search ? `Matching "${page.search}"` : "Every product, by SKU"}
      actions={<Segmented label="Show" options={FILTERS} value={page.filter} disabled={busy} onChange={(f) => void switchTo(f)} />}
    >
      <Tiles
        items={[
          { label: "Products", value: page.counts.products },
          { label: "Low or out", value: page.counts.low },
          { label: "Out of stock", value: page.counts.out },
        ]}
      />
      <DataTable
        columns={columns(page.currency)}
        rows={page.rows}
        rowKey={(row) => row.sku}
        caption="Stock levels. Select a product to see its suppliers and recent movements."
        onSelect={(row) => void open(row)}
        selectedKey={detail?.sku ?? null}
        empty="No products match."
      />
      {detail && (
        <div className="detail" aria-live="polite">
          <div className="head">
            <strong>
              {detail.sku} · {detail.name}
            </strong>
            <span className="muted">
              reorder at {detail.reorder_point}, {detail.reorder_qty} at a time
            </span>
          </div>
          <div className="muted">
            {detail.suppliers.length
              ? detail.suppliers.map((s) => `${s.supplier} ${money(s.unit_cost)}${s.preferred ? " (preferred)" : ""}, ${s.lead_time_days} days`).join(" · ")
              : "No supplier yet"}
          </div>
          <ul className="moves">
            {detail.recent_movements.slice(0, 5).map((m, i) => (
              <li key={i}>
                <span className="muted">{m.at}</span> {m.kind} {m.quantity > 0 ? `+${m.quantity}` : m.quantity}
                {m.note ? <span className="muted"> · {m.note}</span> : null}
              </li>
            ))}
          </ul>
        </div>
      )}
      {problem && <Notice tone="error">{problem}</Notice>}
      <Footer
        left={<span className="muted">{page.rows.length} shown{page.next_cursor ? ", more available" : ""}</span>}
        right={
          page.next_cursor && (
            <button onClick={() => void showMore()} disabled={busy}>
              {busy ? "Loading…" : "Show more"}
            </button>
          )
        }
      />
    </Card>
  );
}

function columns(currency: string): Column<Row>[] {
  return [
    { key: "sku", header: "SKU", cell: (r) => r.sku },
    { key: "name", header: "Product", cell: (r) => (<>{r.name}{r.supplier ? <span className="muted"> · {r.supplier}</span> : null}</>) },
    { key: "on_hand", header: "On hand", numeric: true, cell: (r) => `${r.on_hand} ${r.unit}` },
    { key: "reorder", header: "Reorder at", numeric: true, cell: (r) => r.reorder_point },
    { key: "on_order", header: "On order", numeric: true, cell: (r) => (r.on_order ? r.on_order : "") },
    { key: "status", header: "Status", cell: (r) => (r.status === "ok" ? <StatusPill tone="ok">ok</StatusPill> : <StatusPill tone="bad">{r.status}</StatusPill>) },
    { key: "cost", header: `Cost (${currency})`, numeric: true, cell: (r) => (r.unit_cost === null ? "" : money(r.unit_cost)) },
  ];
}

mount(<StockTable />);
