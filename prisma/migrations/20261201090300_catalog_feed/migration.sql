-- Catalogue import (contract v1 § 1.8, § 7.1; build plan § 2.4): the change journal.
--
-- 🔒 Every change of an exported catalogue fact is journalled in the transaction that makes it,
-- whoever makes it (a delivery, a user's mint, our staff, a migration, a hand fix), by
-- statement-level triggers with transition tables. They write `catalog_feed_pending`; a DEFERRED
-- constraint trigger numbers the transaction's entries at COMMIT under the one counter row, so a
-- snapshot that sees number k sees every number below k, and a rolled-back transaction leaves no
-- gap. 🔒 Writers commit at READ COMMITTED (the numbering refuses anything above it) and never
-- `SET CONSTRAINTS ALL IMMEDIATE` (it would number early and hold the counter longer; name the
-- lead triggers instead). No key into the catalogue anywhere here.
--
--   catalog_feed           the journal: n, the entity (wire vocabulary), op, origin
--   catalog_feed_counter   ONE row: the last number given out; pruned_below (nothing pruned in v1)
--   catalog_feed_pending   this transaction's entries before COMMIT (deleted by the numbering)
--   catalog_entity_last    an entity's latest number, kept forever: its `lastChange`
--   catalog_purged         every purged id with the number of its `delete` (0 = before the
--                          journal); never deleted
--
-- What is journalled (only shared wines and their years; producers all):
--   producers / wine_products / wine_vintages: INSERT → create; DELETE → delete (+ purged);
--     UPDATE of an exported field → merge (into linked, or a new pointer), unmerge (out of
--     linked), retire (into rejected), unretire (out of rejected), else update. A year whose
--     `product_id` changes (a move) is a year update.
--   product_producers: a change of (product_id, producer_id, role) → update of each shared wine
--     on the old and the new row. product_eans: a change of (ean, product_id) → update of both
--     owners; first_seen / last_seen ignored.
--   catalog_review_items (reason user-abv): INSERT → open; open → closed → close; DELETE →
--     delete (+ purged, type report).
--   Bookkeeping-only changes (added_by, curated_by, created_at, the search docs, the bottles
--   and saves a year move cascades to) journal nothing, and `updated_at` moves only with an
--   exported field (the per-table before-update functions below).
-- TRUNCATE of the six tables raises. A primary key never changes, a wine's scope never
-- changes, and a year moves only between shared wines (so export membership is stable).
--
-- These functions and triggers are part of the catalogue-maintenance side's schema
-- fingerprint (sf1, contract appendix A): announced, and any later edit of them is an
-- announced change.
BEGIN;
SET LOCAL lock_timeout = '5s';
-- The catalogue gate EXCLUSIVE, before any table lock: every app writer of the catalogue, a
-- bottle's link or copied details, or a save takes it SHARED first (release 1), so no writer
-- holds a row lock this DDL waits on while it waits for a table this DDL holds (a mint between
-- its vintage and its bottle would otherwise deadlock with it). App writes get the gate's
-- bounded 503 for these milliseconds. Not a schema object: the fingerprint is unchanged.
SELECT pg_advisory_xact_lock(1986224500, 1);

-- ── The tables ─────────────────────────────────────────────────────────────

CREATE TABLE "catalog_feed" (
    "n" BIGINT NOT NULL,
    "entity_type" VARCHAR(8) NOT NULL,
    "entity_id" VARCHAR(21) NOT NULL,
    "op" VARCHAR(16) NOT NULL,
    "origin_kind" VARCHAR(8) NOT NULL,
    "origin_actor" VARCHAR(8),
    "origin_session" VARCHAR(64),
    "origin_batch" INTEGER,
    "origin_pos" INTEGER[],
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "catalog_feed_pkey" PRIMARY KEY ("n"),
    CONSTRAINT "catalog_feed_entity_type_check" CHECK ("entity_type" IN ('producer', 'wine', 'year', 'report')),
    CONSTRAINT "catalog_feed_op_check" CHECK ("op" IN ('create', 'update', 'merge', 'unmerge', 'retire', 'unretire', 'delete', 'open', 'close')),
    CONSTRAINT "catalog_feed_origin_check" CHECK ("origin_kind" IN ('import', 'app', 'other')
      AND ("origin_actor" IS NULL OR ("origin_kind" = 'app' AND "origin_actor" IN ('user', 'staff'))))
);
CREATE INDEX "catalog_feed_entity_type_entity_id_n_idx" ON "catalog_feed"("entity_type", "entity_id", "n");

CREATE TABLE "catalog_feed_counter" (
    "one" BOOLEAN NOT NULL DEFAULT true,
    "n" BIGINT NOT NULL,
    "pruned_below" BIGINT NOT NULL DEFAULT 0,

    CONSTRAINT "catalog_feed_counter_pkey" PRIMARY KEY ("one"),
    CONSTRAINT "catalog_feed_counter_one_check" CHECK ("one")
);
INSERT INTO "catalog_feed_counter" ("one", "n", "pruned_below") VALUES (true, 0, 0);

CREATE TABLE "catalog_feed_pending" (
    "seq" BIGSERIAL NOT NULL,
    "txid" xid8 NOT NULL DEFAULT pg_current_xact_id(),
    "entity_type" VARCHAR(8) NOT NULL,
    "entity_id" VARCHAR(21) NOT NULL,
    "op" VARCHAR(16) NOT NULL,
    "origin_kind" VARCHAR(8) NOT NULL,
    "origin_actor" VARCHAR(8),
    "origin_session" VARCHAR(64),
    "origin_batch" INTEGER,
    "origin_pos" INTEGER[],

    CONSTRAINT "catalog_feed_pending_pkey" PRIMARY KEY ("seq")
);
CREATE INDEX "catalog_feed_pending_txid_seq_idx" ON "catalog_feed_pending"("txid", "seq");

CREATE TABLE "catalog_entity_last" (
    "entity_type" VARCHAR(8) NOT NULL,
    "entity_id" VARCHAR(21) NOT NULL,
    "n" BIGINT NOT NULL,

    CONSTRAINT "catalog_entity_last_pkey" PRIMARY KEY ("entity_type", "entity_id")
);

CREATE TABLE "catalog_purged" (
    "entity_type" VARCHAR(8) NOT NULL,
    "entity_id" VARCHAR(21) NOT NULL,
    "n" BIGINT NOT NULL DEFAULT 0,
    "purged_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "catalog_purged_pkey" PRIMARY KEY ("entity_type", "entity_id")
);
CREATE TRIGGER "catalog_purged_no_delete" BEFORE DELETE ON "catalog_purged"
  FOR EACH ROW EXECUTE FUNCTION audit_reject_mutation();
CREATE TRIGGER "catalog_purged_no_truncate" BEFORE TRUNCATE ON "catalog_purged"
  FOR EACH STATEMENT EXECUTE FUNCTION audit_reject_mutation();
-- The journal itself is append-only: the numbering only INSERTs, and a reader's cursor must
-- never skip an entry that was rewritten or removed (v1 prunes nothing; a future prune is
-- its own migration, with `pruned_below`).
CREATE TRIGGER "catalog_feed_no_change" BEFORE UPDATE OR DELETE ON "catalog_feed"
  FOR EACH ROW EXECUTE FUNCTION audit_reject_mutation();
CREATE TRIGGER "catalog_feed_no_truncate" BEFORE TRUNCATE ON "catalog_feed"
  FOR EACH STATEMENT EXECUTE FUNCTION audit_reject_mutation();

-- ── Writing pending entries ────────────────────────────────────────────────

-- The lifecycle op of an entity row's UPDATE (only when an exported field changed).
CREATE FUNCTION public.catalog_feed_op(o_status text, o_links text, n_status text, n_links text) RETURNS text
  LANGUAGE sql IMMUTABLE
  SET search_path = pg_catalog, public
AS $$
  SELECT CASE
    WHEN n_status = 'linked' AND (o_status <> 'linked' OR o_links IS DISTINCT FROM n_links) THEN 'merge'
    WHEN o_status = 'linked' AND n_status <> 'linked' THEN 'unmerge'
    WHEN n_status = 'rejected' AND o_status <> 'rejected' THEN 'retire'
    WHEN o_status = 'rejected' AND n_status <> 'rejected' THEN 'unretire'
    ELSE 'update' END
$$;

-- Pending entries for (ids, ops) of one type, in that order, with the transaction's origin:
-- `verre.catalog_origin` (lib/catalogLock.ts markOrigin; the import sets its own), unset or
-- empty = `other`. An import's positions: `posBy["<type>:<id>"]`, else `pos`; a change made
-- inside another trigger (the alcohol settle) is DERIVED: `{}`.
CREATE FUNCTION public.catalog_feed_add(p_type text, p_ids text[], p_ops text[]) RETURNS void
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public
AS $$
DECLARE
  raw text := current_setting('verre.catalog_origin', true);
  o jsonb;
  k text;
  derived boolean := pg_trigger_depth() > 1;
BEGIN
  IF p_ids IS NULL OR cardinality(p_ids) = 0 THEN RETURN; END IF;
  o := CASE WHEN raw IS NULL OR raw = '' THEN NULL ELSE raw::jsonb END;
  k := CASE WHEN o ->> 'kind' IN ('import', 'app') THEN o ->> 'kind' ELSE 'other' END;
  INSERT INTO public.catalog_feed_pending (entity_type, entity_id, op, origin_kind, origin_actor, origin_session, origin_batch, origin_pos)
  SELECT p_type, x.id, x.op, k,
         CASE WHEN k = 'app' THEN o ->> 'actor' END,
         CASE WHEN k = 'import' THEN o ->> 'session' END,
         CASE WHEN k = 'import' THEN (o ->> 'batch')::int END,
         CASE WHEN k <> 'import' THEN NULL
              WHEN derived THEN '{}'::int[]
              WHEN jsonb_typeof(o -> 'posBy' -> (p_type || ':' || x.id)) = 'array'
                THEN ARRAY(SELECT e::int FROM jsonb_array_elements_text(o -> 'posBy' -> (p_type || ':' || x.id)) e)
              WHEN jsonb_typeof(o -> 'pos') = 'array'
                THEN ARRAY(SELECT e::int FROM jsonb_array_elements_text(o -> 'pos') e)
              ELSE '{}'::int[] END
    FROM unnest(p_ids, p_ops) WITH ORDINALITY AS x(id, op, ord)
   ORDER BY x.ord;
END
$$;

CREATE FUNCTION public.catalog_feed_producers() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public
AS $$
DECLARE ids text[]; ops text[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT array_agg(n.id::text ORDER BY n.id), array_agg('create'::text ORDER BY n.id) INTO ids, ops FROM new_rows n;
  ELSIF TG_OP = 'DELETE' THEN
    SELECT array_agg(o.id::text ORDER BY o.id), array_agg('delete'::text ORDER BY o.id) INTO ids, ops FROM old_rows o;
    INSERT INTO catalog_purged (entity_type, entity_id) SELECT 'producer', o.id FROM old_rows o ON CONFLICT DO NOTHING;
  ELSE
    SELECT array_agg(n.id::text ORDER BY n.id), array_agg(catalog_feed_op(o.status, o.links_to, n.status, n.links_to) ORDER BY n.id) INTO ids, ops
      FROM old_rows o JOIN new_rows n ON n.id = o.id
     WHERE (o.name, o.country, o.region, o.website, o.status, o.links_to)
           IS DISTINCT FROM (n.name, n.country, n.region, n.website, n.status, n.links_to);
  END IF;
  PERFORM catalog_feed_add('producer', ids, ops);
  RETURN NULL;
END
$$;

CREATE FUNCTION public.catalog_feed_products() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public
AS $$
DECLARE ids text[]; ops text[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT array_agg(n.id::text ORDER BY n.id), array_agg('create'::text ORDER BY n.id) INTO ids, ops
      FROM new_rows n WHERE n.scope = 'shared';
  ELSIF TG_OP = 'DELETE' THEN
    SELECT array_agg(o.id::text ORDER BY o.id), array_agg('delete'::text ORDER BY o.id) INTO ids, ops
      FROM old_rows o WHERE o.scope = 'shared';
    INSERT INTO catalog_purged (entity_type, entity_id) SELECT 'wine', o.id FROM old_rows o WHERE o.scope = 'shared' ON CONFLICT DO NOTHING;
  ELSE
    SELECT array_agg(n.id::text ORDER BY n.id), array_agg(catalog_feed_op(o.status, o.links_to, n.status, n.links_to) ORDER BY n.id) INTO ids, ops
      FROM old_rows o JOIN new_rows n ON n.id = o.id
     WHERE n.scope = 'shared'
       AND (o.name, o.category, o.style, o.colour, o.sparkling, o.abv, o.grapes, o.region, o.country, o.description, o.vinification, o.status, o.links_to)
           IS DISTINCT FROM (n.name, n.category, n.style, n.colour, n.sparkling, n.abv, n.grapes, n.region, n.country, n.description, n.vinification, n.status, n.links_to);
  END IF;
  PERFORM catalog_feed_add('wine', ids, ops);
  RETURN NULL;
END
$$;

CREATE FUNCTION public.catalog_feed_vintages() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public
AS $$
DECLARE ids text[]; ops text[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT array_agg(n.id::text ORDER BY n.id), array_agg('create'::text ORDER BY n.id) INTO ids, ops
      FROM new_rows n JOIN wine_products p ON p.id = n.product_id WHERE p.scope = 'shared';
  ELSIF TG_OP = 'DELETE' THEN
    SELECT array_agg(o.id::text ORDER BY o.id), array_agg('delete'::text ORDER BY o.id) INTO ids, ops
      FROM old_rows o JOIN wine_products p ON p.id = o.product_id WHERE p.scope = 'shared';
    INSERT INTO catalog_purged (entity_type, entity_id)
    SELECT 'year', o.id FROM old_rows o JOIN wine_products p ON p.id = o.product_id WHERE p.scope = 'shared' ON CONFLICT DO NOTHING;
  ELSE
    SELECT array_agg(n.id::text ORDER BY n.id), array_agg(catalog_feed_op(o.status, o.links_to, n.status, n.links_to) ORDER BY n.id) INTO ids, ops
      FROM old_rows o JOIN new_rows n ON n.id = o.id JOIN wine_products p ON p.id = n.product_id
     WHERE p.scope = 'shared'
       AND (o.product_id, o.year, o.abv, o.grapes, o.grapes_override, o.status, o.links_to)
           IS DISTINCT FROM (n.product_id, n.year, n.abv, n.grapes, n.grapes_override, n.status, n.links_to);
  END IF;
  PERFORM catalog_feed_add('year', ids, ops);
  -- A deleted year takes its alcohol reports with it, whoever deletes it (the staff purge, a
  -- hand fix in SQL): a report whose year is gone never stays on the pull (contract § 7.1).
  -- Each is journalled as its own `delete` (+ purged) by the reports' trigger, after the
  -- year's. The year first, then its reports: the abv-settle trigger's lock order.
  IF TG_OP = 'DELETE' THEN
    DELETE FROM catalog_review_items r USING old_rows o
     WHERE r.reason = 'user-abv' AND r.entity_type = 'vintage' AND r.entity_id = o.id;
  END IF;
  RETURN NULL;
END
$$;

-- A wine's producer links and its EANs are part of the wine: a changed association row is an
-- update of each SHARED wine on its old and its new side (a deleted wine's rows go with it and
-- name no wine any more: its own `delete` stands).
CREATE FUNCTION public.catalog_feed_product_producers() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public
AS $$
DECLARE ids text[]; ops text[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT array_agg(c.pid ORDER BY c.pid), array_agg('update'::text ORDER BY c.pid) INTO ids, ops
      FROM (SELECT DISTINCT n.product_id::text AS pid FROM new_rows n) c JOIN wine_products p ON p.id = c.pid WHERE p.scope = 'shared';
  ELSIF TG_OP = 'DELETE' THEN
    SELECT array_agg(c.pid ORDER BY c.pid), array_agg('update'::text ORDER BY c.pid) INTO ids, ops
      FROM (SELECT DISTINCT o.product_id::text AS pid FROM old_rows o) c JOIN wine_products p ON p.id = c.pid WHERE p.scope = 'shared';
  ELSE
    SELECT array_agg(c.pid ORDER BY c.pid), array_agg('update'::text ORDER BY c.pid) INTO ids, ops
      FROM (SELECT DISTINCT d.product_id::text AS pid FROM (
              (SELECT o.product_id, o.producer_id, o.role FROM old_rows o EXCEPT ALL SELECT n.product_id, n.producer_id, n.role FROM new_rows n)
              UNION ALL
              (SELECT n.product_id, n.producer_id, n.role FROM new_rows n EXCEPT ALL SELECT o.product_id, o.producer_id, o.role FROM old_rows o)) d) c
      JOIN wine_products p ON p.id = c.pid WHERE p.scope = 'shared';
  END IF;
  PERFORM catalog_feed_add('wine', ids, ops);
  RETURN NULL;
END
$$;

CREATE FUNCTION public.catalog_feed_product_eans() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public
AS $$
DECLARE ids text[]; ops text[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT array_agg(c.pid ORDER BY c.pid), array_agg('update'::text ORDER BY c.pid) INTO ids, ops
      FROM (SELECT DISTINCT n.product_id::text AS pid FROM new_rows n) c JOIN wine_products p ON p.id = c.pid WHERE p.scope = 'shared';
  ELSIF TG_OP = 'DELETE' THEN
    SELECT array_agg(c.pid ORDER BY c.pid), array_agg('update'::text ORDER BY c.pid) INTO ids, ops
      FROM (SELECT DISTINCT o.product_id::text AS pid FROM old_rows o) c JOIN wine_products p ON p.id = c.pid WHERE p.scope = 'shared';
  ELSE
    SELECT array_agg(c.pid ORDER BY c.pid), array_agg('update'::text ORDER BY c.pid) INTO ids, ops
      FROM (SELECT DISTINCT d.product_id::text AS pid FROM (
              (SELECT o.ean, o.product_id FROM old_rows o EXCEPT ALL SELECT n.ean, n.product_id FROM new_rows n)
              UNION ALL
              (SELECT n.ean, n.product_id FROM new_rows n EXCEPT ALL SELECT o.ean, o.product_id FROM old_rows o)) d) c
      JOIN wine_products p ON p.id = c.pid WHERE p.scope = 'shared';
  END IF;
  PERFORM catalog_feed_add('wine', ids, ops);
  RETURN NULL;
END
$$;

-- Alcohol reports only (reason user-abv): open, close (open → closed; the report guard,
-- 20261201090000, makes that the only change of an exported field), delete.
CREATE FUNCTION public.catalog_feed_reports() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public
AS $$
DECLARE ids text[]; ops text[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT array_agg(n.id::text ORDER BY n.id), array_agg('open'::text ORDER BY n.id) INTO ids, ops
      FROM new_rows n WHERE n.reason = 'user-abv';
  ELSIF TG_OP = 'DELETE' THEN
    SELECT array_agg(o.id::text ORDER BY o.id), array_agg('delete'::text ORDER BY o.id) INTO ids, ops
      FROM old_rows o WHERE o.reason = 'user-abv';
    INSERT INTO catalog_purged (entity_type, entity_id) SELECT 'report', o.id::text FROM old_rows o WHERE o.reason = 'user-abv' ON CONFLICT DO NOTHING;
  ELSE
    SELECT array_agg(n.id::text ORDER BY n.id), array_agg('close'::text ORDER BY n.id) INTO ids, ops
      FROM old_rows o JOIN new_rows n ON n.id = o.id
     WHERE n.reason = 'user-abv' AND o.resolved_at IS NULL AND n.resolved_at IS NOT NULL;
  END IF;
  PERFORM catalog_feed_add('report', ids, ops);
  RETURN NULL;
END
$$;

-- Three statement triggers per table: transition tables allow one event per trigger.
CREATE TRIGGER "producers_feed_insert" AFTER INSERT ON "producers" REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.catalog_feed_producers();
CREATE TRIGGER "producers_feed_update" AFTER UPDATE ON "producers" REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.catalog_feed_producers();
CREATE TRIGGER "producers_feed_delete" AFTER DELETE ON "producers" REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.catalog_feed_producers();
CREATE TRIGGER "wine_products_feed_insert" AFTER INSERT ON "wine_products" REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.catalog_feed_products();
CREATE TRIGGER "wine_products_feed_update" AFTER UPDATE ON "wine_products" REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.catalog_feed_products();
CREATE TRIGGER "wine_products_feed_delete" AFTER DELETE ON "wine_products" REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.catalog_feed_products();
CREATE TRIGGER "wine_vintages_feed_insert" AFTER INSERT ON "wine_vintages" REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.catalog_feed_vintages();
CREATE TRIGGER "wine_vintages_feed_update" AFTER UPDATE ON "wine_vintages" REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.catalog_feed_vintages();
CREATE TRIGGER "wine_vintages_feed_delete" AFTER DELETE ON "wine_vintages" REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.catalog_feed_vintages();
CREATE TRIGGER "product_producers_feed_insert" AFTER INSERT ON "product_producers" REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.catalog_feed_product_producers();
CREATE TRIGGER "product_producers_feed_update" AFTER UPDATE ON "product_producers" REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.catalog_feed_product_producers();
CREATE TRIGGER "product_producers_feed_delete" AFTER DELETE ON "product_producers" REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.catalog_feed_product_producers();
CREATE TRIGGER "product_eans_feed_insert" AFTER INSERT ON "product_eans" REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.catalog_feed_product_eans();
CREATE TRIGGER "product_eans_feed_update" AFTER UPDATE ON "product_eans" REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.catalog_feed_product_eans();
CREATE TRIGGER "product_eans_feed_delete" AFTER DELETE ON "product_eans" REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.catalog_feed_product_eans();
CREATE TRIGGER "catalog_review_items_feed_insert" AFTER INSERT ON "catalog_review_items" REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.catalog_feed_reports();
CREATE TRIGGER "catalog_review_items_feed_update" AFTER UPDATE ON "catalog_review_items" REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.catalog_feed_reports();
CREATE TRIGGER "catalog_review_items_feed_delete" AFTER DELETE ON "catalog_review_items" REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.catalog_feed_reports();

-- TRUNCATE bypasses the row and statement triggers above: refused on all six tables.
CREATE FUNCTION public.catalog_feed_no_truncate() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public
AS $$
BEGIN
  RAISE EXCEPTION 'TRUNCATE of % would bypass the catalogue change journal: delete rows instead', TG_TABLE_NAME
    USING ERRCODE = 'integrity_constraint_violation';
END
$$;
CREATE TRIGGER "producers_no_truncate" BEFORE TRUNCATE ON "producers" FOR EACH STATEMENT EXECUTE FUNCTION public.catalog_feed_no_truncate();
CREATE TRIGGER "wine_products_no_truncate" BEFORE TRUNCATE ON "wine_products" FOR EACH STATEMENT EXECUTE FUNCTION public.catalog_feed_no_truncate();
CREATE TRIGGER "wine_vintages_no_truncate" BEFORE TRUNCATE ON "wine_vintages" FOR EACH STATEMENT EXECUTE FUNCTION public.catalog_feed_no_truncate();
CREATE TRIGGER "product_producers_no_truncate" BEFORE TRUNCATE ON "product_producers" FOR EACH STATEMENT EXECUTE FUNCTION public.catalog_feed_no_truncate();
CREATE TRIGGER "product_eans_no_truncate" BEFORE TRUNCATE ON "product_eans" FOR EACH STATEMENT EXECUTE FUNCTION public.catalog_feed_no_truncate();
CREATE TRIGGER "catalog_review_items_no_truncate" BEFORE TRUNCATE ON "catalog_review_items" FOR EACH STATEMENT EXECUTE FUNCTION public.catalog_feed_no_truncate();

-- ── The guards and `updated_at` (replace catalog_touch_updated_at) ─────────
-- One function per table: a primary key never changes (refused before anything else);
-- `updated_at` moves only when an exported field changed (so it never moves without a journal
-- entry), and a hand-set value is ignored otherwise.

DROP TRIGGER "producers_touch_updated_at" ON "producers";
DROP TRIGGER "wine_products_touch_updated_at" ON "wine_products";
DROP TRIGGER "wine_vintages_touch_updated_at" ON "wine_vintages";
DROP FUNCTION catalog_touch_updated_at();

CREATE FUNCTION public.catalog_producers_before_update() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id THEN
    RAISE EXCEPTION 'a catalogue id never changes' USING ERRCODE = 'check_violation';
  END IF;
  -- On the pull (contract § 7.3) but not a journalled field: it never changes.
  IF NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'a catalogue entry''s creation time never changes' USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.name, NEW.country, NEW.region, NEW.website, NEW.status, NEW.links_to)
     IS DISTINCT FROM (OLD.name, OLD.country, OLD.region, OLD.website, OLD.status, OLD.links_to) THEN
    NEW.updated_at := now();
  ELSE
    NEW.updated_at := OLD.updated_at;
  END IF;
  RETURN NEW;
END
$$;

CREATE FUNCTION public.catalog_products_before_update() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id THEN
    RAISE EXCEPTION 'a catalogue id never changes' USING ERRCODE = 'check_violation';
  END IF;
  -- On the pull (contract § 7.3) but not a journalled field: it never changes.
  IF NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'a catalogue entry''s creation time never changes' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.scope IS DISTINCT FROM OLD.scope THEN
    RAISE EXCEPTION 'a wine''s scope never changes' USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.name, NEW.category, NEW.style, NEW.colour, NEW.sparkling, NEW.abv, NEW.grapes, NEW.region, NEW.country,
      NEW.description, NEW.vinification, NEW.status, NEW.links_to)
     IS DISTINCT FROM (OLD.name, OLD.category, OLD.style, OLD.colour, OLD.sparkling, OLD.abv, OLD.grapes, OLD.region, OLD.country,
      OLD.description, OLD.vinification, OLD.status, OLD.links_to) THEN
    NEW.updated_at := now();
  ELSE
    NEW.updated_at := OLD.updated_at;
  END IF;
  RETURN NEW;
END
$$;

CREATE FUNCTION public.catalog_vintages_before_update() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id THEN
    RAISE EXCEPTION 'a catalogue id never changes' USING ERRCODE = 'check_violation';
  END IF;
  -- On the pull (contract § 7.3) but not a journalled field: it never changes.
  IF NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'a catalogue entry''s creation time never changes' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.product_id IS DISTINCT FROM OLD.product_id
     AND (NOT EXISTS (SELECT 1 FROM wine_products p WHERE p.id = OLD.product_id AND p.scope = 'shared')
          OR NOT EXISTS (SELECT 1 FROM wine_products p WHERE p.id = NEW.product_id AND p.scope = 'shared')) THEN
    RAISE EXCEPTION 'a year moves only between shared wines' USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.product_id, NEW.year, NEW.abv, NEW.grapes, NEW.grapes_override, NEW.status, NEW.links_to)
     IS DISTINCT FROM (OLD.product_id, OLD.year, OLD.abv, OLD.grapes, OLD.grapes_override, OLD.status, OLD.links_to) THEN
    NEW.updated_at := now();
  ELSE
    NEW.updated_at := OLD.updated_at;
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER "producers_before_update" BEFORE UPDATE ON "producers"
  FOR EACH ROW EXECUTE FUNCTION public.catalog_producers_before_update();
CREATE TRIGGER "wine_products_before_update" BEFORE UPDATE ON "wine_products"
  FOR EACH ROW EXECUTE FUNCTION public.catalog_products_before_update();
CREATE TRIGGER "wine_vintages_before_update" BEFORE UPDATE ON "wine_vintages"
  FOR EACH ROW EXECUTE FUNCTION public.catalog_vintages_before_update();

-- Nothing private to one user is ever exported (contract § 7.3): a SHARED wine or year never
-- points (`links_to`) at an entry private to one user, so no redirect on the pull names one. A
-- wine's scope never changes and a year moves only between shared wines (the guards above), so
-- the check at the write keeps holding. The release refuses if a row breaks it already.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM wine_products w JOIN wine_products t ON t.id = w.links_to WHERE w.scope = 'shared' AND t.scope <> 'shared')
     OR EXISTS (SELECT 1 FROM wine_vintages v JOIN wine_products p ON p.id = v.product_id
                  JOIN wine_vintages tv ON tv.id = v.links_to JOIN wine_products tp ON tp.id = tv.product_id
                 WHERE p.scope = 'shared' AND tp.scope <> 'shared') THEN
    RAISE EXCEPTION 'a shared wine or year points at a private one: fix it before this release (docs/dev/deployment.md)';
  END IF;
END
$$;

CREATE FUNCTION public.catalog_redirect_shared() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.links_to IS NULL THEN RETURN NEW; END IF;
  IF TG_TABLE_NAME = 'wine_products' THEN
    IF NEW.scope = 'shared' AND NOT EXISTS (SELECT 1 FROM wine_products t WHERE t.id = NEW.links_to AND t.scope = 'shared') THEN
      RAISE EXCEPTION 'a shared wine never points at a private one' USING ERRCODE = 'check_violation';
    END IF;
  ELSIF EXISTS (SELECT 1 FROM wine_products p WHERE p.id = NEW.product_id AND p.scope = 'shared')
        AND NOT EXISTS (SELECT 1 FROM wine_vintages t JOIN wine_products tp ON tp.id = t.product_id WHERE t.id = NEW.links_to AND tp.scope = 'shared') THEN
    RAISE EXCEPTION 'a shared year never points at a private one' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER "wine_products_redirect_shared" BEFORE INSERT OR UPDATE OF links_to ON "wine_products"
  FOR EACH ROW EXECUTE FUNCTION public.catalog_redirect_shared();
CREATE TRIGGER "wine_vintages_redirect_shared" BEFORE INSERT OR UPDATE OF links_to ON "wine_vintages"
  FOR EACH ROW EXECUTE FUNCTION public.catalog_redirect_shared();

-- ── The numbering step ─────────────────────────────────────────────────────
-- A DEFERRED constraint trigger per pending row; the first firing at COMMIT numbers every
-- pending entry of this transaction, the later ones find none and return. In seq order:
-- an `update` that repeats the entity's previous entry (an `update` or a `create`) is
-- coalesced into it (its positions joined); every lifecycle and report transition stays. Then
-- the counter row (held to COMMIT), the numbers, the entity's latest number, a purge's number,
-- an import's receipt (each position naming a numbered entity gets its final number), and the
-- pending rows go.
CREATE FUNCTION public.catalog_feed_number() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public
AS $$
DECLARE
  me xid8 := pg_current_xact_id();
  mark text := current_setting('verre.catalog_feed_upto', true);
  top bigint;
  base bigint;
  made bigint;
  rcpt record;
  latest jsonb;
BEGIN
  -- A later firing: its row was numbered by an earlier firing of this transaction. Decided
  -- WITHOUT touching the table: any probe of it walks the dead rows the first firing deleted,
  -- O(N) a firing, O(N²) a commit (measured 2026-12-01 on a throwaway chain DB: 8,000 entries
  -- 2.8 s, 16,000 entries 12 s). The mark is `<txid>:<highest seq numbered>`, set at SESSION
  -- level because this function's SET clause reverts a SET LOCAL at its exit; a rollback (to a
  -- savepoint too) reverts it with the numbering it describes, and a mark left on a pooled
  -- connection names another transaction and is ignored. A sequence only grows, so a row added
  -- after a numbering has a higher seq and is numbered by its own firing.
  -- Nested, not `AND`: SQL does not promise to evaluate the left side first, and a mark that
  -- names another transaction (or reads '') must never reach the cast.
  IF split_part(mark, ':', 1) = me::text THEN
    IF NEW.seq <= split_part(mark, ':', 2)::bigint THEN RETURN NULL; END IF;
  END IF;
  SELECT max(q.seq) INTO top FROM catalog_feed_pending q WHERE q.txid = me;
  IF top IS NULL THEN RETURN NULL; END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'catalogue changes commit at READ COMMITTED (the change journal numbers them at commit)'
      USING ERRCODE = 'feature_not_supported';
  END IF;
  SELECT c.n INTO base FROM catalog_feed_counter c WHERE c.one FOR UPDATE;
  -- 🔒 PLAN-PROOF: every step below is ONE pass over this transaction's entries (window
  -- functions, one GROUP BY) or primary-key lookups. No self-join and no correlated subquery
  -- over the entries: the pending table is empty whenever it is analysed, so the planner
  -- estimates ONE row here, and the first version (an anchor ⋈ positions join whose
  -- positions came from a correlated subquery) then ran a nested loop that cost 34 s for
  -- 1,000 entries (perf gate, dev catalogue copy, 2026-12-01; the "transient" slowdown seen
  -- twice in the feed suite).
  INSERT INTO catalog_feed (n, entity_type, entity_id, op, origin_kind, origin_actor, origin_session, origin_batch, origin_pos)
  WITH p AS (
    SELECT q.*, lag(q.op) OVER (PARTITION BY q.entity_type, q.entity_id ORDER BY q.seq) AS prev_op
      FROM catalog_feed_pending q WHERE q.txid = me
  ), g AS (
    SELECT p.*, sum(CASE WHEN p.op = 'update' AND p.prev_op IN ('create', 'update') THEN 0 ELSE 1 END)
                  OVER (PARTITION BY p.entity_type, p.entity_id ORDER BY p.seq) AS grp
      FROM p
  ), grouped AS (
    -- One entry per (entity, group): the group's first pending row (its op and origin), with
    -- the positions of all its rows joined. A row with no positions adds a NULL element (the
    -- lateral unnest of NULL or of '{}'); a group whose rows all carry NULL positions stays NULL.
    SELECT g.entity_type, g.entity_id, min(g.seq) AS seq,
           (array_agg(g.op ORDER BY g.seq))[1] AS op,
           (array_agg(g.origin_kind ORDER BY g.seq))[1] AS origin_kind,
           (array_agg(g.origin_actor ORDER BY g.seq))[1] AS origin_actor,
           (array_agg(g.origin_session ORDER BY g.seq))[1] AS origin_session,
           (array_agg(g.origin_batch ORDER BY g.seq))[1] AS origin_batch,
           CASE WHEN bool_and(g.origin_pos IS NULL) THEN NULL
                ELSE coalesce(array_agg(DISTINCT x.x ORDER BY x.x) FILTER (WHERE x.x IS NOT NULL), '{}'::int[]) END AS origin_pos
      FROM g LEFT JOIN LATERAL unnest(g.origin_pos) AS x(x) ON true
     GROUP BY g.entity_type, g.entity_id, g.grp
  )
  SELECT base + row_number() OVER (ORDER BY seq), entity_type, entity_id, op, origin_kind, origin_actor, origin_session, origin_batch, origin_pos
    FROM grouped;
  GET DIAGNOSTICS made = ROW_COUNT;
  -- This transaction's entries are exactly those above `base` (the counter row is held).
  INSERT INTO catalog_entity_last (entity_type, entity_id, n)
  SELECT f.entity_type, f.entity_id, max(f.n) FROM catalog_feed f WHERE f.n > base GROUP BY f.entity_type, f.entity_id
  ON CONFLICT (entity_type, entity_id) DO UPDATE SET n = EXCLUDED.n;
  -- A purge's number: one primary-key update per deleted entity (a join here is planned from
  -- statistics that never saw this transaction's rows; see the receipt below).
  FOR rcpt IN SELECT f.entity_type AS t, f.entity_id AS i, max(f.n) AS n FROM catalog_feed f WHERE f.n > base AND f.op = 'delete' GROUP BY 1, 2 LOOP
    UPDATE catalog_purged cp SET n = rcpt.n WHERE cp.entity_type = rcpt.t AND cp.entity_id = rcpt.i;
  END LOOP;
  -- An import's receipt, by its primary key (never a scan of the stored ACKs): each row naming
  -- an entity numbered HERE gets that entity's final number, looked up in ONE map of this
  -- transaction's entries. No join: joined against catalog_entity_last with statistics that
  -- predate the rows (stale after any large load), it was planned as a nested loop over a
  -- materialised scan of the whole table, 4,000 receipt rows × 200,000 entities 91 s (sandbox,
  -- throwaway pg17, 2026-12-02; the feed suite's § 13 pins it).
  SELECT jsonb_object_agg(e.k, e.n) INTO latest
    FROM (SELECT f.entity_type || ':' || f.entity_id AS k, max(f.n) AS n FROM catalog_feed f WHERE f.n > base GROUP BY 1) e;
  FOR rcpt IN SELECT DISTINCT f.origin_session AS s, f.origin_batch AS b FROM catalog_feed f WHERE f.n > base AND f.origin_kind = 'import' LOOP
    UPDATE catalog_import_batches cb
       SET ack = jsonb_set(cb.ack, '{rows}', (
             SELECT coalesce(jsonb_agg(coalesce(jsonb_set(r.e, '{lastChange}', latest -> ((r.e ->> 'type') || ':' || (r.e ->> 'id'))), r.e) ORDER BY r.ord), '[]'::jsonb)
               FROM jsonb_array_elements(cb.ack -> 'rows') WITH ORDINALITY AS r(e, ord)))
     WHERE cb.session_id = rcpt.s AND cb.n = rcpt.b AND jsonb_typeof(cb.ack -> 'rows') = 'array';
  END LOOP;
  UPDATE catalog_feed_counter SET n = base + made WHERE one;
  DELETE FROM catalog_feed_pending WHERE txid = me;
  PERFORM set_config('verre.catalog_feed_upto', me::text || ':' || top::text, false);
  RETURN NULL;
END
$$;

CREATE CONSTRAINT TRIGGER "catalog_feed_number" AFTER INSERT ON "catalog_feed_pending"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.catalog_feed_number();

COMMIT;
