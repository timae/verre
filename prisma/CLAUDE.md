# prisma/ — Schema and migrations

Local rules for `prisma/*`. Root CLAUDE.md still applies; this is overlay context for schema work.

## Migration workflow

Apply schema changes to the database (Prisma is the single source of truth):

```bash
# Local dev: create a new versioned migration, applies it, regenerates client.
npx prisma migrate dev --name <description>

# Production: applied automatically by Deploio's deploy job (.deploio.yaml).
# Manually triggerable when needed: npx prisma migrate deploy
```

`prisma migrate dev` produces a versioned SQL file in `prisma/migrations/<timestamp>_<name>/migration.sql` that gets committed to git. On the next deploy, Deploio's deploy job runs `npx prisma migrate deploy`, which applies any pending migrations idempotently. The migration succeeds or the deploy is rolled back; the previous release keeps serving production until you fix the issue.

`prisma db push` is **no longer the canonical workflow** — it bypasses migration history. Only use it during early local exploration where you don't yet care about reproducibility, and never against production.

**Prisma 7 (since 2026-11-06):** the datasource URL and the migrations path live in `prisma.config.ts` at the repo root — `schema.prisma` carries no `url` (one there is a validation error). The CLI reads `.env` only because that file loads it. `db execute` takes `--file`/`--stdin` only; `migrate diff` destinations are `--to-schema` (a schema FILE — what the CI drift gate uses) or `--to-config-datasource` (a live database). Every script builds its client through `scripts/lib/prismaClient.mjs` (the pg driver adapter is mandatory on 7). 🔒 Both client builders pin the session `TimeZone` to UTC (`lib/pgSession.mjs`) — the adapter's timestamp conversions assume it and prod Postgres defaults to Europe/Zurich; a new `PrismaPg(...)` anywhere must wrap its complete config in `withSessionPin(config)` too. Pins, image layout, error-text changes and the TLS configuration (verify-ca via the environment CA, `lib/pgTls.mjs`): `docs/dev/deployment.md` § Prisma 7.

## 🔒 Editing a migration after it has been applied

**Reported by the catalog-maintenance side (2026-07-26), reproduced and extended here.** Prisma records a sha256 `checksum` per applied migration in `_prisma_migrations`. Editing an already-applied `migration.sql` — even adding a comment — diverges the file from that record.

**What each command actually detects** (measured, not assumed):

| Command | Detects an edited applied migration? |
|---|---|
| `prisma migrate status` | **No** — reports "Database schema is up to date!" |
| `prisma migrate deploy` | **No** — reports "No pending migrations to apply." |
| `prisma migrate dev` | **Yes** — *"was modified after it was applied"*, and demands a reset |
| `scripts/check-migration-checksums.mjs` | **Yes** |

⚠️ **`deploy` is the one that runs in production**, and it is blind. So on any shared database there is no first-party command that answers *"do the applied migrations still say what they said?"*

**Three lifecycle states, and the rule differs by state:**

1. **Local, never shared** — editing is fine **provided you reset and reapply** (`prisma migrate reset`). `migrate dev` enforces this itself.
2. **Applied to shared / staging / production** — 🔒 **never edit in place.** The edit is invisible to `status` and `deploy`, so the repo silently stops describing what every such environment actually ran.
3. **Already edited after sharing** — restore the original bytes; put the correction in a **new migration** or in the docs. Do not reconcile the checksum.

This is why the stale comment in `20260725090000_wine_catalog_schema` (about "no known-empty state in v1") was deliberately left uncorrected — state 2.

⚠️ **It detects an EDITED MIGRATION FILE, not an altered database.** It compares migration files against their recorded checksums, so a schema changed out-of-band on prod — files and checksums untouched — passes it. Do not treat it as drift detection; the missing tool is a **replay** (re-apply every migration into a scratch schema and diff constraint definitions against live). Recorded because the interim "just wire the checksum verifier up" was proposed and checked: worth doing for the failure it does cover, not a substitute.

⚠️ **This is the ONLY tool that answers the question, and it is wired into NO workflow** — a documented runbook step, not a gate. Consequence, recorded 2026-08-11: **an out-of-band `ALTER` on production is caught by nothing automatic.** Every "live" gate we have (contract-shape, the three catalog integration suites) runs against a scratch database rebuilt from the migration chain in CI, so it verifies what the *migrations* produce, never what prod actually holds. `prisma migrate diff` and the ten `check-*.mjs` gates read files only. Nothing spans both sides. See the RFC § Which gate reads what.

**Verifier:**

```bash
DATABASE_URL=… node scripts/check-migration-checksums.mjs
```

Uses Node's `crypto` (⚠️ not `sha256sum`, which is absent on macOS), joins by `migration_name` rather than output order, and takes `DATABASE_URL` explicitly (⚠️ `psql` does **not** read `.env` the way Prisma does). Exits non-zero on a mismatch or a recorded migration whose file is gone. Pending local migrations and rolled-back/unfinished rows are reported separately and are **not** failures. Verified against all four cases: clean → pass; comment added to an applied migration → fail; pending local migration → reported pending; rolled-back row → classified, not failed.

## Destructive schema changes — never automate

Routine, additive schema changes (new columns with defaults, new tables, new indexes, widening varchars, additive foreign keys) flow through the normal migration pipeline and apply automatically on deploy.

**Destructive changes** require explicit human confirmation:

- Dropping a column or table.
- Renaming a column (Prisma sees this as drop + add).
- Type changes that risk data loss (e.g. text → integer).
- Adding `NOT NULL` to a nullable column when NULLs exist.
- Anything Prisma would prompt about with "type 'y' to confirm" or any migration that would need `--accept-data-loss`.

For destructive changes:

1. Surface what data would be lost. Be specific.
2. Prefer a non-destructive sequence first: stop writing to the column → wait → drop in a follow-up. The "expand-then-contract" pattern.
3. If destructive is unavoidable and the user confirms: take a Postgres dump first (`pg_dump`), write the migration explicitly, push during a window the user can monitor.
4. Never use `--accept-data-loss` casually. If Prisma asks for it, that's a flag to stop and reconsider, not a flag to add.

This rule applies regardless of how much "easier" it would be to just drop and recreate. Lost user data doesn't come back from a `git revert`.

## Generated columns + constraints Prisma can't express (wine catalog)

`20260725090000_wine_catalog_schema` is in two halves: Prisma-generated DDL, then raw SQL for what the datamodel can't express. The two halves are **coupled**, and the coupling is what keeps them honest — `migrate diff` ignores what it cannot *model* (functions, CHECKs, triggers, partial uniques, `NULLS NOT DISTINCT`) but **not** what it can *see*.

**Five columns are `GENERATED ALWAYS AS (…) STORED`**: `producers.name_folded`/`region_folded`, `wine_products.name_folded`/`region_folded`/`grapes_folded`. They are the single normalization path for fuzzy matching, so display and fold cannot drift.

🔒 **The fold is TWO VERSIONED FUNCTIONS** (`20260725220000_catalog_fold_whitespace`): `catalog_fold_v1(text)` for scalars and `catalog_fold_arr_v1(text[])`, which delegates to it element-wise. **Four** scalar generated columns name `catalog_fold_v1`; `grapes_folded` names `catalog_fold_arr_v1`. The **two** query-side operands (`trgmOrderSql`, `findProducerByExactName`) name `catalog_fold_v1`. The unversioned predecessor `f_unaccent_arr` is DROPPED in the same migration — leaving it callable would let a future column bind to a mutable name.

Order: **delete the invisibles `scrub` deletes** (U+200B/200E/200F/2028/2029/FEFF, bidi controls — ZWNJ/ZWJ preserved for Persian/Arabic/Hindi ligatures) → map enumerated Unicode whitespace to ASCII space → collapse runs → trim → `f_unaccent` → lower. ⚠️ The delete step exists because `SCRUB_RE` (`packages/core/src/textScrub.ts`, re-exported as `scrub` by `lib/textSafe.ts`) strips those characters app-side: without it the SAME raw name folds differently depending on whether it arrived through the app or an import. Pinned by an app/DB parity assertion (`catalog_fold_v1(raw) = catalog_fold_v1(scrub(raw))`).

