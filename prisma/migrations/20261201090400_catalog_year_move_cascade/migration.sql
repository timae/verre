-- Catalogue import (build plan § 2.5; contract v1 § 5.1, a year's `wine`): a year moved to
-- another wine carries the bottles and the saves that name it. The two composite keys
-- (vintage_id, product_id) → wine_vintages (id, product_id) gain ON UPDATE CASCADE, so the
-- move's one UPDATE of `wine_vintages.product_id` rewrites their `product_id` in the same
-- statement. ON DELETE stays NO ACTION and neither is DEFERRABLE (the FK pin,
-- scripts/check-catalog-inbound-fks.mjs, allows the cascade on exactly these two keys).
-- A key into the catalogue: announced to the catalogue-maintenance side. Cascaded rows are
-- not journalled (bottles and saves are not catalogue entries); the move itself is a year
-- `update`, and a year moves only between shared wines (the guard, 20261201090300).
-- Re-adding a key validates every row under SHARE ROW EXCLUSIVE on both tables (milliseconds
-- at today's size); lock_timeout bounds only the wait.
BEGIN;
SET LOCAL lock_timeout = '5s';
-- The catalogue gate EXCLUSIVE, before any table lock: every app writer of the catalogue, a
-- bottle's link or copied details, or a save takes it SHARED first (release 1), so no writer
-- holds a row lock this DDL waits on while it waits for a table this DDL holds (a mint between
-- its vintage and its bottle would otherwise deadlock with it). App writes get the gate's
-- bounded 503 for these milliseconds. Not a schema object: the fingerprint is unchanged.
SELECT pg_advisory_xact_lock(1986224500, 1);

ALTER TABLE "wines"
  DROP CONSTRAINT "wines_vintage_id_product_id_fkey",
  ADD CONSTRAINT "wines_vintage_id_product_id_fkey" FOREIGN KEY ("vintage_id", "product_id")
    REFERENCES "wine_vintages"("id", "product_id") ON DELETE NO ACTION ON UPDATE CASCADE;

ALTER TABLE "bookmarks"
  DROP CONSTRAINT "bookmarks_vintage_id_product_id_fkey",
  ADD CONSTRAINT "bookmarks_vintage_id_product_id_fkey" FOREIGN KEY ("vintage_id", "product_id")
    REFERENCES "wine_vintages"("id", "product_id") ON DELETE NO ACTION ON UPDATE CASCADE;

COMMIT;
