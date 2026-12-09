// DataTable: rows and columns, with optional row selection. Columns say how to
// render a cell and whether it is a number (right-aligned, tabular figures).
import type { ReactNode } from "react";

export interface Column<Row> {
  key: string;
  header: string;
  numeric?: boolean;
  cell: (row: Row) => ReactNode;
}

export interface DataTableProps<Row> {
  columns: Column<Row>[];
  rows: Row[];
  rowKey: (row: Row) => string;
  /** Screen-reader caption, for example how to open a row. */
  caption?: string;
  onSelect?: (row: Row) => void;
  selectedKey?: string | null;
  empty?: string;
}

export function DataTable<Row>({ columns, rows, rowKey, caption, onSelect, selectedKey, empty = "Nothing to show." }: DataTableProps<Row>) {
  if (rows.length === 0) return <p className="muted">{empty}</p>;
  return (
    <table>
      {caption && <caption className="sr-only">{caption}</caption>}
      <thead>
        <tr>
          {columns.map((c) => (
            <th key={c.key} scope="col" className={c.numeric ? "num" : undefined}>{c.header}</th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => {
          const key = rowKey(row);
          const selectable = Boolean(onSelect);
          return (
            <tr
              key={key}
              className={selectable ? `clickable${selectedKey === key ? " selected" : ""}` : undefined}
              tabIndex={selectable ? 0 : undefined}
              onClick={selectable ? () => onSelect!(row) : undefined}
              onKeyDown={selectable ? (e) => (e.key === "Enter" || e.key === " ") && onSelect!(row) : undefined}
            >
              {columns.map((c) => (
                <td key={c.key} className={c.numeric ? "num" : undefined}>{c.cell(row)}</td>
              ))}
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
