// Report pieces: a status pill and a progress track for long-running work,
// and the tiles that summarise a finished report.
import type { ReactNode } from "react";

export function StatusPill({ tone, children }: { tone?: "ok" | "bad"; children: ReactNode }) {
  return <span className={`pill ${tone ?? ""}`}>{children}</span>;
}

export function ProgressTrack({ fraction, label }: { fraction: number; label: string }) {
  const pct = Math.round(Math.min(1, Math.max(0, fraction)) * 100);
  return (
    <div className="track" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
      <div style={{ width: `${pct}%` }} />
    </div>
  );
}

export function Tiles({ items }: { items: { label: string; value: ReactNode }[] }) {
  return (
    <div className="tiles">
      {items.map((item) => (
        <div className="tile" key={item.label}>
          <span className="muted">{item.label}</span>
          <b>{item.value}</b>
        </div>
      ))}
    </div>
  );
}
