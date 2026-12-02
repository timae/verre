-- Catalogue import (build plan § 2.2): who made a lifecycle change, beyond a user id.
--   actor_kind:     'user' | 'staff' | 'import' | 'system'; NULL = a row from before this
--                   release (append-only: never backfilled).
--   import_session, import_batch, import_pos: the delivery row that made it (actor 'import').
-- The action CHECK gains 'retire' and 'unretire' (contract § 5.4). A re-point (a loser merged
-- again into a new survivor) is a 'merge' row that carries the ORIGINAL prior_status forward,
-- so an unmerge restores the status the entry had when its current merge began (§ 5.3).
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE "catalog_audit"
  ADD COLUMN "actor_kind" VARCHAR(8),
  ADD COLUMN "import_session" VARCHAR(64),
  ADD COLUMN "import_batch" INTEGER,
  ADD COLUMN "import_pos" INTEGER,
  ADD CONSTRAINT "catalog_audit_actor_kind_check"
    CHECK ("actor_kind" IS NULL OR "actor_kind" IN ('user', 'staff', 'import', 'system')),
  -- Both branches explicit, and NULL-safe on purpose: an import row carries all three, every
  -- other row (an old one with no actor kind included) none of them.
  ADD CONSTRAINT "catalog_audit_import_check"
    CHECK (CASE WHEN "actor_kind" IS NOT DISTINCT FROM 'import'
                THEN "import_session" IS NOT NULL AND "import_batch" IS NOT NULL AND "import_pos" IS NOT NULL
                ELSE "import_session" IS NULL AND "import_batch" IS NULL AND "import_pos" IS NULL END),
  DROP CONSTRAINT "catalog_audit_action_check",
  ADD CONSTRAINT "catalog_audit_action_check"
    CHECK ("action" IN ('merge', 'unmerge', 'confirm', 'reject', 'archive',
                        'lock_field', 'unlock_field', 'purge', 'edit', 'retire', 'unretire'));

COMMIT;
