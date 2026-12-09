// Number formatting shared by every widget, so money looks the same everywhere.
export type ValueFormat = "money" | "count" | "percent";

export function money(value: number): string {
  return value.toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 2 });
}

export function formatValue(value: number, format: ValueFormat, currency = ""): string {
  if (format === "count") return value.toLocaleString("en-US", { maximumFractionDigits: 0 });
  if (format === "percent") return `${value.toFixed(1)}%`;
  return currency ? `${currency} ${money(value)}` : money(value);
}
