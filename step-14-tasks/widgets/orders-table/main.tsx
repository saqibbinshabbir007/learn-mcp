// OrdersTable: shows a page of list_orders. "Show more" asks list_orders for
// the next page, and clicking an order asks get_order for its lines. Both go
// through the host, so the server checks the caller's company on every call.
import { useEffect, useState } from "react";
import { callTool, money, mount, useWidget } from "../shared/app";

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

  if (error) return <div className="card"><p className="error">{error}</p></div>;
  if (!data) return <div className="card"><p className="muted">Loading orders…</p></div>;

  const filters = describe(input);
  return (
    <div className="card">
      <div className="head">
        <h1>Orders</h1>
        <span className="muted">{filters || "All orders, newest first"}</span>
      </div>
      {orders.length === 0 ? (
        <p className="muted">No orders match.</p>
      ) : (
        <table>
          <caption className="sr-only">Orders. Select an order to see its products.</caption>
          <thead>
            <tr>
              <th scope="col">Order</th>
              <th scope="col">Date</th>
              <th scope="col">Customer</th>
              <th scope="col" className="num">Units</th>
              <th scope="col" className="num">Total</th>
            </tr>
          </thead>
          <tbody>
            {orders.map((order) => (
              <tr
                key={order.order_id}
                className={`clickable${detail?.order_no === order.order_no ? " selected" : ""}`}
                tabIndex={0}
                onClick={() => void open(order)}
                onKeyDown={(event) => (event.key === "Enter" || event.key === " ") && void open(order)}
              >
                <td>{order.order_no}</td>
                <td>{order.order_date}</td>
                <td>
                  {order.customer}
                  <span className="muted"> · {order.city}</span>
                </td>
                <td className="num">{order.units}</td>
                <td className="num">{money(order.total)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {detail && (
        <div className="detail" aria-live="polite">
          <div className="head">
            <strong>
              {detail.order_no} · {detail.customer}
            </strong>
            <span className="muted">{detail.order_date}</span>
          </div>
          <table>
            <tbody>
              {detail.items.map((item) => (
                <tr key={item.product}>
                  <td>{item.product}</td>
                  <td className="num">
                    {item.quantity} × {money(item.unit_price)}
                  </td>
                  <td className="num">{money(item.line_total)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {problem && <p className="error" role="alert">{problem}</p>}
      <div className="footer">
        <span className="muted">{orders.length} shown{cursor ? ", more available" : ""}</span>
        {cursor && (
          <button onClick={() => void showMore()} disabled={busy}>
            {busy ? "Loading…" : "Show more"}
          </button>
        )}
      </div>
    </div>
  );
}

function describe(filters: Filters | null): string {
  if (!filters) return "";
  const parts: string[] = [];
  if (filters.from || filters.to) parts.push(`${filters.from ?? "start"} to ${filters.to ?? "today"}`);
  if (filters.customer) parts.push(`customer contains "${filters.customer}"`);
  if (filters.product) parts.push(`product contains "${filters.product}"`);
  return parts.join(", ");
}

mount(<OrdersTable />);
