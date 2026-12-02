-- An open alcohol report settles on ANY change of its year's alcohol to a different value, whoever
-- writes it (asked by the catalog-maintenance side 2026-12-02, ruled for any writer: a delivery
-- through the import, our staff or a curator; agreed by that side). Until now the trigger
-- `wine_vintages_abv_settles_report` (20261128120000) fired only when abv went from NULL to a value.
-- Since the report writer accepts a report only while the year's abv is NULL, an open report on a
-- year that holds a value comes from the named race of 20261128120000 (the report's insert saw NULL,
-- the delivery's trigger did not see the report): the next change of that value now settles it.
--
--   settles:          NULL → a value (as before); a value → a DIFFERENT value. The comparison is
--                     numeric (DECIMAL: 12.5 and 12.50 are the same value).
--   does not settle:  the same value written again (the data side closes the report with `close`,
--                     resolution 'not-taken'); a value cleared to NULL.
--
-- Only the trigger's WHEN changes: the function (catalog_abv_report_settle, as replaced in
-- 20261201090000: resolved_at = now(), resolution = 'value-set', resolved_by NULL) stays, and so do
-- AFTER UPDATE OF abv, per row. The planner's mirror is lib/catalogImport/plan.ts (`settles`).
-- CREATE OR REPLACE TRIGGER (PG 14+) takes SHARE ROW EXCLUSIVE on wine_vintages, not the ACCESS
-- EXCLUSIVE a DROP would: reads go on. A trigger on a catalogue table: the schema fingerprint (sf1)
-- MOVES, announced with the commit. No data change on apply.
-- ON FAILURE (P3009) nothing applied: clear the cause, then
--   npx prisma migrate resolve --rolled-back 20261202090000_catalog_abv_settle_any_change
--   npx prisma migrate deploy
BEGIN;
SET LOCAL lock_timeout = '5s';
-- The catalogue gate EXCLUSIVE, before any table lock: every app writer of the catalogue, a
-- bottle's link or copied details, or a save takes it SHARED first, so no writer holds a row lock
-- this DDL waits on while it waits for a table this DDL holds. App writes get the gate's bounded
-- 503 for these milliseconds. Not a schema object.
SELECT pg_advisory_xact_lock(1986224500, 1);

CREATE OR REPLACE TRIGGER "wine_vintages_abv_settles_report"
  AFTER UPDATE OF "abv" ON "wine_vintages"
  FOR EACH ROW
  WHEN (OLD."abv" IS DISTINCT FROM NEW."abv" AND NEW."abv" IS NOT NULL)
  EXECUTE FUNCTION public.catalog_abv_report_settle();

COMMIT;
