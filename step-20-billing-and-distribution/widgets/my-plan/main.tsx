// MyPlan: opened by get_my_plan (step 20). Shows the company's plan, this
// month's usage against its limit and the other plans. For an admin it has an
// upgrade button that opens Stripe's checkout in the browser, outside the
// chat, through the host's openLink. There is no checkout or card field here.
import { useState } from "react";
import { Card, ErrorCard, Footer, Loading, Notice, ProgressTrack, Tiles } from "../lib";
import { mount, useWidget } from "../shared/app";

type PlanSummary = { code: string; name: string; monthly_units: number; price: string };
type MyPlan = {
  plan: PlanSummary & { status: "active" | "canceled" | "default" };
  month: string;
  used: number;
  limit: number;
  remaining: number;
  used_pct: number;
  resets_on: string;
  can_upgrade: boolean;
  upgrade_url: string | null;
  plans: PlanSummary[];
};

const units = (n: number) => n.toLocaleString("en-US");

function MyPlanWidget() {
  const { app, data, error } = useWidget<MyPlan>("MyPlan");
  const [problem, setProblem] = useState<string | null>(null);

  if (error) return <ErrorCard message={error} />;
  if (!data) return <Loading what="your plan" />;

  async function upgrade(url: string) {
    if (!app) return;
    setProblem(null);
    const result = await app.openLink({ url });
    if (result.isError) setProblem(`Open this link in your browser to upgrade: ${url}`);
  }

  const near = data.used_pct >= 80;
  return (
    <Card title={`${data.plan.name} plan`} subtitle={`${data.plan.price} · ${units(data.limit)} units a month`}>
      <Tiles
        items={[
          { label: "Used this month", value: units(data.used) },
          { label: "Left", value: units(data.remaining) },
          { label: "Resets on", value: data.resets_on },
        ]}
      />
      <ProgressTrack fraction={data.used / data.limit} label={`${data.used_pct} percent of this month's units used`} />
      <div className="muted">{data.used_pct}% of this month's units used</div>
      {data.plan.status === "canceled" && <Notice tone="error">The paid plan was cancelled, so the company is back on the free plan.</Notice>}
      {near && <Notice>The company is close to its monthly limit. When it is reached, tools stop until {data.resets_on} or an upgrade.</Notice>}
      {data.plans.length > 0 && (
        <table className="plans">
          <thead>
            <tr>
              <th>Plan</th>
              <th className="num">Units a month</th>
              <th className="num">Price</th>
            </tr>
          </thead>
          <tbody>
            {data.plans.map((p) => (
              <tr key={p.code} aria-current={p.code === data.plan.code ? "true" : undefined}>
                <td>{p.code === data.plan.code ? <b>{p.name} (yours)</b> : p.name}</td>
                <td className="num">{units(p.monthly_units)}</td>
                <td className="num">{p.price}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {problem && <Notice>{problem}</Notice>}
      <Footer
        left={<span className="muted">Payment happens only on Stripe's own page, never in the chat.</span>}
        right={
          data.can_upgrade && data.upgrade_url ? (
            <button className="primary" onClick={() => void upgrade(data.upgrade_url!)}>
              Upgrade on Stripe
            </button>
          ) : (
            <span className="muted">{data.plan.code === "business" ? "This is the largest plan." : data.plans.length ? "Only an owner or admin can change the plan." : ""}</span>
          )
        }
      />
    </Card>
  );
}

mount(<MyPlanWidget />);