✅ **RESOLVED (2026-08-11): the fold functions pin `search_path`** (`20260811213521_catalog_fold_search_path_pin`, merged as `72647f0`, applied on prod and measured there). Before it, `catalog_fold_v1`'s body called `f_unaccent(...)` unqualified with no `proconfig` (and `catalog_fold_arr_v1` calls `catalog_fold_v1` the same way); because the fold backs five generated columns, `SET search_path = pg_catalog; INSERT INTO public.producers …` raised `function f_unaccent(text) does not exist`. It failed CLOSED (a loud error, never a wrong fold), so it was availability, not correctness. The fix is exactly TWO `ALTER FUNCTION … SET search_path = pg_catalog, public`: output byte-identical, but `proconfig` is part of `pg_get_functiondef`, so it moved the shared fold identity (prod measures `fold1:48ee6fc9…`) and shipped as a coordinated deploy with the catalog-maintenance side. ⚠️ **Do not pin `f_unaccent` as well**: it fixes nothing and moves the shared fingerprint again (that scope difference once caused a cross-side identity disagreement). Details: `docs/dev/proposals/wine-catalog-implementation.md` § OPEN DEFECT, resolved further down that section.

⚠️ **VERSIONED IN THE NAME, and that is load-bearing.** Replacing an `IMMUTABLE` function's body does **NOT** recompute existing `STORED` generated values — Postgres trusts the immutability contract and never re-runs it. A semantic change is therefore `catalog_fold_v2` **plus a column rewrite**, never an edit to the v1 body; editing in place leaves stored folds silently disagreeing with freshly-written ones.

🔒 **The four blank-name CHECKs are CONTRACT SURFACE, and changing one is a contract event.** `20260725220000` § 3 moved them from `btrim(x) <> ''` to `catalog_fold_v1(x) <> ''` — strictly stronger, so a value of only zero-width or control characters that used to insert now fails. That shipped with no surface and no version bump because "shape" was undefined in the import contract; it now is (the **rejection-surface test** — root CLAUDE.md and the RFC § Catalog write ownership). ⚠️ **A stricter predicate is an AVAILABILITY change, not a matching one**: rows become non-insertable, and an import batch is all-or-nothing, so one unedited name rolls back the batch. Enforced by `scripts/check-catalog-contract-checks.mjs` against the committed snapshot `prisma/catalog-contract-checks.json`, wired into `check-schema.yml`. Regenerate a deliberate change with `--write` against a migrated DB; a new **or changed** constraint lands as `UNCLASSIFIED` and fails the gate until scoped — scope is a property of the *transition*, so it is re-earned rather than inherited.

🔒 **The snapshot hashes every FUNCTION a CHECK calls, because `pg_get_constraintdef` records the call and not the callee.** ⚠️ Measured: `CREATE OR REPLACE`-ing `gtin_check_digit_ok` to return a constant made `product_eans` accept check-digit-invalid barcodes while the constraint reprinted byte-identically and the gate said "22 constraints match". Dependencies are resolved via `pg_depend` (never by parsing predicate text — that fails open) and hashed with `pg_get_functiondef`; an absent record fails the gate.

🔒 **The five GENERATED COLUMNS carry the same blind spot, and it bites harder.** `generation_expression` records the *call*: swap the fold body and the expression is byte-identical while every new row is keyed differently. ⚠️ Measured — after a swap, `Château X` stored `name_folded = 'CHÂTEAU X'` instead of `chateau x`, silently re-keying `producers.name_folded`, the producer matching key. Worse than the CHECK case because Postgres never recomputes STORED values, so old and new rows disagree with no error. The snapshot records all five columns + their fold hashes (via `pg_depend` → `pg_attrdef`). ⚠️ `grapes_folded` depends on `catalog_fold_arr_v1`, which **no CHECK references** — it was entirely uncovered until this landed.

⚠️ **These four predicates are now FOLD-DEPENDENT, which is what makes the fold-identity handshake load-bearing rather than a separate concern.** Before `20260725220000` they were facts about Postgres builtins either side could reason about alone; they are now facts about `catalog_fold_v1`, so their *meaning* changes if the fold diverges — not merely what they match. The handshake was pulled forward out of phase 4 for exactly this reason (2026-08-11).

🔒 **Whitespace is canonicalized in the DATABASE, not the app.** The app trims (`requiredName` → `scrub`), but that guarantee is TypeScript-only and every non-app writer bypasses it — direct SQL, the import path, any seed tool. ⚠️ `btrim` strips **only ASCII spaces** and PG's `\s`/`[[:space:]]` do **not** match U+00A0, so `btrim` alone is not a whitespace normalizer: `btrim(E'x\t')` and `btrim(E'x ')` both keep the character. The blank-name CHECKs route through the fold for the same reason — before this migration a tab-only, newline-only or NBSP-only name passed `btrim(name) <> ''`. Pinned by `catalog-schema-integration.mjs` § 1b (11 fold-equal variants + 4 must-stay-distinct + a round-trip + paired rejects; verified to fail under three mutations, including the plausible btrim-only partial fix).

🔒 **The fold lowercases LAST** (corrected in `20260725140000_catalog_fold_order`, preserved by v1). `f_unaccent` is `unaccent` with no `lower()`, and **some unaccent expansions produce capitals**, so lowercasing first lets uppercase survive into the folded value: `f_unaccent(lower('Cuvée № 5'))` → `cuvee No 5`, `f_unaccent(lower('Toro Loco®'))` → `toro loco(R)`. ⚠️ **Trigram search never reveals this** (pg_trgm lowercases internally) — what breaks is every **exact-equality / prefix / dedupe** comparison on a folded column, which is case-sensitive: `'Cuvée № 5'` and `'Cuvee No 5'` folded UNEQUAL. That hits `findProducerByExactName` and, critically, the phase-5 **exact-match-only legacy backfill**. Pinned by `catalog-addflow-integration.mjs` § 1.

- **Never write them.** The generated client exposes them as optional inputs, but Postgres rejects any value with `428C9` ("cannot insert a non-DEFAULT value" / "can only be updated to DEFAULT"). A loud runtime error, not silent drift.
- Their `@default(dbgenerated("…"))` strings in `schema.prisma` must match the migration expression **character-for-character**. The check-schema gate does catch a mismatch (verified: corrupting one produced `[*] Altered column grapes_folded (default changed from …)`).
- ⚠️ **Widening a folded source column fails the deploy.** `ALTER COLUMN "name" SET DATA TYPE VARCHAR(300)` — the kind of additive change the destructive-changes rule above says flows through automatically — raises `cannot alter type of a column used by a generated column`. To widen `producers.name`, `wine_products.name`, or either `region`: drop the generated column, alter the type, re-add the generated column, in one hand-written migration.

**`wine_vintages_product_year_key` is `UNIQUE NULLS NOT DISTINCT (product_id, year)`** — one row per year *and* only one NV (null-year) row per product. The `@@unique([productId, year], map: …)` in `schema.prisma` is **deliberately weaker than what ships** (Prisma has no `NULLS NOT DISTINCT` syntax); it attests the constraint exists and the migration supplies its strength. 🔒 **Never change that line's column list.** Prisma would emit `DROP INDEX` + `CREATE UNIQUE INDEX`, and the recreated index would lose `NULLS NOT DISTINCT` — silently permitting unlimited duplicate NV rows. On prod (where `@@unique` materialises as a table CONSTRAINT) the emitted `DROP INDEX` hard-fails instead, converting a silent regression into a failed deploy — but don't rely on that. Removing just the `map:` is only a `RenameIndex` and is safe.

**🔒 Catalog search orders by a GiST KNN distance; equality is served by a covering B-tree.** Add-time search uses `col <->> catalog_fold_v1($1)` with a `LIMIT`, so the index returns the nearest rows directly and cost is bounded by the limit rather than by how many rows match. ⚠️ **Operator and operand ORDER must match** — `column <->> query` and its commutator `query <<-> column` both plan an Index Scan (~4.9 ms); the mismatched pairings `column <<-> query` / `query <->> column` seq-scan the whole table (~116 ms over 60,001 rows) while returning correct rows. `<<->` is the declared commutator of `<->>` (pg_operator), so it is NOT a forbidden operator — it is usable only with the query on the left. Same operand-order trap as the GIN `<%`/`%>` pair. `<->>` is exactly `1 - word_similarity`, so ranking and typo tolerance match the GIN `<%` form this replaced.

