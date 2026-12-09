/**
 * describe_schema reads the live catalog, so the answer always matches the
 * database the migrations built, and adds a one-line purpose per table that
 * the catalog cannot know.
 */
import type { Queryable } from "./db";

export const SALES_TABLES = {
  customers: "One row per customer company. Its name, email and city are stored here once (3NF).",
  categories: "Product categories, so a category is named once and can exist before it has products.",
  products: "The catalog. Each product points to one category and has today's list price.",
  orders: "One row per order: who ordered and when. Points to the customer.",
  order_items: "One row per product on an order, with the quantity and the price actually charged (a copy kept on purpose).",
} as const;

export interface TableDescription {
  table: string;
  purpose: string;
  columns: { name: string; type: string; nullable: boolean }[];
  primaryKey: string;
  foreignKeys: string[];
  uniqueKeys: string[];
  checks: string[];
}

const COLUMNS_SQL = `
  SELECT table_name, column_name, data_type, is_nullable = 'YES' AS nullable
  FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = ANY($1::text[])
  ORDER BY table_name, ordinal_position`;

const CONSTRAINTS_SQL = `
  SELECT cls.relname AS table_name, con.contype AS kind, pg_get_constraintdef(con.oid) AS definition
  FROM pg_constraint con
  JOIN pg_class cls ON cls.oid = con.conrelid
  JOIN pg_namespace ns ON ns.oid = cls.relnamespace
  WHERE ns.nspname = 'public' AND cls.relname = ANY($1::text[])
  ORDER BY cls.relname, con.contype, con.conname`;

export async function describeSchema(db: Queryable): Promise<TableDescription[]> {
  const names = Object.keys(SALES_TABLES);
  const [columns, constraints] = await Promise.all([
    db.query<{ table_name: string; column_name: string; data_type: string; nullable: boolean }>(COLUMNS_SQL, [names]),
    db.query<{ table_name: string; kind: string; definition: string }>(CONSTRAINTS_SQL, [names]),
  ]);
  return names.map((table) => {
    const own = constraints.rows.filter((row) => row.table_name === table);
    const pick = (kind: string) => own.filter((row) => row.kind === kind).map((row) => row.definition);
    return {
      table,
      purpose: SALES_TABLES[table as keyof typeof SALES_TABLES],
      columns: columns.rows
        .filter((row) => row.table_name === table)
        .map((row) => ({ name: row.column_name, type: row.data_type, nullable: row.nullable })),
      primaryKey: pick("p")[0] ?? "",
      foreignKeys: pick("f"),
      uniqueKeys: pick("u"),
      checks: pick("c"),
    };
  });
}
