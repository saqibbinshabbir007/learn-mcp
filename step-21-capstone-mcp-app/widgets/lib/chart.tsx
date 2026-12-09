// Charts in plain SVG and CSS, which keeps each widget's bundle small:
// ColumnChart for values over time, BarList for named values largest first,
// and Segmented for switching what a widget shows.
import { money } from "./format";

export type Bar = { label: string; value: number };

/** Vertical columns, for months. Labels are shortened to the part after the year. */
export function ColumnChart({ bars, label }: { bars: Bar[]; label: string }) {
  const max = Math.max(...bars.map((bar) => bar.value), 1);
  const width = 560;
  const height = 180;
  const slot = width / Math.max(1, bars.length);
  return (
    <svg viewBox={`0 0 ${width} ${height + 34}`} width="100%" role="img" aria-label={`${label}: ${bars.map((b) => `${b.label} ${money(b.value)}`).join(", ")}`}>
      {bars.map((bar, i) => {
        const h = Math.max(2, (bar.value / max) * height);
        return (
          <g key={bar.label}>
            <title>{`${bar.label}: ${money(bar.value)}`}</title>
            <rect x={i * slot + slot * 0.18} y={height - h + 14} width={slot * 0.64} height={h} rx={3} fill="var(--accent)" />
            <text x={i * slot + slot / 2} y={height + 30} textAnchor="middle" fontSize="11" fill="var(--text-muted)">
              {bar.label.length > 5 ? bar.label.slice(2) : bar.label}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

/** Horizontal bars with names and values. */
export function BarList({ bars }: { bars: Bar[] }) {
  const max = Math.max(...bars.map((bar) => bar.value), 1);
  return (
    <table>
      <tbody>
        {bars.map((bar) => (
          <tr key={bar.label}>
            <td style={{ width: "38%" }}>{bar.label}</td>
            <td>
              <div className="bar" style={{ width: `${Math.max(1, (bar.value / max) * 100)}%` }} />
            </td>
            <td className="num" style={{ width: 110 }}>{money(bar.value)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function Segmented<T extends string>({ options, value, onChange, disabled, label }: { options: Record<T, string>; value: T; onChange: (v: T) => void; disabled?: boolean; label: string }) {
  return (
    <div className="segmented" role="group" aria-label={label}>
      {(Object.keys(options) as T[]).map((key) => (
        <button key={key} type="button" aria-pressed={value === key} disabled={disabled} onClick={() => onChange(key)}>
          {options[key]}
        </button>
      ))}
    </div>
  );
}
