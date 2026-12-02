-- Catalogue import: the GENERATION (amendment A1 to contract v1, asked by the catalog-maintenance
-- side 2026-12-02): a value on the handshake, every pull answer and a session's pins that changes
-- on every restore or rewind of this database, so their sender stops on its own and re-reads the
-- catalogue (lib/catalogApi/handshake.ts computes it; docs/dev/catalog-import.md § Handshake).
--
--   catalog_generation   ONE row: a random token, when and why it last changed. The value hashes
--                        the token with this table's OID (a full dump restore, schema and data,
--                        creates the table anew: a new OID) and the database's timeline (every
--                        point-in-time restore and every failover starts a new one, though its
--                        number can repeat one used on another recovery branch). The token
--                        covers what neither sees: a copy that comes up by crash recovery (a
--                        storage snapshot), a data-only restore, a restore of some tables. The
--                        restore runbook bumps it after EVERY restore (docs/dev/deployment.md).
--   catalog_generation_bump(reason)   the token's one writer (by rule: the role could UPDATE it).
--   catalog_import_sessions.pin_generation   the value a session was opened under; a batch or a
--                        finalize under another answers handshake_mismatch.
--
-- Not on the five catalogue tables and not called by their triggers: the schema fingerprint
-- (sf1) does not move. Never DROP and re-create catalog_generation: a new OID is a new generation.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE "catalog_generation" (
    "one" BOOLEAN NOT NULL DEFAULT true,
    "token" CHAR(32) NOT NULL,
    "changed_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reason" VARCHAR(255) NOT NULL,

    CONSTRAINT "catalog_generation_pkey" PRIMARY KEY ("one"),
    CONSTRAINT "catalog_generation_one_check" CHECK ("one"),
    CONSTRAINT "catalog_generation_token_check" CHECK ("token" ~ '^[0-9a-f]{32}$')
);
INSERT INTO "catalog_generation" ("one", "token", "reason")
  VALUES (true, replace(gen_random_uuid()::text, '-', ''), 'created');

-- One row for good: never deleted, never truncated (the value would be lost with it).
CREATE TRIGGER "catalog_generation_no_delete" BEFORE DELETE ON "catalog_generation"
  FOR EACH ROW EXECUTE FUNCTION audit_reject_mutation();
CREATE TRIGGER "catalog_generation_no_truncate" BEFORE TRUNCATE ON "catalog_generation"
  FOR EACH STATEMENT EXECUTE FUNCTION audit_reject_mutation();

-- A new random token. The import's admission first, then the catalogue gate EXCLUSIVE (a batch's
-- own order, so no deadlock with one): every import request in flight (an open, a batch, a
-- finalize: each decides under admission) commits its decision and its record before the bump,
-- and every later one reads the new value. App writers hold only the gate, shared, and wait.
CREATE FUNCTION catalog_generation_bump(why TEXT) RETURNS VOID AS $$
BEGIN
  IF why IS NULL OR btrim(why) = '' THEN
    RAISE EXCEPTION 'catalog_generation_bump: name the reason (the restore and its recovery point)';
  END IF;
  PERFORM pg_advisory_xact_lock(1986224500, 2);
  PERFORM pg_advisory_xact_lock(1986224500, 1);
  UPDATE public.catalog_generation
     SET token = replace(gen_random_uuid()::text, '-', ''), changed_at = now(), reason = left(why, 255)
   WHERE one;
END;
$$ LANGUAGE plpgsql SET search_path = pg_catalog, public;

-- The fourth pin. A session opened before this migration (none on prod: the import ships with
-- it) pins '' and can take no further batch.
ALTER TABLE "catalog_import_sessions" ADD COLUMN "pin_generation" TEXT NOT NULL DEFAULT '';
ALTER TABLE "catalog_import_sessions" ALTER COLUMN "pin_generation" DROP DEFAULT;

COMMIT;
