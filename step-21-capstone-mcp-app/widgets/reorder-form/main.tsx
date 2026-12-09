// ReorderForm: opened by open_reorder_form with the suggested orders, one per
// supplier. The user changes quantities or drops lines, then presses
// "Create order" for a supplier: that press is the confirmation, and the
// widget calls create_purchase_order through the host, which checks the
// company again and prices the order itself. The new order still needs a
// manager's approval before anything goes to the supplier.
import { useEffect, useState } from "react";
import { Card, ErrorCard, Footer, Loading, Notice, money } from "../lib";
import { callTool, mount, useWidget } from "../shared/app";

type Line = { sku: string; name: string; unit: string; on_hand: number; on_order: number; reorder_point: number; quantity: number; unit_cost: number };
type Group = { supplier: string; lead_time_days: number; total: number; lines: Line[] };
type Plan = { currency: string; groups: Group[]; no_supplier: string[] };
type Created = { po_no: string; total: number; status: string };

function ReorderForm() {
  const { app, data, error } = useWidget<Plan>("ReorderForm");
  const [groups, setGroups] = useState<Group[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [created, setCreated] = useState<Record<string, Created>>({});

  useEffect(() => {
    if (!data) return;
    setGroups(data.groups);
    setCreated({});
  }, [data]);

  function setQuantity(supplier: string, sku: string, quantity: number) {
    setGroups((current) =>
      current.map((g) => (g.supplier !== supplier ? g : { ...g, lines: g.lines.map((l) => (l.sku === sku ? { ...l, quantity: Math.max(0, Math.min(100000, Math.floor(quantity) || 0)) } : l)) })),
    );
  }

  async function create(group: Group) {
    if (!app) return;
    const items = group.lines.filter((l) => l.quantity > 0).map((l) => ({ sku: l.sku, quantity: l.quantity }));
    if (items.length === 0) return setProblem(`Nothing to order from ${group.supplier}: every quantity is 0.`);
    setBusy(group.supplier);
    setProblem(null);
    // One reference per press, so a retried call returns the same order instead of a second one.
    const result = await callTool<Created>(app, "create_purchase_order", { supplier: group.supplier, items, client_ref: `reorder-${crypto.randomUUID()}` });
    setBusy(null);
    if (!result.ok) return setProblem(result.message);
    setCreated((c) => ({ ...c, [group.supplier]: result.data }));
    void app.updateModelContext({
      content: [{ type: "text", text: `From the reorder form the user created ${result.data.po_no} to ${group.supplier}, total ${result.data.total}. It is waiting for a manager's approval.` }],
    });
  }

  if (error) return <ErrorCard message={error} />;
  if (!data) return <Loading what="reorder suggestions" />;
  const currency = data.currency;

  return (
    <Card title="Reorder" subtitle={groups.length ? `${groups.length} supplier${groups.length === 1 ? "" : "s"} · quantities bring stock back above the reorder point` : "Nothing to reorder"}>
      {groups.length === 0 && <Notice>Every product is above its reorder point or already on order.</Notice>}
      {groups.map((group) => {
        const total = group.lines.reduce((sum, l) => sum + l.quantity * l.unit_cost, 0);
        const done = created[group.supplier];
        return (
          <section className="group" key={group.supplier} aria-label={`Order from ${group.supplier}`}>
            <div className="head">
              <strong>{group.supplier}</strong>
              <span className="muted">usually {group.lead_time_days} days</span>
            </div>
            <table>
              <thead>
                <tr>
                  <th>Product</th>
                  <th className="num">On hand</th>
                  <th className="num">On order</th>
                  <th className="num">Order</th>
                  <th className="num">Cost</th>
                </tr>
              </thead>
              <tbody>
                {group.lines.map((line) => (
                  <tr key={line.sku}>
                    <td>
                      {line.sku} <span className="muted">{line.name}</span>
                    </td>
                    <td className="num">{line.on_hand}</td>
                    <td className="num">{line.on_order || ""}</td>
                    <td className="num">
                      <input
                        type="number"
                        min={0}
                        max={100000}
                        aria-label={`Quantity of ${line.sku}`}
                        value={line.quantity}
                        disabled={Boolean(done) || busy !== null}
                        onChange={(e) => setQuantity(group.supplier, line.sku, Number(e.target.value))}
                        className="qty"
                      />
                    </td>
                    <td className="num">{money(line.quantity * line.unit_cost)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <Footer
              left={<span className="muted">Total {currency} {money(total)}</span>}
              right={
                done ? (
                  <span className="success">
                    {done.po_no} created, waiting for approval
                  </span>
                ) : (
                  <button className="primary" disabled={busy !== null || !app} onClick={() => void create(group)}>
                    {busy === group.supplier ? "Creating…" : "Create order"}
                  </button>
                )
              }
            />
          </section>
        );
      })}
      {data.no_supplier.length > 0 && <Notice>{data.no_supplier.join(", ")} need a preferred supplier before they can be reordered.</Notice>}
      {problem && <Notice tone="error">{problem}</Notice>}
    </Card>
  );
}

mount(<ReorderForm />);
