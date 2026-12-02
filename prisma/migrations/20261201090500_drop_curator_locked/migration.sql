-- Catalogue import (build plan § 2.6): `curator_locked` leaves the three catalogue tables.
-- 🔒 DESTRUCTIVE, confirmed (catalogue import rulings, 2026-11-30): contract v1 has no field
-- locks (a delivery names exactly the fields it sets), and nothing reads or writes the column.
-- Release precheck (plan § 13 step 2): empty ({}) in every row of all three tables, and a
-- verified export of (id, curator_locked) kept outside the repo; non-empty → stop. The DO
-- block below is the belt: a skipped precheck fails the deploy instead of dropping a value.
-- Metadata-only drops (no rewrite); ACCESS EXCLUSIVE for milliseconds, lock_timeout bounds
-- the wait. Changes the schema fingerprint (sf1): announced with the release.
BEGIN;
SET LOCAL lock_timeout = '5s';
-- The catalogue gate EXCLUSIVE, before any table lock: every app writer of the catalogue, a
-- bottle's link or copied details, or a save takes it SHARED first (release 1), so no writer
-- holds a row lock this DDL waits on while it waits for a table this DDL holds (a mint between
-- its vintage and its bottle would otherwise deadlock with it). App writes get the gate's
-- bounded 503 for these milliseconds. Not a schema object: the fingerprint is unchanged.
SELECT pg_advisory_xact_lock(1986224500, 1);

-- Writes excluded BEFORE the belt checks, so nothing can land between the check and the drop.
LOCK TABLE public.producers, public.wine_products, public.wine_vintages IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.producers WHERE cardinality(curator_locked) > 0)
     OR EXISTS (SELECT 1 FROM public.wine_products WHERE cardinality(curator_locked) > 0)
     OR EXISTS (SELECT 1 FROM public.wine_vintages WHERE cardinality(curator_locked) > 0) THEN
    RAISE EXCEPTION 'curator_locked holds values: export (id, curator_locked) and stop (catalogue import build plan § 13 step 2)';
  END IF;
END $$;

ALTER TABLE "producers" DROP COLUMN "curator_locked";
ALTER TABLE "wine_products" DROP COLUMN "curator_locked";
ALTER TABLE "wine_vintages" DROP COLUMN "curator_locked";

COMMIT;
