// A small CSV reader for order imports: commas, double-quoted fields ("" is a
// quote inside one), and \n or \r\n line endings. Enough for a spreadsheet
// export; anything stranger is refused with a clear message.

export const IMPORT_COLUMNS = ["order_date", "customer_email", "product", "quantity"] as const;
export const MAX_IMPORT_ROWS = 1000;
/** The CSV travels inside the tool call, through the model's context, so it stays small. */
export const MAX_IMPORT_CHARS = 100_000;

export type CsvRow = { row_no: number; fields: string[] };

export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"' && field === "") quoted = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += c;
  }
  if (quoted) throw new Error("A quoted field is never closed.");
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  // Blank lines carry nothing.
  return rows.filter((r) => !(r.length === 1 && r[0]!.trim() === ""));
}

/** Checks the header and the size, and numbers the data rows from 1. */
export function readImport(text: string): { rows: CsvRow[] } | { problem: string } {
  if (text.length > MAX_IMPORT_CHARS) {
    return { problem: `The CSV is ${text.length} characters; the limit is ${MAX_IMPORT_CHARS}. Split it into smaller imports.` };
  }
  let table: string[][];
  try {
    table = parseCsv(text);
  } catch (error) {
    return { problem: `The CSV could not be read: ${(error as Error).message}` };
  }
  const header = (table[0] ?? []).map((h) => h.trim().toLowerCase());
  if (header.join(",") !== IMPORT_COLUMNS.join(",")) {
    return { problem: `The first line must be the header ${IMPORT_COLUMNS.join(",")} (in that order). It was: ${header.join(",").slice(0, 120) || "empty"}.` };
  }
  const rows = table.slice(1).map((fields, i) => ({ row_no: i + 1, fields }));
  if (rows.length === 0) return { problem: "The CSV has a header but no rows." };
  if (rows.length > MAX_IMPORT_ROWS) return { problem: `The CSV has ${rows.length} rows; the limit is ${MAX_IMPORT_ROWS} per import. Split it.` };
  return { rows };
}
