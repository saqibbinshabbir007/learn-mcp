-- Step 14: sales report runs become MCP tasks. A run now covers a date range
-- (a range longer than a year asks the user to confirm first), can wait for
-- that answer, and can be cancelled.

ALTER TABLE sales_reports ADD COLUMN period_from date;
ALTER TABLE sales_reports ADD COLUMN period_to date;
UPDATE sales_reports SET period_from = make_date(year, 1, 1), period_to = make_date(year, 12, 31) WHERE period_from IS NULL;
ALTER TABLE sales_reports ALTER COLUMN period_from SET NOT NULL;
ALTER TABLE sales_reports ALTER COLUMN period_to SET NOT NULL;
-- Steps 11 to 13 share this Neon branch (the Hyperdrive limit) and still insert
-- only a year. A BEFORE INSERT trigger fills the period from the year, so their
-- inserts keep working; NOT NULL is checked after the trigger runs.
CREATE FUNCTION sales_reports_default_period() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.period_from := coalesce(NEW.period_from, make_date(NEW.year, 1, 1));
  NEW.period_to := coalesce(NEW.period_to, make_date(NEW.year, 12, 31));
  RETURN NEW;
END;
$$;
CREATE TRIGGER sales_reports_default_period BEFORE INSERT ON sales_reports FOR EACH ROW EXECUTE FUNCTION sales_reports_default_period();
ALTER TABLE sales_reports ADD CONSTRAINT sales_reports_period CHECK (period_to >= period_from AND period_to - period_from <= 3660);

-- The question the run is waiting on, while status is awaiting_confirmation:
-- { "key": ..., "message": ..., "orders": ... }. The key is never reused.
ALTER TABLE sales_reports ADD COLUMN pending_input jsonb;

ALTER TABLE sales_reports DROP CONSTRAINT sales_reports_status_check;
ALTER TABLE sales_reports ADD CONSTRAINT sales_reports_status_check CHECK (
  status IN ('running', 'awaiting_confirmation', 'awaiting_approval', 'published', 'refused', 'expired', 'failed', 'cancelled')
);

-- When the run last changed, for the task's lastUpdatedAt. Kept by a trigger,
-- so no UPDATE statement can forget it.
ALTER TABLE sales_reports ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();
CREATE FUNCTION sales_reports_touch() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;
CREATE TRIGGER sales_reports_touch BEFORE UPDATE ON sales_reports FOR EACH ROW EXECUTE FUNCTION sales_reports_touch();
