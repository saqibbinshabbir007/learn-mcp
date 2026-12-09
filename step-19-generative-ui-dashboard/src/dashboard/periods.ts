// Date ranges for the dashboard's KPI cards. Pure functions on YYYY-MM-DD
// strings in UTC, so they are easy to test and never depend on the server's
// clock except through "today".
export const PERIODS = ["this_month", "last_month", "this_quarter", "this_year"] as const;
export type Period = (typeof PERIODS)[number];

export interface Range {
  from: string;
  to: string;
}

export interface PeriodRanges {
  current: Range;
  /** The same stretch of time one period earlier, for the change. */
  previous: Range;
  /** How many months the period's target covers (the playbook target is per month). */
  months: number;
  label: string;
  comparedTo: string;
}

const iso = (y: number, m: number, d: number) => new Date(Date.UTC(y, m, d)).toISOString().slice(0, 10);
const lastDay = (y: number, m: number) => new Date(Date.UTC(y, m + 1, 0)).getUTCDate();

/** The range from the first day of a block of months to the same day offset, capped at the block's end. */
function toDate(y: number, m: number, startMonth: number, day: number, monthsIn: number, full: boolean): Range {
  const from = iso(y, startMonth, 1);
  if (full) return { from, to: iso(y, startMonth + monthsIn, 0) };
  const offsetMonth = startMonth + (m - startMonth);
  // new Date normalises months past 11 and below 0, so the arithmetic stays simple.
  const ny = new Date(Date.UTC(y, offsetMonth, 1)).getUTCFullYear();
  const nm = new Date(Date.UTC(y, offsetMonth, 1)).getUTCMonth();
  return { from, to: iso(ny, nm, Math.min(day, lastDay(ny, nm))) };
}

export function periodRanges(period: Period, today: string): PeriodRanges {
  const [y, m, d] = today.split("-").map(Number) as [number, number, number];
  const month = m - 1;
  switch (period) {
    case "this_month":
      return {
        current: { from: iso(y, month, 1), to: today },
        previous: toDate(y, month - 1, month - 1, d, 1, false),
        months: 1,
        label: "This month to date",
        comparedTo: "the same days last month",
      };
    case "last_month":
      return {
        current: toDate(y, month - 1, month - 1, 1, 1, true),
        previous: toDate(y, month - 2, month - 2, 1, 1, true),
        months: 1,
        label: "Last month",
        comparedTo: "the month before",
      };
    case "this_quarter": {
      const q = month - (month % 3);
      return {
        current: { from: iso(y, q, 1), to: today },
        previous: toDate(y, month - 3, q - 3, d, 3, false),
        months: 3,
        label: "This quarter to date",
        comparedTo: "the same days last quarter",
      };
    }
    case "this_year":
      return {
        current: { from: iso(y, 0, 1), to: today },
        previous: toDate(y - 1, month, 0, d, 12, false),
        months: 12,
        label: "This year to date",
        comparedTo: "the same days last year",
      };
  }
}

/** The first days of the six months ending with today's month, oldest first. */
export function trendMonths(today: string, count = 6): string[] {
  const [y, m] = today.split("-").map(Number) as [number, number];
  return Array.from({ length: count }, (_, i) => iso(y, m - 1 - (count - 1 - i), 1).slice(0, 7));
}

export function changePct(current: number, previous: number): number | null {
  if (previous === 0) return null;
  return Math.round(((current - previous) / previous) * 1000) / 10;
}
