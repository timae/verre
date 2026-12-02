-- Catalogue import (contract v1 § 4; build plan § 2.3): the record of the data side's
-- deliveries. BEFORE the journal (20261201090300), whose numbering step patches the receipts.
--
--   catalog_import_sessions      one row per delivery id (theirs, never reused): its open body's
--                                hash, the key that opened it, the handshake values pinned at
--                                open, its state and how it closed.
--   catalog_import_batches       one row per SEALED batch number (applied, refused or dry run):
--                                its body hash, outcome, counts and the stored ACK, answered
--                                from this copy on every retry. `ack` is NULLed after retention
--                                (prisma/maintenance/catalog-import-retention.sql); the slot
--                                row stays, so the number is never usable again.
--   catalog_import_reserved_ids  session ids used after a restore's recovery point (the
--                                restore runbook, docs/dev/deployment.md): the open route
--                                refuses them. Empty in normal operation.
-- 🔒 Rows are never deleted (a DELETE or TRUNCATE raises). Expiry is lazy: an open session
-- past max(opened_at, last_sealed_at) + 7 days reads as abandoned and is written so under the
-- import's admission lock. No key into the catalogue.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE "catalog_import_sessions" (
    "id" VARCHAR(64) NOT NULL,
    "dry_run" BOOLEAN NOT NULL,
    "large" BOOLEAN NOT NULL,
    "expected" JSONB NOT NULL,
    "open_sha" CHAR(64) NOT NULL,
    "key_id" VARCHAR(64) NOT NULL,
    "pin_contract" VARCHAR(16) NOT NULL,
    "pin_fold" TEXT NOT NULL,
    "pin_fingerprint" TEXT NOT NULL,
    "opened_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_sealed_at" TIMESTAMPTZ(6),
    "state" VARCHAR(16) NOT NULL DEFAULT 'open',
    "close_action" VARCHAR(16),
    "close_sha" CHAR(64),
    "closed_at" TIMESTAMPTZ(6),
    "result" JSONB,

    CONSTRAINT "catalog_import_sessions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "catalog_import_sessions_id_check" CHECK ("id" ~ '^[A-Za-z0-9._-]{1,64}$'),
    CONSTRAINT "catalog_import_sessions_state_check" CHECK ("state" IN ('open', 'closed', 'abandoned')),
    -- `IS TRUE`: a NULL close_action must not pass as "unknown" (a CHECK accepts NULL).
    CONSTRAINT "catalog_import_sessions_close_check" CHECK ((
      ("state" = 'open' AND "close_action" IS NULL AND "closed_at" IS NULL AND "close_sha" IS NULL AND "result" IS NULL)
      OR ("state" = 'closed' AND "close_action" = 'finalize' AND "closed_at" IS NOT NULL AND "close_sha" IS NOT NULL)
      OR ("state" = 'abandoned' AND "close_action" = 'abandon' AND "closed_at" IS NOT NULL AND "close_sha" IS NOT NULL)
      OR ("state" = 'abandoned' AND "close_action" = 'expiry' AND "closed_at" IS NOT NULL AND "close_sha" IS NULL)) IS TRUE),
    -- A closed session's answer is stored: every retry of its close is answered from it.
    CONSTRAINT "catalog_import_sessions_result_check" CHECK ("state" = 'open' OR jsonb_typeof("result") IS NOT DISTINCT FROM 'object')
);

-- One REAL session open at a time (contract § 4.1; dry runs don't count). The open route
-- decides it under the admission lock; this index is the belt.
CREATE UNIQUE INDEX "catalog_import_sessions_one_open_real" ON "catalog_import_sessions" ((true))
  WHERE "state" = 'open' AND NOT "dry_run";

CREATE TABLE "catalog_import_batches" (
    "session_id" VARCHAR(64) NOT NULL,
    "n" INTEGER NOT NULL,
    "body_sha" CHAR(64) NOT NULL,
    "outcome" VARCHAR(16) NOT NULL,
    "rows_total" INTEGER NOT NULL,
    "op_counts" JSONB NOT NULL,
    "ack" JSONB,
    "sealed_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ack_expires_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "catalog_import_batches_pkey" PRIMARY KEY ("session_id", "n"),
    CONSTRAINT "catalog_import_batches_n_check" CHECK ("n" >= 1),
    CONSTRAINT "catalog_import_batches_outcome_check" CHECK ("outcome" IN ('applied', 'refused', 'dry-run-ok', 'dry-run-refused')),
    CONSTRAINT "catalog_import_batches_rows_check" CHECK ("rows_total" >= 0)
);

ALTER TABLE "catalog_import_batches" ADD CONSTRAINT "catalog_import_batches_session_id_fkey"
  FOREIGN KEY ("session_id") REFERENCES "catalog_import_sessions"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

CREATE TABLE "catalog_import_reserved_ids" (
    "id" VARCHAR(64) NOT NULL,
    "reserved_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reason" VARCHAR(255) NOT NULL,

    CONSTRAINT "catalog_import_reserved_ids_pkey" PRIMARY KEY ("id")
);

-- Never deleted: the record of what was delivered (and the slots that make a number final).
CREATE TRIGGER "catalog_import_sessions_no_delete" BEFORE DELETE ON "catalog_import_sessions"
  FOR EACH ROW EXECUTE FUNCTION audit_reject_mutation();
CREATE TRIGGER "catalog_import_sessions_no_truncate" BEFORE TRUNCATE ON "catalog_import_sessions"
  FOR EACH STATEMENT EXECUTE FUNCTION audit_reject_mutation();
CREATE TRIGGER "catalog_import_batches_no_delete" BEFORE DELETE ON "catalog_import_batches"
  FOR EACH ROW EXECUTE FUNCTION audit_reject_mutation();
CREATE TRIGGER "catalog_import_batches_no_truncate" BEFORE TRUNCATE ON "catalog_import_batches"
  FOR EACH STATEMENT EXECUTE FUNCTION audit_reject_mutation();
CREATE TRIGGER "catalog_import_reserved_ids_no_delete" BEFORE DELETE ON "catalog_import_reserved_ids"
  FOR EACH ROW EXECUTE FUNCTION audit_reject_mutation();
CREATE TRIGGER "catalog_import_reserved_ids_no_truncate" BEFORE TRUNCATE ON "catalog_import_reserved_ids"
  FOR EACH STATEMENT EXECUTE FUNCTION audit_reject_mutation();

COMMIT;
