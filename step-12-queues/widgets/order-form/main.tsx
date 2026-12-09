// OrderForm: opened by open_order_form with the company's customers and
// products, and anything the model already knows (a customer, some lines).
// Pressing "Create order" is the user's confirmation; the widget then calls
// create_order through the host, and the server checks the company again.
import { useEffect, useMemo, useState } from "react";
import { callTool, money, mount, useWidget } from "../shared/app";

type FormData = {
  customers: { name: string; email: string; city: string }[];
  products: { name: string; list_price: number }[];
  prefill: { customer_email: string | null; items: { product: string; quantity: number }[] };
};
type Line = { product: string; quantity: number };
type Created = { order_no: string; customer: string; total: number; items: unknown[] };

function OrderForm() {
  const { app, data, error } = useWidget<FormData>("OrderForm");
  const [customer, setCustomer] = useState("");
  const [lines, setLines] = useState<Line[]>([{ product: "", quantity: 1 }]);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [created, setCreated] = useState<Created | null>(null);

  useEffect(() => {
    if (!data) return;
    setCustomer(data.prefill.customer_email ?? "");
    setLines(data.prefill.items.length > 0 ? data.prefill.items : [{ product: "", quantity: 1 }]);
    setCreated(null);
  }, [data]);

  const prices = useMemo(() => new Map((data?.products ?? []).map((p) => [p.name, p.list_price])), [data]);
  const filled = lines.filter((line) => line.product && line.quantity > 0);
  const total = filled.reduce((sum, line) => sum + (prices.get(line.product) ?? 0) * line.quantity, 0);
  const duplicate = new Set(filled.map((l) => l.product)).size !== filled.length;
  const ready = customer !== "" && filled.length > 0 && !duplicate && !busy;

  function update(index: number, change: Partial<Line>) {
    setLines((current) => current.map((line, i) => (i === index ? { ...line, ...change } : line)));
  }

  async function submit() {
    if (!app || !ready) return;
    setBusy(true);
    setProblem(null);
    const result = await callTool<Created>(app, "create_order", { customer_email: customer, items: filled });
    setBusy(false);
    if (!result.ok) return setProblem(result.message);
    setCreated(result.data);
    // Keep the model in step: the order now exists, so it should not create it again.
    void app.updateModelContext({
      content: [{ type: "text", text: `The user created order ${result.data.order_no} for ${result.data.customer} (total ${result.data.total}) from the order form.` }],
    });
  }

  if (error) return <div className="card"><p className="error">{error}</p></div>;
  if (!data) return <div className="card"><p className="muted">Loading the order form…</p></div>;
  if (created) {
    return (
      <div className="card">
        <h1>Order {created.order_no} created</h1>
        <p className="success">
          {created.customer}: {created.items.length} product(s), total {money(created.total)}.
        </p>
        <div className="footer">
          <span />
          <button onClick={() => { setCreated(null); setLines([{ product: "", quantity: 1 }]); }}>New order</button>
        </div>
      </div>
    );
  }

  return (
    <form className="card" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
      <div className="head">
        <h1>New order</h1>
        <span className="muted">Prices are the current list prices</span>
      </div>
      <label htmlFor="customer">Customer</label>
      <select id="customer" value={customer} onChange={(event) => setCustomer(event.target.value)} required>
        <option value="">Choose a customer</option>
        {data.customers.map((c) => (
          <option key={c.email} value={c.email}>{c.name} ({c.city})</option>
        ))}
      </select>
      <div className="row" style={{ marginTop: 12 }}>
        <label>Product</label>
        <label>Quantity</label>
        <label className="num">Line total</label>
        <span />
      </div>
      {lines.map((line, i) => (
        <div className="row" key={i}>
          <select aria-label={`Product ${i + 1}`} value={line.product} onChange={(event) => update(i, { product: event.target.value })}>
            <option value="">Choose a product</option>
            {data.products.map((p) => (
              <option key={p.name} value={p.name}>{p.name} ({money(p.list_price)})</option>
            ))}
          </select>
          <input
            aria-label={`Quantity ${i + 1}`}
            type="number"
            min={1}
            max={10000}
            value={line.quantity}
            onChange={(event) => update(i, { quantity: Math.max(0, Math.min(10000, Number(event.target.value) || 0)) })}
          />
          <span className="num">{line.product ? money((prices.get(line.product) ?? 0) * line.quantity) : ""}</span>
          <button type="button" className="link" aria-label={`Remove line ${i + 1}`} disabled={lines.length === 1} onClick={() => setLines(lines.filter((_, j) => j !== i))}>
            ×
          </button>
        </div>
      ))}
      <button type="button" onClick={() => setLines([...lines, { product: "", quantity: 1 }])} disabled={lines.length >= 20}>
        Add a product
      </button>
      {duplicate && <p className="error">Each product can appear only once. Combine the quantities on one line.</p>}
      {problem && <p className="error" role="alert">{problem}</p>}
      <div className="footer">
        <span>Total <strong>{money(total)}</strong></span>
        <button type="submit" className="primary" disabled={!ready}>{busy ? "Creating…" : "Create order"}</button>
      </div>
    </form>
  );
}

mount(<OrderForm />);