**Why it replaced the GIN `<%` filter:** `<%` at threshold 0.3 is not *selective* — the candidate count scales 1:1 with the catalog. Measured on PG16: a "selective" multi-word producer name still admitted 25,691 rows (8.5% of a 300k catalog), the **heap recheck** dominated (22 ms of a 163 ms query), and latency grew linearly with catalog size — 34 ms at 60k, 352 ms at 300k. Under load it became an outage rather than a slowdown: 50 concurrent searches produced 15 hard pool-timeout failures, 100 produced 66. The 0.3 threshold is now applied as a **post-filter** on the handful of rows KNN returns, which also removes the `SET LOCAL pg_trgm.word_similarity_threshold` GUC — and with it the interactive transaction that pinned a pool connection for each in-flight search.

**The GIN indexes are REPLACED by covering B-trees**, not kept: a trigram index is the wrong structure for `=`, and measured on the REAL query the planner chose GiST (0.544 ms / 130 buffers) over a bare B-tree — only `(name_folded, id) INCLUDE (status)` wins on its own, as an Index Only Scan with zero heap fetches (0.125 ms / 4 buffers). Nothing issues a `%`/containment query, so GIN had no live consumer. GiST costs roughly 2x the size and more write maintenance; both were measured as immaterial against the phase-4 batch ceiling. Canonical query + the full rationale: `lib/catalogSearch.ts` and `20260725160000_catalog_gist_knn`.

**Audit tables are append-only in the database, not by convention.** `staff_role_audit` and `catalog_audit` carry triggers rejecting `UPDATE`/`DELETE` and overwriting any supplied `created_at` with the server clock (blocking mutation alone still permits backdated inserts). Rows are written only as part of the transaction that changes what they describe. **Restricting the runtime DB role to `SELECT`/`INSERT` on these two tables is the stronger control and is an operator-level change, not a migration** — the triggers stop the application role, not a superuser.

**The last admin cannot be removed by any path.** A `BEFORE DELETE OR UPDATE OF role` trigger on `staff_roles` refuses any change leaving zero admins — covering **deletion and demotion**, since demoting the sole admin deletes nothing and a delete-only guard never fires. A separate `BEFORE DELETE ON users` trigger appends the cascade's revoke audit row (`actor_id` NULL, reason `'account deletion'`) so an account deletion still leaves history; it hangs off `users`, not `staff_roles`, because on `staff_roles` it fired for *every* role-row deletion and stamped deliberate revokes as account deletions too. All trigger bodies are schema-qualified (`public.…`) with a pinned `search_path`, so a same-named TEMP table cannot shadow the tables they read. Both the trigger and `lib/staffRole.ts` take the **same** advisory lock — `hashtext('verre:staff_roles:admin')`; if those two keys ever diverge, each path serializes only against itself and the delete-vs-revoke race reopens (it produced zero admins in 8/10 trials before the fix). Consequence: **a sole admin cannot delete their own account** until they grant admin to someone else.

**Bootstrap + recovery is a direct-DB INSERT — deliberately not a script and not an endpoint.** Granting a role requires `staff.grantRole` (admin-only), which is a chicken-and-egg for the first admin and for the locked-out case. An in-app "recover admin access" route would *be* the privilege-escalation hole, so recovery requires DB access — already the highest trust level in the system. That is also what makes the database's unconditional last-admin refusal tenable: there is always an escape hatch, so the guard never needs an in-app override.

Ids are environment-specific (prod ≠ local), so nothing is committed. Run per environment, substituting the real id for `<id>`.

🔒 **These two recipes are EXECUTED BY `scripts/tests/catalog-schema-integration.mjs`** (§ 18), which extracts them from this file by the `-- @recipe:` markers below and runs them against a real database. That is deliberate: three successive prose versions of the promotion guard shipped subtly broken while every suite stayed green, because documented SQL had no gate. Edit these blocks and the test runs your edit — so keep the markers intact, keep `<id>` as the only placeholder, and expect CI to fail if a recipe stops being correct.

```sql
-- @recipe:bootstrap
-- 🔒 ONE TRANSACTION. The audit row is NOT optional: a grant without it leaves
-- no record of who created the first admin, which is the one fact this table
-- exists to answer. Wrapping both makes a half-applied bootstrap impossible.
BEGIN;
  INSERT INTO staff_roles (user_id, role) VALUES (<id>, 'admin');
  -- actor_id NULL + reason 'bootstrap' is the documented pairing for
  -- system-minted privilege (no human granted it). created_at is server-forced.
  INSERT INTO staff_role_audit (subject_id, role, action, actor_id, reason)
  VALUES (<id>, 'admin', 'grant', NULL, 'bootstrap');
COMMIT;
-- @endrecipe

-- @recipe:promote
-- Promoting an existing curator to admin. ONE statement, inside a DO block.
--
-- 🔒 THE VERIFICATION MUST USE THIS STATEMENT'S OWN AFFECTED-ROW COUNT. Two
-- earlier versions of this recipe were both silently wrong, so the shape below
-- is deliberate:
--   1. Checking "is the user now an admin" passes for someone who was ALREADY
--      an admin — a mistyped id pointing at an existing admin committed with no
--      audit rows written at all.
--   2. Counting matching audit rows in the TABLE passes on a re-run, because it
--      sees the rows the FIRST successful promotion left behind. Reproduced:
--      promote a curator, run the recipe again against the now-admin user, and
--      it commits happily on the two historical rows.
-- `ROW_COUNT` is scoped to the statement just executed, so it cannot be fooled
-- by history or by prior state. Everything is in one DO block because ROW_COUNT
-- is only readable inside PL/pgSQL, immediately after the statement.
--
-- Also resets granted_by/granted_at: the row is REPLACED (user_id is the PK), so
-- keeping the curator grant's provenance would misattribute the admin grant.
DO $$
DECLARE
  promoted int;
BEGIN
  UPDATE staff_roles
     SET role = 'admin', granted_by = NULL, granted_at = now()
   WHERE user_id = <id> AND role = 'curator';
  GET DIAGNOSTICS promoted = ROW_COUNT;
  IF promoted <> 1 THEN
    RAISE EXCEPTION
      'no curator grant for user <id> (updated % rows) — wrong id, or already an admin?',
      promoted;
  END IF;
  -- Both halves, or the audit implies the person held admin AND curator at once.
  INSERT INTO staff_role_audit (subject_id, role, action, actor_id, reason)
  VALUES (<id>, 'curator', 'revoke', NULL, 'superseded by admin'),
         (<id>, 'admin',   'grant',  NULL, 'bootstrap promotion');
END $$;
-- @endrecipe

-- Inspect current grants (ids only — resolve names in the app; don't dump PII
-- into operator logs).
SELECT user_id, role, granted_by FROM staff_roles ORDER BY role, user_id;
```

Everything after the bootstrap goes through the in-app path (`lib/staffRole.ts` `grantStaffRoleAs` / `revokeStaffRoleAs` / `demoteToCuratorAs`), which audits both halves of a transition and enforces authorization inside the write transaction.

✅ **`category` is constrained by the `categories` table** (`20260811215655`). Before it, the composite FK `(category, style)` → `category_styles` was the only guard — and it is **MATCH SIMPLE**, so it skipped its check whenever either column was null, and `style` is nullable. Measured on both `wines` and `wine_products`: `category='spirit', style='grappa'` rejected, `category='spirit', style=NULL` **accepted**. Same trap the `vintageId`/`productId` pair already guards against with an explicit CHECK, never applied here.

🔒 **Adding a category is an INSERT, not a migration**: one row in `categories`, then its styles in `category_styles`. ⚠️ **A `CHECK (category IN (SELECT …))` is not legal** — Postgres forbids a subquery in a CHECK — and `category_styles` can't be the FK target because its PK is the *pair*. Hence a table. `style` stays nullable on purpose: "known wine, unknown style" is a supported state, so `NOT NULL` on `style` was rejected as the fix. The two FKs are complementary — the composite one rejects a wrong style *for* a category, the single-column one rejects the category.

