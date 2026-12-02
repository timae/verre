-- Catalogue import (contract v1 § 5.5, § 7.3; build plan § 2.1): how an alcohol report was
-- closed, and the guard that makes every change of an exported report field one the change
-- journal can represent (open, close, delete). BEFORE the journal (20261201090300), so this
-- backfill is not journalled.
--
--   resolution: 'value-set' (the year got its alcohol: the settle trigger), 'not-taken' (the
--               data side's `close`), 'staff' (closed by hand on our side), 'unknown' (closed
--               before this release: the backfill). NULL while open, and only then.
--   note:       the data side's close reason (≤ 255), or a hand note (never on the pull).
--
-- The settle function (20261128120000) now also sets resolution = 'value-set'. Its trigger is
-- unchanged. This function is part of the catalogue-maintenance side's schema fingerprint
-- (sf1, contract appendix A): announced.
BEGIN;
SET LOCAL lock_timeout = '5s';
-- The catalogue gate EXCLUSIVE, before any table lock: every app writer of the catalogue, a
-- bottle's link or copied details, or a save takes it SHARED first (release 1), so no writer
-- holds a row lock this DDL waits on while it waits for a table this DDL holds (a mint between
-- its vintage and its bottle would otherwise deadlock with it). App writes get the gate's
-- bounded 503 for these milliseconds. Not a schema object: the fingerprint is unchanged.
SELECT pg_advisory_xact_lock(1986224500, 1);

ALTER TABLE "catalog_review_items"
  ADD COLUMN "resolution" VARCHAR(16),
  ADD COLUMN "note" VARCHAR(255);

UPDATE "catalog_review_items" SET "resolution" = 'unknown' WHERE "resolved_at" IS NOT NULL;

ALTER TABLE "catalog_review_items"
  ADD CONSTRAINT "catalog_review_items_resolution_check"
    CHECK ("resolution" IS NULL OR "resolution" IN ('value-set', 'not-taken', 'staff', 'unknown')),
  ADD CONSTRAINT "catalog_review_items_resolution_pair_check"
    CHECK (("resolved_at" IS NULL) = ("resolution" IS NULL));

CREATE OR REPLACE FUNCTION public.catalog_abv_report_settle() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public
AS $$
BEGIN
  UPDATE public.catalog_review_items
     SET resolved_at = now(), resolution = 'value-set'
   WHERE entity_id = NEW.id AND reason = 'user-abv' AND resolved_at IS NULL;
  RETURN NULL;
END
$$;

-- 🔒 The report guard (build plan § 2.1). For a row that IS or BECOMES an alcohol report
-- (reason 'user-abv'):
--   • a new report starts OPEN: resolved_at, resolution and note NULL, on a SHARED year (the
--     pull exports every alcohol report: one on a year private to one user would leak it);
--   • id, entity_type, entity_id, reason, abv and created_at never change (a close included);
--   • the only transition of the exported fields is open → closed, which sets resolved_at and
--     resolution together (the pair CHECK) and may set the note; an open report's note stays
--     NULL;
--   • once closed, resolved_at, resolution and note never change, and nothing reopens it;
--   • reported_by / resolved_by stay writable (bookkeeping: the FK's SET NULL, a hand fix).
-- So every change of an exported report field is an open, a close or a delete.
CREATE FUNCTION public.catalog_report_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.reason = 'user-abv' AND (NEW.resolved_at IS NOT NULL OR NEW.resolution IS NOT NULL OR NEW.note IS NOT NULL) THEN
      RAISE EXCEPTION 'an alcohol report starts open' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.reason = 'user-abv' AND NOT EXISTS (
      SELECT 1 FROM public.wine_vintages v JOIN public.wine_products p ON p.id = v.product_id
       WHERE v.id = NEW.entity_id AND p.scope = 'shared') THEN
      RAISE EXCEPTION 'an alcohol report is on a shared year' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.reason <> 'user-abv' AND NEW.reason <> 'user-abv' THEN
    RETURN NEW;
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.entity_type IS DISTINCT FROM OLD.entity_type
     OR NEW.entity_id IS DISTINCT FROM OLD.entity_id OR NEW.reason IS DISTINCT FROM OLD.reason
     OR NEW.abv IS DISTINCT FROM OLD.abv OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'an alcohol report''s id, year, reason, value and creation time never change' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.resolved_at IS NOT NULL THEN
    IF NEW.resolved_at IS DISTINCT FROM OLD.resolved_at OR NEW.resolution IS DISTINCT FROM OLD.resolution
       OR NEW.note IS DISTINCT FROM OLD.note THEN
      RAISE EXCEPTION 'a closed alcohol report never changes and never reopens' USING ERRCODE = 'check_violation';
    END IF;
  ELSIF NEW.resolved_at IS NULL AND NEW.note IS NOT NULL THEN
    RAISE EXCEPTION 'an open alcohol report has no note' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER "catalog_review_items_report_guard"
  BEFORE INSERT OR UPDATE ON "catalog_review_items"
  FOR EACH ROW EXECUTE FUNCTION public.catalog_report_guard();

COMMIT;
