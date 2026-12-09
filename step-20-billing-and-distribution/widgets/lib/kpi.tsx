// KPI cards: one number each, with the change against the previous period,
// a small trend line and, when there is a target, how far along it is.
// "goodWhen" says which direction is good news, so the change is colored
// for its meaning, not its sign (fewer returns going down is good).
import { formatValue, type ValueFormat } from "./format";

export interface Kpi {
  key: string;
  label: string;
  value: number;
  previous: number | null;
  /** Percent change against the previous period; null when there is nothing to compare with. */
  change_pct: number | null;
  good_when: "up" | "down";
  format: ValueFormat;
}

export function KpiGrid({ kpis, currency, comparedTo }: { kpis: Kpi[]; currency: string; comparedTo: string }) {
  return (
    <div className="kpis">
      {kpis.map((kpi) => (
        <KpiCard key={kpi.key} kpi={kpi} currency={currency} comparedTo={comparedTo} />
      ))}
    </div>
  );
}

export function KpiCard({ kpi, currency, comparedTo }: { kpi: Kpi; currency: string; comparedTo: string }) {
  return (
    <div className="kpi">
      <span className="muted">{kpi.label}</span>
      <b>{formatValue(kpi.value, kpi.format, currency)}</b>
      <Delta change={kpi.change_pct} goodWhen={kpi.good_when} comparedTo={comparedTo} />
    </div>
  );
}

export function Delta({ change, goodWhen, comparedTo }: { change: number | null; goodWhen: "up" | "down"; comparedTo: string }) {
  if (change === null) return <span className="delta">No {comparedTo} to compare</span>;
  const flat = Math.abs(change) < 0.05;
  const good = flat ? null : (change > 0) === (goodWhen === "up");
  const arrow = flat ? "" : change > 0 ? "▲ " : "▼ ";
  return (
    <span className={`delta ${good === null ? "" : good ? "good" : "bad"}`}>
      <span className="chip">{arrow}{Math.abs(change).toFixed(1)}%</span> vs {comparedTo}
    </span>
  );
}

/** A small line of values, oldest first. Decorative: the numbers are in the label. */
export function Sparkline({ values, label }: { values: number[]; label: string }) {
  if (values.length < 2) return null;
  const width = 160;
  const height = 36;
  const max = Math.max(...values, 1);
  const step = width / (values.length - 1);
  const points = values.map((v, i) => `${(i * step).toFixed(1)},${(height - 2 - (v / max) * (height - 4)).toFixed(1)}`);
  return (
    <svg className="spark" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" role="img" aria-label={label}>
      <polyline points={points.join(" ")} fill="none" stroke="var(--accent)" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

/** Progress toward a target. Over 100 percent is shown full, with the real percent in the text. */
export function GoalBar({ achieved, target, currency }: { achieved: number; target: number; currency: string }) {
  const pct = target > 0 ? (achieved / target) * 100 : 0;
  return (
    <div className="goal">
      <div className="goal-text">
        <span><strong>{pct.toFixed(0)}%</strong> <span className="muted">of target</span></span>
        <span className="muted">{formatValue(target, "money", currency)}</span>
      </div>
      <div className="track" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.min(100, Math.round(pct))} aria-label="Progress toward the revenue target">
        <div style={{ width: `${Math.min(100, Math.max(1, pct))}%` }} />
      </div>
    </div>
  );
}
