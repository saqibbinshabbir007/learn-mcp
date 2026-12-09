// Bulk order imports (step 12). The tool records an import and queues its
// rows; the consumer turns each row into an order. All SQL for both is here.
import { z } from "zod";
import { PlanCode } from "../billing/plans";
import type { Queryable } from "../sales/db";
import { IMPORT_COLUMNS, type CsvRow } from "./csv";

export const ROWS_PER_MESSAGE = 50;

/** One queue message: up to 50 rows of one import, with the tenant envelope of the request that started it. */
export const ImportMessage = z.object({
  envelope: z.object({ orgId: z.string().min(1).max(64), userId: z.string().min(1).max(64), requestId: z.string().min(1).max(64) }),
  import_id: z.string().uuid(),
  rows: z.array(z.object({ row_no: z.number().int().min(1).max(1000), fields: z.array(z.string().max(1000)).max(20) })).min(1).max(ROWS_PER_MESSAGE),
  /** The company's plan when the import started (step 20); the rows stop if the company drops below it. */
  plan: PlanCode.optional(),
});
export type ImportMessage = z.infer<typeof ImportMessage>;

export const IMPORT_SQL = {
  INSERT_IMPORT_SQL: `
    INSERT INTO imports (org_id, started_by, total_rows) VALUES ($1, $2, $3)
    RETURNING import_id::text AS import_id`,
  GET_IMPORT_SQL: `
    SELECT import_id::text AS import_id, started_by, status, total_rows, refused_reason,
           to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at,
           to_char(finished_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS finished_at
    FROM imports WHERE org_id = $1 AND import_id = $2::uuid`,
  RECENT_IMPORTS_SQL: `
    SELECT import_id::text AS import_id FROM imports
    WHERE org_id = $1 AND started_by = $2 ORDER BY created_at DESC LIMIT 1`,
  ROWS_DONE_SQL: `
    SELECT row_no FROM import_rows WHERE org_id = $1 AND import_id = $2::uuid AND row_no = ANY($3::int[])`,
  // ON CONFLICT: a message delivered twice records each row once.
  RECORD_ROW_SQL: `
    INSERT INTO import_rows (org_id, import_id, row_no, status, order_no, error)
    VALUES ($1, $2::uuid, $3, $4, $5, $6)
    ON CONFLICT (org_id, import_id, row_no) DO NOTHING`,
  COUNTS_SQL: `
    SELECT count(*) FILTER (WHERE status = 'done')::int AS done, count(*) FILTER (WHERE status = 'failed')::int AS failed
    FROM import_rows WHERE org_id = $1 AND import_id = $2::uuid`,
  FAILURES_SQL: `
    SELECT row_no, error FROM import_rows
    WHERE org_id = $1 AND import_id = $2::uuid AND status = 'failed' ORDER BY row_no LIMIT $3`,
  FAILURE_REASONS_SQL: `
    SELECT split_part(error, ':', 1) AS reason, count(*)::int AS rows FROM import_rows
    WHERE org_id = $1 AND import_id = $2::uuid AND status = 'failed' GROUP BY 1 ORDER BY 2 DESC LIMIT 5`,
  FINISH_IF_COMPLETE_SQL: `
    UPDATE imports SET status = 'finished', finished_at = now()
    WHERE org_id = $1 AND import_id = $2::uuid AND status = 'running'
      AND (SELECT count(*) FROM import_rows r WHERE r.org_id = $1 AND r.import_id = $2::uuid) >= total_rows`,
  REFUSE_SQL: `
    UPDATE imports SET status = 'refused', refused_reason = $3, finished_at = now()
    WHERE org_id = $1 AND import_id = $2::uuid AND status = 'running'`,
} as const;

export type ImportRow = {
  import_id: string;
  started_by: string;
  status: "running" | "finished" | "refused";
  total_rows: number;
  refused_reason: string | null;
  created_at: string;
  finished_at: string | null;
};

export async function getImport(db: Queryable, orgId: string, importId: string): Promise<ImportRow | undefined> {
  return (await db.query<ImportRow>(IMPORT_SQL.GET_IMPORT_SQL, [orgId, importId])).rows[0];
}

export async function recordRow(
  db: Queryable,
  orgId: string,
  importId: string,
  row: { row_no: number; status: "done" | "failed"; order_no?: string; error?: string },
): Promise<void> {
  await db.query(IMPORT_SQL.RECORD_ROW_SQL, [orgId, importId, row.row_no, row.status, row.order_no ?? null, row.error?.slice(0, 300) ?? null]);
}

export async function finishIfComplete(db: Queryable, orgId: string, importId: string): Promise<void> {
  await db.query(IMPORT_SQL.FINISH_IF_COMPLETE_SQL, [orgId, importId]);
}

const RowFields = z.object({
  order_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((v) => !Number.isNaN(Date.parse(v))),
  customer_email: z.string().trim().email().max(254),
  product: z.string().trim().min(1).max(200),
  quantity: z.coerce.number().int().min(1).max(10_000),
});
export type RowFields = z.infer<typeof RowFields>;

/**
 * Checks one CSV row before anything is written. The reason starts with a
 * short label before a colon, so the status tool can group failures by it.
 */
export function checkRow(row: CsvRow): { ok: true; fields: RowFields } | { ok: false; error: string } {
  if (row.fields.length !== IMPORT_COLUMNS.length) {
    return { ok: false, error: `Wrong number of columns: expected ${IMPORT_COLUMNS.length}, found ${row.fields.length}` };
  }
  const named = Object.fromEntries(IMPORT_COLUMNS.map((name, i) => [name, row.fields[i]!.trim()]));
  const parsed = RowFields.safeParse(named);
  if (parsed.success) return { ok: true, fields: parsed.data };
  const column = String(parsed.error.issues[0]?.path[0] ?? "row");
  const hint: Record<string, string> = {
    order_date: "use YYYY-MM-DD",
    customer_email: "not a valid email",
    product: "empty",
    quantity: "a whole number from 1 to 10000",
  };
  return { ok: false, error: `Bad ${column}: ${JSON.stringify(named[column] ?? "").slice(0, 60)} (${hint[column] ?? "invalid"})` };
}