**A `WineProduct` can never be created in a single statement.** Deferred constraint triggers enforce "every product has exactly one lead producer" at COMMIT, including at creation — so a bare `prisma.wineProduct.create()` always raises `has no lead producer`. Product + its `product_producers` lead row must commit in one `$transaction`. That is the invariant working, not a bug. Swap ordering traps (demote-then-promote; promotion is an UPDATE, not an INSERT) are documented in the migration's § 6.

## 🔒 Hand fixes of the catalogue, bottle links or saves take the catalogue gate

Any hand-run transaction (psql, an operator script) that writes the catalogue tables, `catalog_review_items`, a bottle's link or copied details (`wines.product_id` / `vintage_id` / the snapshot columns), `bookmarks` or `blind_saves` takes the catalogue gate SHARED as its FIRST lock, like every app writer (`lib/catalogLock.ts`): a catalogue delivery holds it exclusively and must never interleave with a hand fix. And it marks the change's origin, so the change journal (catalogue import, release 2) records it as staff rather than `other` when it is our checking work:

```sql
BEGIN;
SELECT current_setting('lock_timeout') AS previous_lock_timeout \gset
SET LOCAL lock_timeout = '3s';                        -- bounded, like the app's wait
SELECT pg_advisory_xact_lock_shared(1986224500, 1);   -- the catalogue gate (CATALOG_LOCK_CLASS, CATALOG_GATE_KEY); a timeout = a delivery is applying: try again later
SELECT set_config('lock_timeout', :'previous_lock_timeout', true);
SELECT set_config('verre.catalog_origin', '{"kind":"app","actor":"staff"}', true);   -- omit for a migration-like fix (origin `other`)
-- … the fix …
COMMIT;
```

🔒 **Merges and unmerges go through the import, always** (ruled 2026-12-22): the delivery carries every link, year and EAN change (the import refuses a merge that leaves one out), and the import does the rest. By hand only in an emergency when the import can't be used, and then with the gate EXCLUSIVE: the same recipe with `SELECT pg_advisory_xact_lock(1986224500, 1);` in place of the `_shared` line, the same 3 s timeout (here a timeout can also mean an app write is in flight: try again), and WITHOUT the line that restores `lock_timeout`: the 3 s must bound every later lock wait too, because while the script waits, every gated app write is refused. Shared, it doesn't wait for the app's writers, and adding a year reads the wine's status without locking its row (`lib/catalogAddFlow.ts`): the merge can commit between that read and the insert, and the year lands under the merged-away wine (found by reading the code, 2026-12-22, not reproduced). App writes wait at most 3 s for the gate, then answer busy, so run it as ONE prepared script (`psql -v ON_ERROR_STOP=1 -f`), never typed into an open transaction. By hand, all of this is yours, in the same transaction except the last:

- the children (the rules below), and for an unmerge the ones that go back;
- the `catalog_audit` row of every merge and unmerge, a merge's with its `prior_status` (without it a later unmerge restores `confirmed`);
- the copied details of every bottle and the label of every save that now resolves elsewhere, and the line-up bump;
- after COMMIT, the search rebuild (`docs/dev/deployment.md` § Catalogue search).

A fix that changes copied details bumps `sessions.lineup_revision` of every moment holding an affected bottle (the El Carner fix of 2026-11-27 did).

🔒 **Our own catalogue changes follow the import's rules** (contract v1 § 5; promised to the catalog-maintenance side 2026-12-03, reply 10): a hand fix now and the user-entry checking tool later move nothing on their own, and every consequence goes in the SAME transaction, so the journal shows each entity changed. A producer merge re-points every wine link to the survivor in that transaction; a wine merge leaves the loser no live year (every year moved to the survivor, or merged into its same year) and no EAN, and an unmerge names the years, EANs and producer links that go back (clearing the pointer brings nothing back; a year merged into the survivor's is unmerged with its wine, or it would point at another wine's year); a producer is never retired while it has live wines (search would hide them all). The checking tool's rules are agreed with that side before it is built.

🔒 **Deleting junk** (same reply): we may delete only a user-created entry that is still `provisional` (the data side never delivered into it) and that nothing uses (the keys refuse a delete while a bottle, a save, a year, a producer link or a merge pointer still points at it). Never an entry the data side delivered or confirmed. No notice per delete: the journal's `delete` and `catalog_purged` are the record, and a delete outside this rule is a finding on their side. Note the WHY in `docs/dev/catalog-manual-deletions.md`.

## 🔒 `product_producers.product_id` is ON DELETE CASCADE — deliberately

**Ruled 2026-07-26 (Simon): we KEEP it.** Recorded because the data side's mirror
of this schema uses `RESTRICT` on both `product_producers` FKs, and a shared-contract
reading would otherwise treat ours as the accident. It is the opposite: theirs is
Prisma's default for a required relation (never a decision); ours is a decision with
a comment in `20260725090000_wine_catalog_schema/migration.sql` explaining it.

**Why it must stay CASCADE:** the staff hard-purge deletes a product and its join
rows in one transaction. The exactly-one-lead constraint trigger is `DEFERRABLE
INITIALLY DEFERRED` (fires at COMMIT) and its carve-out in
`catalog_product_requires_lead` returns quietly when the parent product is already
gone. That whole design assumes the join rows disappear WITH the product. Switching
to `RESTRICT` would force the purge to sequence deletes by hand — which is precisely
what the cascade exists to avoid.

**Not a hole to accept:** a `product_producers` row cannot outlive its product, so
removing it alongside is cleanup, not loss. (The producer survives; what goes is the
fact that *this* producer made *this* product — worthless once the product is purged.)

⚠️ For the record, our catalog FK shape is **9 forward FKs, 8 `NoAction`, 1 `Cascade`**
— the single `Cascade` is this one. An earlier claim that "every catalog-referencing
FK is NoAction" was false and is corrected in `e2b9247`. Since the catalogue model change
(step 2) `bookmarks` adds two more, both `NoAction`: **11 keys into the catalogue, 10
`NoAction`, 1 `Cascade`**.

