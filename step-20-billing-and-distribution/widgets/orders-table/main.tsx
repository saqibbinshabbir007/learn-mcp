// OrdersTable: shows a page of list_orders. "Show more" asks list_orders for
// the next page, and clicking an order asks get_order for its lines. Both go
// through the host, so the server checks the caller's company on every call.
import { useEffect, useState } from "react";
import { Card, DataTable, ErrorCard, Footer, Loading, Notice, money, type Column } from "../lib";
import { callTool, mount, useWidget } from "../shared/app";

type Order = { order_id: string; order_no: string; order_date: string; customer: string; city: string; lines: number; units: number; total: number };
type Page = { orders: Order[]; nextCursor: string | null };
type Filters = { from?: string; to?: string; customer?: string; product?: string; limit?: number };
type OrderDetail = { order_no: string; order_date: string; customer: string; items: { product: string; quantity: number; unit_price: number; line_total: number }[]; total: number };

function OrdersTable() {
  const { app, data, input, error } = useWidget<Page, Filters>("OrdersTable");
  const [orders, setOrders] = useState<Order[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [detail, setDetail] = useState<OrderDetail | null>(null);

  // A new tool result (the model called list_orders again) replaces the table.
  useEffect(() => {
    if (!data) return;
    setOrders(data.orders);
    setCursor(data.nextCursor);
    setDetail(null);
  }, [data]);

  async function showMore() {
    if (!app || !cursor) return;
    setBusy(true);
    setProblem(null);
    const filters = Object.fromEntries(Object.entries(input ?? {}).filter(([key]) => key !== "cursor"));
    const next = await callTool<Page>(app, "list_orders", { ...filters, cursor });
    setBusy(false);
    if (!next.ok) return setProblem(next.message);
    setOrders((current) => [...current, ...next.data.orders]);
    setCursor(next.data.nextCursor);
  }

  async function open(order: Order) {
    if (!app) return;
    if (detail?.order_no === order.order_no) return setDetail(null);
    setProblem(null);
    const result = await callTool<OrderDetail>(app, "get_order", { order_no: order.order_no });
    if (!result.ok) return setProblem(result.message);
    setDetail(result.data);
  }

  if (error) return <ErrorCard message={error} />;
  if (!data) return <Loading what="orders" />;

  return (
    <Card title="Orders" subtitle={describe(input) || "All orders, newest first"}>
      <DataTable
        columns={ORDER_COLUMNS}
        rows={orders}
        rowKey={(order) => order.order_no}
        caption="Orders. Select an order to see its products."
        onSelect={(order) => void open(order)}
        selectedKey={detail?.order_no ?? null}
        empty="No orders match."
      />
      {detail && (
        <div className="detail" aria-live="polite">
          <div className="head">
            <strong>
              {detail.order_no} · {detail.customer}
            </strong>
            <span className="muted">{detail.order_date}</span>
          </div>
          <DataTable columns={ITEM_COLUMNS} rows={detail.items} rowKey={(item) => item.product} />
        </div>
      )}
      {problem && <Notice tone="error">{problem}</Notice>}
      <Footer
        left={<span className="muted">{orders.length} shown{cursor ? ", more available" : ""}</span>}
        right={
          cursor && (
            <button onClick={() => void showMore()} disabled={busy}>
              {busy ? "Loading…" : "Show more"}
            </button>
          )
        }
      />
    </Card>
  );
}

const ORDER_COLUMNS: Column<Order>[] = [
  { key: "order", header: "Order", cell: (o) => o.order_no },
  { key: "date", header: "Date", cell: (o) => o.order_date },
  { key: "customer", header: "Customer", cell: (o) => (<>{o.customer}<span className="muted"> · {o.city}</span></>) },
  { key: "units", header: "Units", numeric: true, cell: (o) => o.units },
  { key: "total", header: "Total", numeric: true, cell: (o) => money(o.total) },
];

type Item = OrderDetail["items"][number];
const ITEM_COLUMNS: Column<Item>[] = [
  { key: "product", header: "Product", cell: (i) => i.product },
  { key: "qty", header: "Quantity", numeric: true, cell: (i) => `${i.quantity} × ${money(i.unit_price)}` },
  { key: "line", header: "Line total", numeric: true, cell: (i) => money(i.line_total) },
];

function describe(filters: Filters | null): string {
  if (!filters) return "";
  const parts: string[] = [];
  if (filters.from || filters.to) parts.push(`${filters.from ?? "start"} to ${filters.to ?? "today"}`);
  if (filters.customer) parts.push(`customer contains "${filters.customer}"`);
  if (filters.product) parts.push(`product contains "${filters.product}"`);
  return parts.join(", ");
}

mount(<OrdersTable />);