🔒 **The FK pin** (`scripts/check-catalog-inbound-fks.mjs`, in `check-schema.yml`): every
FK whose TARGET is one of the five catalogue tables must be `ON DELETE NO ACTION`, except
this one, which must stay `CASCADE`, and none may be `DEFERRABLE` (a deferred key is checked
at COMMIT, so a replace that deletes and reloads an id would no longer fail on a link
committed during its load; the catalogue-maintenance side's report refuses one too). It finds the keys from `pg_constraint` by target,
never from a list, so a table that links into the catalogue later is covered the day it
lands (negative control: `catalog-schema-integration.mjs` § 22 commits a CASCADE, a
SET NULL and two DEFERRABLE keys and requires the pin to fail). Why: a hard purge clears or redirects every
reference itself and never deletes user history, and the catalogue-maintenance side's
replace mode needs a link committed during its load to make the delete FAIL; CASCADE
would delete a craving, SET NULL would clear it silently. Changing a key into the
catalogue is a ruling, announced, with the pin updated in the same change.

## Catalogue model change: the expand migrations (`20261119160000`, `20261119160100`)

Additive (`docs/dev/proposals/wine-catalog-model-change.md` § 12 step 2): the previous release runs on it during the rolling deploy. What `migrate diff` cannot see, all pinned by `catalog-schema-integration.mjs` § 22 (`scripts/tests/model-change-expand-section.mjs`):

- 🔒 **Two partial uniques are deliberately NOT in the datamodel**: `bookmarks_user_product_vintage_key` (`(user_id, product_id, vintage_id) NULLS NOT DISTINCT WHERE product_id IS NOT NULL`, one craving per wine, a purged bookmark exempt) and `ratings_standalone_wine_id_key` (`(wine_id) WHERE session_id IS NULL`, one rating per standalone occurrence; strictly one SESSION-LESS rating per bottle, since prod also holds 4 legacy session ratings written before ratings carried a session). An `@@unique` cannot carry a `WHERE`, so declaring either would make the drift gate ask for a different index; § 22 compares their `pg_indexes` definitions byte for byte. Same treatment as the older `(user_id, wine_id, session_id)` partial unique on ratings.
- **`wines.origin` is nullable until the contract step** and filled on INSERT by the trigger `wines_origin_default` (from `session_id`, NULL only), because the previous release writes wines without it. Never infer standalone from `session_id IS NULL` (orphaning).
- **`bookmarks.wine_id` is nullable but its key stays `ON DELETE CASCADE`**, and `bookmarks_user_id_wine_id_key` (a CONSTRAINT on prod, an INDEX in the chain) is untouched until the contract step, which drops it with `DROP CONSTRAINT IF EXISTS` + `DROP INDEX IF EXISTS`.
- **The backfill lives in the migration** between `-- @recipe:model-change-backfill` and `-- @endrecipe`, one statement per `-- @step`, fill-only except `snapshot`, which re-derives colour / sparkling where they no longer derive to `style` (one direction, ruled in the spec § 8a.0: the previous release's PATCH mirrors `style` only). `scripts/backfill-model-change.mjs` reads and re-runs it on release day (dry run by default) once the old instances are gone, and refuses unless the file's sha256 is the checksum the database recorded; never retype it elsewhere. The § 0 refusal is a second recipe (`model-change-refusal`), driven by § 22.
- **Contract v3** (`contractVersion` 3 in `catalog-contract-checks.json`): `wine_products.country` (origin) / `description` / `vinification`, the inline 249-code CHECK on it and on `producers.country` (§ 22 compares both lists with `COUNTRY_CODES` both ways; adding a code is a migration and a contract event), the two texts not blank through the fold. `catalog_review_items` (its own migration, `20261119160100`, so the expand migration never locks `users`) holds catalogue ids with NO key (polymorphic): the catalogue-maintenance side's replace mode locks it, and any new such table is told to them. Since 0.2.0 build 2 (`20261127120100_catalog_abv_reports`, the columns agreed with that side) it also holds reported alcohol: reason `user-abv`, `abv` DECIMAL(4,2) 0 to 25 present iff that reason (`catalog_review_items_abv_check`), only on a vintage (`catalog_review_items_abv_vintage_check`), `reported_by` → `users` SET NULL (the value stays), and the partial unique `catalog_review_items_open_abv_key` `(entity_id) WHERE reason = 'user-abv' AND resolved_at IS NULL` (not in the datamodel: one open report per vintage, the first value wins, and the index serves every read's lookup). A wrong report is cleared by hand, inside the catalogue-gate recipe (§ Hand fixes … take the catalogue gate): `UPDATE catalog_review_items SET resolved_at = now(), resolved_by = <id>, resolution = 'staff' WHERE reason = 'user-abv' AND entity_id = '<vintage>' AND resolved_at IS NULL` frees the year (a closed report never changes again: the report guard, `20261201090000`). 🔒 A year whose alcohol CHANGES settles its open report in the SAME transaction (`20261128120000_catalog_abv_report_settle`, asked by the catalogue-maintenance side, ruled in the database so every writer is covered; widened by `20261202090000_catalog_abv_settle_any_change`, asked by that side and ruled for any writer: an import, our staff by hand, a curator tool later): the trigger `wine_vintages_abv_settles_report` (AFTER UPDATE OF abv, per row, `WHEN (OLD.abv IS DISTINCT FROM NEW.abv AND NEW.abv IS NOT NULL)`: NULL to a value or a value to a DIFFERENT one, compared numerically (12.5 = 12.50); the same value again or a clear to NULL never) sets `resolved_at = now()`, `resolution = 'value-set'` and leaves `resolved_by` NULL (a NULL resolver does not prove a delivery settled it: a hand resolution looks the same once its resolver's account is deleted). Off wherever triggers are off; it runs as the caller, so the role updating `wine_vintages` needs UPDATE (`resolved_at`) and SELECT (`entity_id`, `reason`, `resolved_at`) on `catalog_review_items`, even when no report matches. A purge deletes each vintage BEFORE its review items, the trigger's lock order for that year (the other order deadlocked; pinned by `catalog-cravings.mts` § 38f). It fires for any UPDATE naming `abv` (an upsert's `DO UPDATE SET abv` too), never for a delete and reload of the same id (no key on `entity_id`: that report stays open). Named residuals (accepted 2026-11-28): a report stays open when its insert saw the year's abv NULL and the trigger's update did not see the report (after the commit every catalogue read shows the delivered value, a bottle's snapshot keeps what it saved; the next change of that value settles it, or clear it like a wrong one), and a second report on a year whose open report the delivery's trigger already touched WAITS for the delivery's transaction to finish, inside the bottle write (a commit lets the stale insert create a new open report, a rollback keeps the original and ignores the second; its transaction limit: 10 s in a moment, Prisma's 5 s default on a check-in; keeping an update short is the writer's job, the planned import endpoint caps a batch at 1,000 rows). The report writer deliberately takes no row lock on the year. `migrate diff` and the CHECK snapshot don't see a trigger: `catalog-schema-integration.mjs` § 23 pins its behaviour and shape. ⚠️ A trigger on a catalogue table changes the schema fingerprint that side's deliveries assert: they get the commit before it deploys.
- `bookmarks` is in the contract gate's `KNOWN_NON_CATALOG` (its keys into the catalogue are in the FK snapshot) and in the session-record CHECK snapshot (its link CHECK).
- **`blind_saves`** (`20261120120000_blind_saves`, build step 5, additive): a save of a bottle hidden from its saver (ruled 2026-11-20), and all that is stored while it is hidden. Its own `id` sequence (the remove key `m<id>`, the list tiebreak), unique (user_id, wine_id); user and bottle CASCADE (an old instance's wine DELETE keeps working), `session_id` (the bottle's moment, kept like a craving's) NO ACTION, `item_id` (the post it came from) SET NULL. The same migration adds `bookmarks.source_item_id` (→ feed_items SET NULL). No key into the catalogue. Written only by `lib/cravings.ts`.

## Catalogue search (`20261121180000_catalog_search`, model change step 7b)

Three VERRE-OWNED tables feed the every-word search (`lib/catalogSearch.ts` `searchBottles` / `searchProducers`; the rules in `lib/CLAUDE.md`). The catalogue tables are untouched.

- **`catalog_search_docs`** (one row per `wine_products` row, every status and scope: the read filters live), **`catalog_search_producer_docs`** (one per `producers` row), **`catalog_search_words`** (every lexeme of both, `ndoc` = LIVE docs holding it, 0 for a word only rejected / archived / owned entries or none hold, a trigram GiST for typo lookups). `migrate diff` sees the tables, the GIN / GiST indexes and the primary keys; it does NOT see the tokeniser function `catalog_search_words_v1` or the words column's `COLLATE "C"` (Prisma has no collation attribute and its differ ignores one: verified clean 2026-11-21). 🔒 The collation is load-bearing: the prefix check is a byte-order range on the primary key.
- 🔒 **The tokeniser `catalog_search_words_v1(folded text)` is versioned in the name, like the fold**: one definition for docs and queries, parser-free (`pg_c_utf8` `[[:alnum:]]`, dots and apostrophes dropped), never named `catalog_fold_*` (that prefix is catalogue contract surface). A change is a `_v2` + a rebuild, never an edit of v1 (the stored word arrays would silently disagree with new queries).
- 🔒 **NO foreign keys**: a stale doc is never served (the read joins the catalogue live), and an inbound key would join the FK pin and force delete ordering on every writer. So these are three more tables that hold catalogue ids WITHOUT a key, which the catalogue-maintenance side must hear about (the standing rule above, `catalog_review_items`); unlike that table they need no lock during a load: a replace that deletes a product only leaves its doc behind until the next rebuild, and the read never shows it.
- **The build is the migration's `-- @recipe:catalog-search-build` block** (one statement per `-- @step`, staged into temp tables, words BEFORE docs, the "source gone" deletes AFTER the upserts). `scripts/lib/catalogSearchRebuild.mjs` reads and re-runs it; never retype it. State 2 applies once it has shipped: never edit the file, markers included.
- 🔒 **Every night by itself** (`.deploio.yaml` `rebuild-catalog-search`; an API import needs nothing by hand). By hand only **after a load written behind our writers** (it writes producers / products behind our writers' back, so its new wines are unfindable until then) and on release day once the previous release's instances are gone (they mint without docs): `npx tsx scripts/rebuild-catalog-search.mts` (dry run = the drift report: missing, stale and different docs, ids only) then `--apply --expect-db <host>/<db>` (refuses unless the file's sha256 is the recorded checksum; about 10 s on the full catalogue, dev DB 2026-11-21; never truncates, never deletes a word; searches are not blocked). `docs/dev/deployment.md` § Catalogue search.
- ⚠️ **The word list's trigram GiST is `gist_trgm_ops(siglen=256)` in the migration but plain `gist_trgm_ops` in `schema.prisma`**: Prisma can't express operator-class parameters (with the parameter the schema check reports drift; without it Prisma ignores the parameter, so `migrate diff` is clean). An index change on `catalog_search_words` generated by Prisma would silently drop it: the default 12-byte signature made every typo lookup read the whole index (8.7 ms instead of 1.0, dev DB 2026-11-22). Pinned by the bottle suite (§ 8).

## The change journal + the import tables (catalogue import, `20261201090000`–`20261201090600`)

Contract v1 with the catalog-maintenance tooling; the whole design: `docs/dev/catalog-import.md`. What `migrate diff` cannot see, pinned by `catalog-schema-integration.mjs` § 24 (`scripts/tests/catalog-import-schema-section.mjs`) and `scripts/tests/catalog-feed-integration.mts` (both in `check-schema.yml`):

- 🔒 **Every committed change to the six catalogue tables is journalled by statement-level triggers** (`<table>_feed_insert|update|delete`, transition tables: one trigger per event) on `producers`, `wine_products`, `wine_vintages`, `product_producers`, `product_eans` and the alcohol reports in `catalog_review_items`, whoever writes: the app, the import, a migration, psql. Sets and EANs journal as their WINE. Off wherever triggers are off (`session_replication_role = replica`, `pg_restore --disable-triggers`): restore rules in `docs/dev/deployment.md` § Catalogue import API. ⚠️ A migration that writes catalogue rows journals them as origin `other`; a large backfill journals one entry per row. ⚠️ The journal triggers of `wine_vintages`, `product_producers` and `product_eans` look up their wine's scope in `wine_products` with a plan PL/pgSQL caches per connection: one made while `wine_products` was nearly empty and reused for a bulk load scans the table once per row (30,000 links: 48 s, sandbox 2026-12-02; over 60 s on a CI runner). Prod's full, analysed table plans the index lookup; a bulk load into an emptied catalogue (a fresh test database) runs `ANALYZE wine_products` after loading the wines, which also drops the cached plan (`catalog-addflow-integration.mjs` § 1b does).
- 🔒 **Numbered at COMMIT** by the DEFERRED constraint trigger `catalog_feed_number` under the one `catalog_feed_counter` row, so a writer must COMMIT at **READ COMMITTED** (the function refuses above it). Never `SET CONSTRAINTS ALL IMMEDIATE` in a catalogue transaction: it fires the numbering mid-transaction, so the counter row is held for the rest of it (every other catalogue COMMIT waits) and a later change of the same entity gets a second entry instead of being coalesced; name the constraints you need (the import names its two lead checks). 🔒 The numbering statement must stay ONE pass with primary-key follow-ups: it runs inside COMMIT, where Postgres applies no `statement_timeout`, and the pending table is empty whenever it is analysed, so any join there is planned for one row (a self-join with a correlated subquery cost 34 s for 1,000 entries; feed suite § 13 pins it under exactly those statistics).
- **TRUNCATE is refused** on the six tables and on the append-only `catalog_feed`, `catalog_purged`, and the three import tables (`*_no_truncate`); `catalog_purged` and the import tables also refuse DELETE.
- 🔒 **A year DELETE takes its alcohol reports with it** (the `catalog_feed_vintages` DELETE branch, after journalling the year: the abv-settle lock order, year then report), whoever deletes it; each report journals its own `delete` + purge record. 🔒 **A shared wine or year never points at a private one** (`catalog_redirect_shared`, triggers `*_redirect_shared`, BEFORE INSERT OR UPDATE OF `links_to`; the release's DO block refuses if a stored row breaks it): nothing private reaches the pull through a redirect.
- 🔒 **No join in the numbering's receipt or purge steps**: the receipt reads one jsonb map of the transaction's numbers, a purge's number is a primary-key update per entity. A join against `catalog_entity_last` with statistics older than a large load was planned as a nested loop over a materialised scan (4,000 receipt rows: 91 s, 2026-12-02; feed suite § 13 pins it with the history analysed before the load).
- **The touch rule** (`<table>_before_update`, replacing `catalog_touch_updated_at`): a primary key never changes, a wine's scope never changes, a year moves only between shared wines, `created_at` never changes (it is on the pull, not journalled), and `updated_at` moves only when an exported field changed (a write that changes nothing keeps it and journals nothing).
- **The report guard** (`catalog_review_items_report_guard`): an alcohol report starts open, on a SHARED year (the pull exports every report); its id, year, reason, value and creation time never change; a closed report never changes and never reopens; an open report has no note. `resolution` (`value-set` from the settle trigger, `not-taken` from the import's `close`, `staff` by hand, `unknown` for reports closed before the release) is set iff the report is closed (`catalog_review_items_resolution_check`, `_pair_check`). A hand clear: the recipe in § Catalogue model change above (`resolution = 'staff'`).
- `catalog_audit` gains an actor (`actor_kind` `user` / `staff` / `import`, the import's session, batch and position: all three on an import row, none on any other; `catalog_audit_import_check` is NULL-safe on purpose) and the lifecycle actions (merge, unmerge, retire, unretire, with `target_id` for merge and unmerge).
- **New tables holding catalogue ids WITHOUT a key** (told to the catalogue-maintenance side, like `catalog_review_items`): `catalog_feed`, `catalog_feed_pending`, `catalog_entity_last`, `catalog_purged`. The import's own: `catalog_import_sessions`, `catalog_import_batches` (the sealed ACKs; the body cleared by `prisma/maintenance/catalog-import-retention.sql`, the slot kept for ever), `catalog_import_reserved_ids` (ids a restore must refuse).
- 🔒 **The two year keys are `ON UPDATE CASCADE`** (`wines_vintage_id_product_id_fkey`, `bookmarks_vintage_id_product_id_fkey`, `20261201090400`): a year that MOVES to another wine (same id) carries its bottles and saves in its own statement. Deletes stay `NO ACTION`. The FK pin (`check-catalog-inbound-fks.mjs`) requires exactly these two to cascade on update.
- **`curator_locked` is gone** (`20261201090500`; its DO block refuses the drop if any value exists, so a skipped precheck fails the deploy instead of dropping data), with `scripts/catalog-columns-update.mjs`. Release 1's client ignores the column (`@ignore`), so the drop is safe during the rolling deploy.
- 🔒 **A migration that takes table locks on the catalogue, the bottles or the saves takes the catalogue gate EXCLUSIVE first** (`SELECT pg_advisory_xact_lock(1986224500, 1)` right after its `lock_timeout`, as 2.1 and 2.4–2.6 do): the previous release's writers hold it shared from their first statement, so none can hold a row lock the DDL waits on while it waits for a table the DDL holds (a mint between its vintage and its bottle against 2.5's key swap deadlocked by construction). A closed session stores its answer (`catalog_import_sessions_result_check`) and its close action is never NULL (`_close_check ... IS TRUE`).
- 🔒 **`catalog_generation`** (`20261201090600`, amendment A1 to contract v1): ONE row (a random `token`, `changed_at`, `reason`), no DELETE or TRUNCATE, its one writer `catalog_generation_bump(reason)` (the import's admission, then the catalogue gate EXCLUSIVE; by rule, the role could UPDATE it), which the restore runbook runs after EVERY restore (`docs/dev/deployment.md`). The handshake's `generation` hashes the token with this table's OID and the database timeline (`lib/catalogApi/handshake.ts`), so ⚠️ never DROP and re-create the table (a new OID is a new generation: the data side re-reads the whole catalogue). Not in `sf1` (not one of the five tables, no trigger of theirs calls it). `catalog_import_sessions.pin_generation` is the fourth pin.
- ⚠️ Every function, trigger and CHECK of these on the five catalogue tables (or called by their triggers) is in the catalogue-maintenance side's schema fingerprint (`sf1`; the import's own tables and `catalog_generation` are not): measured per migration, 2.1, 2.4 and 2.6 move it, and so does `20261202090000` (the settle trigger's condition). A later change to any of them is announced, with the hold and drain (`deployment.md`).

## Schema check (build-time)

`.github/workflows/check-schema.yml` runs `prisma migrate diff` and fails the build if `schema.prisma` and the migrations directory disagree. Don't bypass — either generate the migration via `prisma migrate dev` or roll back the schema change.

The same workflow then applies the real migration chain to a disposable database and runs the **contract-shape gate** (`check-catalog-contract-checks.mjs` — diffs every CHECK on the five catalog tables against the committed snapshot; runs first because it reads schema only and should fail fast), the **FK pin** (`check-catalog-inbound-fks.mjs`, above) plus three suites covering what `migrate diff` cannot see (it ignores objects it can't model): `catalog-schema-integration.mjs` (CHECK bodies, deferred lead triggers, `NULLS NOT DISTINCT`, audit immutability, the bootstrap recipes in this file), `staff-role-concurrency.mjs` (the last-admin race across the app and DB paths), and `catalog-addflow-integration.mjs` (the phase-2 add-flow, plus a **query-plan** assertion — the trigram predicate's wrong spellings return correct rows and merely lose the index, so nothing else can catch them).

## `prisma/maintenance/` — recurring SQL (NOT migrations)

`prisma/maintenance/*.sql` holds idempotent housekeeping SQL run on a schedule via `prisma db execute --file`, distinct from `prisma/migrations/`:

| | `prisma/migrations/` | `prisma/maintenance/` |
|---|---|---|
| Runs | once, in order, tracked in `_prisma_migrations` | recurring, on a schedule, untracked |
| Triggered by | deploy job (`migrate deploy`) | a `scheduledJob` cron in `.deploio.yaml` |
| Gates the deploy | yes (`migrate deploy` failure fails the release) | no (a scheduled-job failure never fails the release) |
| Purpose | schema + one-shot data migrations | recurring idempotent housekeeping (e.g. retention pruning) |

So a maintenance file MUST be idempotent and safe to re-run any number of times — it is NOT a versioned one-shot. Don't put schema changes here (those are migrations). Current file: `cleanup-revoked-sessions.sql` (prunes `user_sessions` revoked >90 days, daily — `auth_sessions` is deliberately NOT prunable from SQL; see `pruneExpiredNativeSessions` in `lib/identityStore.ts`). pg_cron isn't available on Nine's managed Postgres, but Deplo.io's native `scheduledJobs` (cron, same image + env as the app) is — the job `cd /migrate`s like the deploy job. Wired in `.deploio.yaml`; see `docs/dev/deployment.md`.

## Phase 2 data migration (rewire) — historical

`prisma/migrations/20260515011038_rewire_phase2_data/migration.sql` backfilled the new `feed_items` model from the (then-existing) `checkins` tables. Idempotency was guarded via a `_migration_checkpoints` scratch table — both that table and the source `checkins*` tables were dropped in phase 4 (`20260516125827_rewire_phase4_drop_checkins`). The migration file remains in history for audit; do not re-run it. Re-run / partial-failure recovery within its deploy window: `prisma migrate resolve --rolled-back <migration_name>` was the documented escape hatch. Full deploy story (scale to 0 replicas, push merge commit, Deploio runs `prisma migrate deploy`, scale back up): `docs/dev/proposals/rewire.md` §5 + §6 phase 2.

## Hand-added CHECKs on `users` (visibility)

`profile_visibility_chk` (`20260511120000`) and `checkin_visibility_chk` (`20261111200000_you_profile_step4`: NULL or `public-users` / `public-followers` / `public-mutual` / `only-me`, never `public-internet`) are written by hand: `migrate diff` can't see a CHECK, and `users` is in neither CHECK-snapshot gate (`prisma/session-record-checks.json` is the session tables and `moment_privacy`, the catalog snapshot the catalog's). A change to either union (`lib/profileVisibilityShared.ts`) needs a new migration that replaces the CHECK; the predicate is pinned by `scripts/tests/you-profile-integration.mts` § 14. The app also normalises a corrupt stored check-in value to `only-me` (fail closed), so a CHECK drift hides posts rather than leaking them.

## Usernames (`users.username`, `username_holds`, `username_changes`)

`20261114090000_usernames`, design in `docs/dev/proposals/usernames.md` § 3. `migrate diff` sees the column, the two indexes and the two tables (so their `schema.prisma` models carry Prisma's own index / FK names); it does NOT see the CHECK, the functions or the triggers. The you-profile suite § 21 a pins those.

- **`users_username_format_chk`** is byte-for-byte the FORMAT half of the core validator (`isUsernameFormat`, `packages/core/src/username.ts`): lowercase `a-z 0-9 . _`, 3 to 30, no `..`, no dot at either end, at least one letter or digit. Changing one side without the other fails § 21 a (the suite reads the constraint from the catalog and compares it with the validator over a generated table, both ways). 🔒 The RESERVED list is deliberately NOT in the CHECK: it is policy, it changes without a migration, and the operator script may assign a reserved name.
- **Nullable for good.** NULL = has not chosen yet. No later `SET NOT NULL` (a future social sign-up creates the row before the person can choose). `users_username_keep` refuses a value going back to NULL.
- 🔒 **Holds are enforced by triggers on `users`, one function `users_username_hold()`**, because four writers touch the column (Better Auth's own insert, the web register, `lib/username.ts`, the operator script) plus every delete path: `users_username_claim_insert` / `users_username_claim_update` (AFTER, the second `UPDATE OF username`) refuse a name with a live hold by someone else (`ERRCODE unique_violation`, constraint `users_username_held`, so a held name fails exactly like a taken one), release the old name into a 14-day hold for its owner and prune expired rows. Only the most recent old name can be switched back to, but an EARLIER one is not freed by a second rename: its hold loses its owner and clear text and stays until its own date, so a long-used name never changes hands the minute its owner renames twice; `users_username_hold_delete` (BEFORE DELETE) holds a deleted account's name with no user and no clear text (an upsert, so a deletion can never fail on it) and anonymises that user's own rename hold. The period (14 days) lives in that function only.
- 🔒 **The claim triggers are AFTER on purpose.** A claim racing an uncommitted rename or deletion waits on the unique index; an AFTER trigger runs after that wait and, under READ COMMITTED, sees the committed hold. A BEFORE trigger looks before the wait and misses it (the suite's negative control swaps it in and the claim slips through). For the same reason the function REFUSES a username write under any isolation level above READ COMMITTED: never add one inside a `RepeatableRead` / `Serializable` transaction.
- **A moderation block** is a hold with no user, no clear text and `held_until = 9999-12-31` (`USERNAME_HOLD_NO_END`, `lib/username.ts`; a far date rather than `infinity`, which not every client reads). Written by `changeUsername(…, { blockOld })` (`scripts/set-username.mts --block-old`) in the rename's own transaction: without it the trigger holds the old name FOR the renamed person, who could switch straight back. No prune removes it; `--release-hold` does. The table holds hashes only, so it cannot list what is blocked.
- ⚠️ **The triggers are off wherever triggers are off**: `session_replication_role = replica`, `pg_restore --disable-triggers`, a superuser `ALTER TABLE … DISABLE TRIGGER`. A username written that way claims a held name and leaves no hold behind. Restore paths only; see `docs/dev/deployment.md` § Usernames.
- **`UPDATE OF username` fires only for a statement that names the column.** Prisma and Better Auth's adapter send only supplied columns, so counter bumps, profile edits and session writes never run it. A raw `UPDATE users SET … username = username` would.
- **`username_is_held(name, for_user)` / `username_hash(name)`** are the ONE spelling of the hash and of "a live hold by someone else". Both NULLs matter: a sign-up has no user (`for_user` NULL) and a deleted account's hold has none (`user_id` NULL); a NULL-safe comparison would read those as the same owner. The app's pre-check (`usernameTaken`) calls the function instead of retyping it.
- **The hash is a plain SHA-256, weak on purpose** (ruled): it keeps a deleted person's handle out of plain sight in the table and in dumps; whoever holds the database can still test a guess. A keyed hash would move the key into the app, and the database could no longer enforce holds.
- **Lock cost.** One transaction holds ACCESS EXCLUSIVE on `users` through both index builds and the CHECK's validation scan (milliseconds at today's size; `lock_timeout` bounds only the wait). Past roughly 100k users, build the indexes in their own migrations with `CREATE INDEX CONCURRENTLY`.
- 🔒 **Fixture usernames are generated per run** (`scripts/tests/lib/fixtureUsername.mjs`): suites clean up with `DELETE FROM users` against databases that persist between runs, and the delete trigger holds a fixed name for 14 days.

## Moment Visibility (`sessions.public_id` + seven columns, `moment_privacy`)

`20261115120000_moment_visibility`, design in `docs/dev/proposals/moment-visibility.md` § 5. `migrate diff` sees the columns, the unique index and the table; it does NOT see the two CHECKs, the three functions or the three triggers. The CHECKs are in `prisma/session-record-checks.json` (`sessions` had none before; `moment_privacy` is in that gate's table list); the triggers are pinned by behaviour and by shape (`pg_get_triggerdef`) in the you-profile suite § 23 a.

- **`sessions.public_id`** copies `users.public_id`: `DEFAULT gen_public_user_id()` (the same generator and format; the two ids never share a route), the unique index, `sessions_public_id_format_chk`, `sessions_public_id_mint` (BEFORE INSERT, 🔒 ALWAYS overrides a supplied value) and `sessions_public_id_immutable` (`BEFORE UPDATE OF public_id`, so the settings writes, the mirrors and both delete scrubs never fire it). 🔒 It is the one column besides `id` and `deleted_at` a tombstone keeps, and the only NOT NULL one besides `id`: never add it to a scrub.
- **The seven settings columns are nullable** so both delete scrubs can wipe them (so is `link_code`, `20261127120000_moment_link_code`, 0.2.0 build 2: the active link's random code, 32 hex by `sessions_link_code_format_chk` (in `session-record-checks.json`), NULL while off; both scrubs and the scrub gate know it); the defaults (`'friends'`, guests' circles on, place and details off, link version 0, not active) are what a signed-in create gets without naming them. 🔒 Every read treats NULL as closed or off (`lib/momentSettings.ts`). `sessions_visibility_chk`: NULL or `members` / `friends` / `followers` / `verre`.
- 🔒 **`sessions_guest_hosted_closed`** (BEFORE INSERT, `WHEN (NEW.host_user_id IS NULL)`) sets `visibility = 'members'` whatever the insert supplied. It is THE one mechanism that keeps a guest-hosted moment closed: promotion's code does not write the column, an old instance promoting during a rolling deploy is covered, and no insert path can forget. Don't add a second writer. It is INSERT-only on purpose: a host who later deletes their account (`host_user_id` set to NULL by an UPDATE) keeps the moment's setting (ruled), and the runtime freeze (`lib/momentSettings.ts`) stops it from widening.
- **The migration's two one-off statements** sit between `-- @backfill:<name>` / `-- @endbackfill` markers and are run for real, verbatim through `psql`, against four fixture rows by the suite (§ 23 g): tombstones back to NULL, live guest-hosted rows to `members`. 🔒 The second is the ONLY place the display string `'[deleted]'` (a host who deleted their account) is read; nothing at runtime branches on it. State 2 applies once it has shipped: never edit the file, markers included.
- ⚠️ **Both INSERT triggers fire on `COPY`**: a data-only restore without `--disable-triggers` re-mints every moment's public id and closes every host-deleted moment (`docs/dev/deployment.md` § Moment Visibility).
- **`moment_privacy`** (`session_id` → `sessions` RESTRICT, `user_id` → `users` CASCADE, `only_inside`, PK on the pair): keyed by the session's ID because member rows are keyed by a recyclable code and die with the moment. Rows survive a soft delete like `feed_items`; the hard-delete runbook clears them first (`docs/dev/session-deletion.md`). No application reader or writer before step 3.
- **Lock cost.** One rewrite of `sessions` under ACCESS EXCLUSIVE, measured at about 10 ms on a copy of production (42 rows). `lock_timeout` bounds only the wait.

## Rating saves (`20261125234816_rating_saves`, `20261125234900_rating_flags_backfill`)

Tasting feedback 2026-11-25, `docs/dev/rating-saves.md`. Additive (the previous release ignores both). TWO migrations, each in its own transaction: the DDL (the four columns, `rating_versions`, its `wine_id` index), then the backfill, so the row rewrite holds only ROW EXCLUSIVE on `ratings`, never the DDL's ACCESS EXCLUSIVE lock (Codex 2026-11-26). Both run in `migrate deploy` before the new release serves.

- **Three flags on `ratings`**: `five_star_counted`, `one_star_counted`, `note_counted` (NOT NULL, default false): set by the session rate POST the first time the rating reached 5, 1, or a note of more than 5 characters (`char_length`, code points), never cleared; the lifetime counters and the action XP fire only on a flip (count ONCE per rating). The backfill migration (`-- @backfill:rating-flags` … `-- @endbackfill`, run verbatim by `scripts/tests/rating-saves-integration.mts` § 8 over rows written the old way, and checked equal to the same SET over every row): score 5 → five-star on, score 1 → one-star on, `char_length(notes) > 5` → note on, only those rows rewritten (`WHERE`). `lock_timeout` 15 s, above the app's 10 s transaction limit. State 2 once shipped: never edit either file, markers included.
- **`ratings.rating_action_xp`** (INT NOT NULL DEFAULT 0): the rating-action XP actually credited to `users.xp` for this row, refunded by the owner's own clear (`engagementCascadeIn` `ownClear`). Legacy rows 0: their historical XP stays on the user (an aggregate; the award history is unrecoverable).
- **`rating_versions`** (`user_id` → `users` ON DELETE CASCADE, `wine_id` VARCHAR(21) with NO foreign key, `version` INT, `last_op_id` UUID NULL, PK `(user_id, wine_id)`, an index on `wine_id` for the bottle delete's bump and the re-mint's copy): the version of one person's session rating of one bottle. 🔒 Every writer of a signed-in session rating bumps it in the same transaction (one atomic `INSERT … ON CONFLICT DO UPDATE`), the bottle re-mint copies it: CI census `scripts/check-rating-writes.mjs`. No key to `wines` on purpose: bottles are deleted and re-minted, and the row must outlive them. It holds bottle ids WITHOUT a key, like `catalog_review_items`, but no catalogue id, so the catalogue-maintenance side needs no note.

## Schema notes for future features

Columns that exist in the schema but are not yet wired to UI:

- `users.role` — **dead column.** Defaults to `'taster'` and is read by nothing. Don't wire it, don't branch on it, don't extend its value set: account-level staff powers live in `staff_roles` (see below). Not dropped yet — the drop is a destructive migration deliberately left out of the catalog build. (Note the unrelated `SessionMember.role`, which carries the *session* axis `host|co_host|provider|taster` and is heavily used.)
- `wines.category` — extensible drink type beyond wine (beer, spirit, kombucha)

## What doesn't exist (don't invent it)

- **Staff tier lives in `staff_roles`, never on `users`.** Ruled 2026-07-24 for the wine catalog (`docs/dev/proposals/wine-catalog.md` § Open decisions — RESOLVED). Grants are rows: `userId` + `role` (`admin` | `curator`), `grantedBy`, `grantedAt`; `admin` implies `curator`. **Never ship `if (user.role === 'admin')`** — `users.role` is dead (above), and a privilege bit on `users` would sit on the hottest table in the app, reachable by every existing `prisma.user.update` and by Better Auth's own writes into that table. Resolve staff powers from a **fresh DB read** on every check — never cached into a JWT or session, same reasoning as the 🔒 never-cache-`auth()` invariant in `lib/CLAUDE.md`: a cache TTL is a window where a revoked privilege still resolves. A new privileged tier beyond `admin`/`curator` still gets surfaced + threat-modeled first.
