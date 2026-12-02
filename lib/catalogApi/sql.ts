// The three handshake / digest texts, VERBATIM (build plan § 4): they ship in the standalone
// image as code, never read from a file at runtime. 🔒 Never edit a byte: each is pinned by
// its sha256 in scripts/tests/catalog-import-units.mts (appendices A and B = the contract v1
// appendices as signed by both sides 2026-11-30; the fold identity = the block in
// docs/dev/proposals/wine-catalog-implementation.md § Phase 4, which the test reads). A
// change is a new version (sf2, wd2, fold2) agreed with the catalogue-maintenance side.
// String.raw keeps every backslash (the regexes in A, the E-strings in the fold).

// Contract appendix A: the schema fingerprint, version sf1.
export const APPENDIX_A_SF1 = String.raw`SET LOCAL search_path = '';
SELECT pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(
    pg_catalog.string_agg(l.line, E'\n' ORDER BY l.line COLLATE pg_catalog."C"), 'UTF8')), 'hex') AS fingerprint
  FROM (WITH t5 AS (
  SELECT c.oid, c.relname::text AS t FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relname IN ('producers', 'wine_products', 'wine_vintages', 'product_producers', 'product_eans') AND c.relkind IN ('r', 'p')
),
closure AS (WITH RECURSIVE
fn AS (
  SELECT p.oid, p.proname::text AS proname, pg_catalog.pg_get_functiondef(p.oid) AS def
  FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace ns ON ns.oid = p.pronamespace
  WHERE ns.nspname NOT IN ('pg_catalog', 'information_schema') AND ns.nspname !~ '^pg_(toast|temp_)' AND p.prokind <> 'a'
    AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.objid = p.oid
                    AND d.classid = 'pg_catalog.pg_proc'::pg_catalog.regclass AND d.deptype = 'e')
),
direct AS (
  SELECT DISTINCT d.refobjid AS oid, 'dep' AS via
  FROM pg_catalog.pg_depend d
  JOIN t5 ON true
  WHERE d.refclassid = 'pg_catalog.pg_proc'::pg_catalog.regclass AND (
       (d.classid = 'pg_catalog.pg_constraint'::pg_catalog.regclass AND d.objid IN (SELECT oid FROM pg_catalog.pg_constraint WHERE conrelid = t5.oid))
    OR (d.classid = 'pg_catalog.pg_attrdef'::pg_catalog.regclass   AND d.objid IN (SELECT oid FROM pg_catalog.pg_attrdef WHERE adrelid = t5.oid))
    OR (d.classid = 'pg_catalog.pg_trigger'::pg_catalog.regclass   AND d.objid IN (SELECT oid FROM pg_catalog.pg_trigger WHERE tgrelid = t5.oid))
    OR (d.classid = 'pg_catalog.pg_policy'::pg_catalog.regclass    AND d.objid IN (SELECT oid FROM pg_catalog.pg_policy WHERE polrelid = t5.oid)))),
need (oid, via, rank) AS (
  SELECT d.oid, d.via::pg_catalog.text COLLATE pg_catalog."C", 0 FROM direct d JOIN fn ON fn.oid = d.oid
  UNION
  SELECT c.oid, ('called by ' || f.proname) COLLATE pg_catalog."C", 1
  FROM need n JOIN fn f ON f.oid = n.oid
  JOIN fn c ON c.oid <> f.oid AND f.def OPERATOR(pg_catalog.~) ('\m' || c.proname || '\s*\(')
)
SELECT DISTINCT ON (n.oid) n.oid::text AS oid, fn.proname AS n, n.via, fn.def
FROM need n JOIN fn ON fn.oid = n.oid
ORDER BY n.oid, n.rank, n.via COLLATE pg_catalog."C"),
coltypes AS (
  SELECT DISTINCT coalesce(nullif(ty.typelem, 0), ty.oid) AS oid FROM t5
  JOIN pg_catalog.pg_attribute a ON a.attrelid = t5.oid AND a.attnum > 0 AND NOT a.attisdropped
  JOIN pg_catalog.pg_type ty ON ty.oid = a.atttypid
),
lines (line) AS (
  SELECT 'tables|' || pg_catalog.string_agg(t, ',' ORDER BY t COLLATE pg_catalog."C") || '|' || pg_catalog.count(*)::pg_catalog.text FROM t5
  UNION ALL
  SELECT 'col|' || t5.t || '|' || a.attname || '|' || pg_catalog.format_type(a.atttypid, a.atttypmod) || '|' || a.atttypmod::pg_catalog.text
    || '|' || coalesce(co.collname::pg_catalog.text, '') || '|' || a.attnotnull::pg_catalog.text
    || '|' || coalesce(pg_catalog.pg_get_expr(ad.adbin, ad.adrelid), '') || '|' || a.attgenerated::pg_catalog.text || '|' || a.attidentity::pg_catalog.text
  FROM t5 JOIN pg_catalog.pg_attribute a ON a.attrelid = t5.oid AND a.attnum > 0 AND NOT a.attisdropped
  LEFT JOIN pg_catalog.pg_collation co ON co.oid = a.attcollation
  LEFT JOIN pg_catalog.pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
  UNION ALL
  SELECT 'rel|' || t5.t || '|' || c.relkind::pg_catalog.text || '|' || c.relpersistence::pg_catalog.text || '|' || c.relrowsecurity::pg_catalog.text
    || '|' || c.relforcerowsecurity::pg_catalog.text
  FROM t5 JOIN pg_catalog.pg_class c ON c.oid = t5.oid
  UNION ALL
  SELECT 'pol|' || t5.t || '|' || p.polname || '|' || p.polcmd::pg_catalog.text || '|' || p.polpermissive::pg_catalog.text
    || '|' || coalesce((SELECT pg_catalog.string_agg(CASE WHEN r = 0 THEN 'public' ELSE (SELECT rolname::pg_catalog.text FROM pg_catalog.pg_roles WHERE oid = r) END, ',' ORDER BY 1)
                        FROM pg_catalog.unnest(p.polroles) r), '')
    || '|' || coalesce(pg_catalog.pg_get_expr(p.polqual, p.polrelid), '') || '|' || coalesce(pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid), '')
  FROM t5 JOIN pg_catalog.pg_policy p ON p.polrelid = t5.oid
  UNION ALL
  SELECT 'rule|' || t5.t || '|' || r.rulename || '|' || pg_catalog.pg_get_ruledef(r.oid)
  FROM t5 JOIN pg_catalog.pg_rewrite r ON r.ev_class = t5.oid
  UNION ALL
  SELECT 'con|' || t5.t || '|' || con.conname || '|' || con.contype::pg_catalog.text || '|' || pg_catalog.pg_get_constraintdef(con.oid)
    || '|' || con.condeferrable::pg_catalog.text || '|' || con.condeferred::pg_catalog.text || '|' || con.convalidated::pg_catalog.text
  FROM t5 JOIN pg_catalog.pg_constraint con ON con.conrelid = t5.oid
  UNION ALL
  SELECT 'idx|' || t5.t || '|' || ic.relname || '|' || pg_catalog.pg_get_indexdef(i.indexrelid)
    || '|' || i.indisvalid::pg_catalog.text || '|' || i.indisready::pg_catalog.text || '|' || i.indislive::pg_catalog.text
  FROM t5 JOIN pg_catalog.pg_index i ON i.indrelid = t5.oid JOIN pg_catalog.pg_class ic ON ic.oid = i.indexrelid
  UNION ALL
  SELECT 'trg|' || t5.t || '|' || tg.tgname || '|' || pg_catalog.pg_get_triggerdef(tg.oid) || '|' || tg.tgenabled::pg_catalog.text
    || '|' || tg.tgdeferrable::pg_catalog.text || '|' || tg.tginitdeferred::pg_catalog.text
  FROM t5 JOIN pg_catalog.pg_trigger tg ON tg.tgrelid = t5.oid AND NOT tg.tgisinternal
  UNION ALL
  SELECT 'itrg|' || tc.relname || '|' || cc.relname || '|' || con.conname || '|' || tg.tgtype::pg_catalog.text || '|' || tg.tgenabled::pg_catalog.text
    || '|' || tg.tgdeferrable::pg_catalog.text || '|' || tg.tginitdeferred::pg_catalog.text
  FROM pg_catalog.pg_trigger tg
  JOIN pg_catalog.pg_constraint con ON con.oid = tg.tgconstraint
  JOIN pg_catalog.pg_class tc ON tc.oid = tg.tgrelid
  JOIN pg_catalog.pg_class cc ON cc.oid = con.conrelid
  WHERE tg.tgisinternal AND (tg.tgrelid IN (SELECT oid FROM t5) OR con.conrelid IN (SELECT oid FROM t5) OR con.confrelid IN (SELECT oid FROM t5))
  UNION ALL
  SELECT 'fn|' || closure.def FROM closure
  UNION ALL
  SELECT 'enum|' || pg_catalog.format_type(ct.oid, NULL) || '|' || pg_catalog.string_agg(e.enumlabel::pg_catalog.text, ',' ORDER BY e.enumsortorder)
  FROM coltypes ct JOIN pg_catalog.pg_enum e ON e.enumtypid = ct.oid GROUP BY ct.oid
  UNION ALL
  SELECT 'domain|' || pg_catalog.format_type(ty.oid, NULL) || '|' || pg_catalog.format_type(ty.typbasetype, ty.typtypmod) || '|' || ty.typnotnull::pg_catalog.text
    || '|' || coalesce(ty.typdefault, '') || '|' || coalesce((SELECT pg_catalog.string_agg(c.conname || ':' || pg_catalog.pg_get_constraintdef(c.oid), ',' ORDER BY c.conname COLLATE pg_catalog."C")
       FROM pg_catalog.pg_constraint c WHERE c.contypid = ty.oid), '')
  FROM coltypes ct JOIN pg_catalog.pg_type ty ON ty.oid = ct.oid WHERE ty.typtype = 'd'
  UNION ALL
  SELECT 'ext|' || e.extname || '|' || e.extversion
  FROM pg_catalog.pg_extension e
  WHERE e.oid IN (
    -- an extension owning a function the reachable bodies CALL, or a column TYPE …
    SELECT d.refobjid FROM pg_catalog.pg_depend d
    WHERE d.refclassid = 'pg_catalog.pg_extension'::pg_catalog.regclass AND d.deptype = 'e' AND (
         (d.classid = 'pg_catalog.pg_proc'::pg_catalog.regclass AND EXISTS (
            SELECT 1 FROM pg_catalog.pg_proc p, closure WHERE p.oid = d.objid
            AND closure.def OPERATOR(pg_catalog.~) ('\m' || p.proname || '\s*\(')))
      OR (d.classid = 'pg_catalog.pg_type'::pg_catalog.regclass AND EXISTS (
            SELECT 1 FROM t5 JOIN pg_catalog.pg_attribute a ON a.attrelid = t5.oid AND a.attnum > 0 AND NOT a.attisdropped
            JOIN pg_catalog.pg_type ty ON ty.oid = a.atttypid WHERE ty.oid = d.objid OR ty.typelem = d.objid)))
    UNION
    -- … or ANY object the five tables' own objects DEPEND ON directly (an index's operator class — pg_trgm's
    -- gin_trgm_ops —, an operator, a function a default/CHECK/trigger/policy names)
    SELECT x.refobjid FROM pg_catalog.pg_depend dd
    JOIN pg_catalog.pg_depend x ON x.classid = dd.refclassid AND x.objid = dd.refobjid AND x.deptype = 'e'
      AND x.refclassid = 'pg_catalog.pg_extension'::pg_catalog.regclass
    WHERE (dd.classid = 'pg_catalog.pg_class'::pg_catalog.regclass AND dd.objid IN (
             SELECT oid FROM t5 UNION SELECT i.indexrelid FROM pg_catalog.pg_index i WHERE i.indrelid IN (SELECT oid FROM t5)))
       OR (dd.classid = 'pg_catalog.pg_constraint'::pg_catalog.regclass AND dd.objid IN (SELECT c.oid FROM pg_catalog.pg_constraint c WHERE c.conrelid IN (SELECT oid FROM t5)))
       OR (dd.classid = 'pg_catalog.pg_attrdef'::pg_catalog.regclass AND dd.objid IN (SELECT ad.oid FROM pg_catalog.pg_attrdef ad WHERE ad.adrelid IN (SELECT oid FROM t5)))
       OR (dd.classid = 'pg_catalog.pg_trigger'::pg_catalog.regclass AND dd.objid IN (SELECT tg.oid FROM pg_catalog.pg_trigger tg WHERE tg.tgrelid IN (SELECT oid FROM t5)))
       OR (dd.classid = 'pg_catalog.pg_policy'::pg_catalog.regclass AND dd.objid IN (SELECT po.oid FROM pg_catalog.pg_policy po WHERE po.polrelid IN (SELECT oid FROM t5))))
  UNION ALL
  SELECT 'db|' || pg_catalog.pg_encoding_to_char((j->>'encoding')::pg_catalog.int4)
    || '|' || coalesce(j->>'datlocprovider', 'c') || '|' || coalesce(j->>'datcollate', '') || '|' || coalesce(j->>'datctype', '')
    || '|' || coalesce(j->>'datlocale', j->>'daticulocale', '')
  FROM (SELECT pg_catalog.to_jsonb(d) AS j FROM pg_catalog.pg_database d WHERE d.datname = pg_catalog.current_database()) x
)
SELECT line FROM lines) l;
`

// Contract appendix B: the per-table, per-partition digest, version wd1.
export const APPENDIX_B_WD1 = String.raw`-- Appendix B: per-table, per-partition catalogue digest, version wd1 (contract v1).
-- Runs on a database whose five catalogue tables have prod's shape (after the release that drops curator_locked).
-- Rows: (tbl, part, n, digest). part = the first character of the entity id; for product_producers and product_eans,
-- the first character of product_id, so a wine's sets sit in its own partition. Plus one row per table with part = '*':
-- the sha256 over that table's partition digests in part order.
--
-- What it covers: every field on the pull's allow-list (§ 7.3) that lives in these tables, plus status and links_to,
-- plus the producer and EAN sets. A merge or retire without a fact change therefore moves the digest.
-- Not covered, on purpose: created_at, updated_at, lastChange (prod-side bookkeeping, which the delivering side does not
-- hold), the generated *_folded columns, added_by / curated_by (people), scope (filtered instead: only shared entries,
-- as on the pull).
-- Per row: json_build_array(<columns in the order listed>)::text; rows ordered by primary key COLLATE "C"; the text is
-- "<count>\n<row 1>\n<row 2>…", sha256 over its UTF-8 bytes, lowercase hex. Same per-table rule as the delivery
-- digest your load step already recomputes, cut into partitions.
-- Every one of the five tables always has its '*' row, also when it is empty (n = 0, the sha256 of the empty string).
-- ⚠️ A partition with no rows has NO row here (it does not appear with n = 0). Compare the full set of (tbl, part) pairs:
-- a pair present on one side only is a difference (e.g. the only EAN of partition A moved to a wine in partition B).
-- status and links_to are the stored column values (prod's own vocabulary), not the wire's mapped names.
-- Tested 2026-11-30 against the app's migration chain at 18278a0 with curator_locked dropped: a status-only change and
-- an EAN move each move exactly their partitions; a revert restores the digest; updated_at and 13.5 vs 13.50 do not move it.
SET LOCAL search_path = '';

WITH
sp AS (SELECT p.id FROM public.wine_products p WHERE p.scope = 'shared'),
rows_ AS (
  SELECT 1 AS ord, 'producers'::pg_catalog.text AS tbl, pg_catalog.substr(t.id, 1, 1) AS part, t.id::pg_catalog.text AS k,
         pg_catalog.json_build_array(t.id, t.name, t.country, t.region, t.website, t.status, t.links_to)::pg_catalog.text AS r
  FROM public.producers t
  UNION ALL
  SELECT 2, 'wine_products', pg_catalog.substr(t.id, 1, 1), t.id::pg_catalog.text,
         pg_catalog.json_build_array(t.id, t.name, t.category, t.style, t.colour, t.sparkling, t.abv, t.grapes, t.region,
                                     t.country, t.description, t.vinification, t.status, t.links_to)::pg_catalog.text
  FROM public.wine_products t WHERE t.scope = 'shared'
  UNION ALL
  SELECT 3, 'wine_vintages', pg_catalog.substr(t.id, 1, 1), t.id::pg_catalog.text,
         pg_catalog.json_build_array(t.id, t.product_id, t.year, t.abv, t.grapes, t.grapes_override, t.status, t.links_to)::pg_catalog.text
  FROM public.wine_vintages t JOIN sp ON sp.id = t.product_id
  UNION ALL
  SELECT 4, 'product_producers', pg_catalog.substr(t.product_id, 1, 1),
         (t.product_id::pg_catalog.text || E'\t' || t.producer_id::pg_catalog.text),
         pg_catalog.json_build_array(t.product_id, t.producer_id, t.role)::pg_catalog.text
  FROM public.product_producers t JOIN sp ON sp.id = t.product_id
  UNION ALL
  SELECT 5, 'product_eans', pg_catalog.substr(t.product_id, 1, 1), t.ean::pg_catalog.text,
         pg_catalog.json_build_array(t.ean, t.product_id)::pg_catalog.text
  FROM public.product_eans t JOIN sp ON sp.id = t.product_id
),
parts AS (
  SELECT ord, tbl, part COLLATE pg_catalog."C" AS part, pg_catalog.count(*) AS n,
         pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(
           pg_catalog.count(*)::pg_catalog.text || E'\n' ||
           pg_catalog.string_agg(r, E'\n' ORDER BY k COLLATE pg_catalog."C"), 'UTF8')), 'hex') AS digest
  FROM rows_ GROUP BY ord, tbl, part
),
tables AS (SELECT * FROM (VALUES (1, 'producers'::pg_catalog.text), (2, 'wine_products'), (3, 'wine_vintages'),
                                 (4, 'product_producers'), (5, 'product_eans')) v(ord, tbl))
SELECT tbl, part, n, digest FROM parts
UNION ALL
SELECT t.tbl, '*', coalesce(pg_catalog.sum(p.n), 0)::pg_catalog.int8,
       pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(coalesce(
         pg_catalog.string_agg(p.part || ':' || p.digest, E'\n' ORDER BY p.part COLLATE pg_catalog."C"), ''), 'UTF8')), 'hex')
FROM tables t LEFT JOIN parts p ON p.tbl = t.tbl GROUP BY t.ord, t.tbl
ORDER BY 1, 2;
`

// The fold identity (contract § 3 "the query both sides already run"). The trailing SQL
// comment is history kept verbatim: production measures fold1:48ee6fc91dbd9146a23585dd65b65fc4
// since the search_path pin (prisma/CLAUDE.md).
export const FOLD_IDENTITY = String.raw`WITH defs AS (
  SELECT string_agg(md5(pg_get_functiondef(sig::regprocedure)), '|' ORDER BY ord) AS d
  FROM unnest(ARRAY['public.catalog_fold_v1(text)',
                    'public.catalog_fold_arr_v1(text[])',
                    'public.f_unaccent(text)']) WITH ORDINALITY AS t(sig, ord)
), dict AS (                                        -- 🔒 THE EXACT DEPENDENCY, not a template scan
  SELECT 'public.unaccent:' || coalesce(d.dictinitoption,'') || ':'
         || tn.nspname || '.' || t.tmplname AS k
  FROM pg_ts_dict d
  JOIN pg_ts_template t ON t.oid = d.dicttemplate
  JOIN pg_namespace tn ON tn.oid = t.tmplnamespace
  WHERE d.oid = 'public.unaccent'::regdictionary
), ext AS (SELECT extversion AS v FROM pg_extension WHERE extname = 'unaccent'),
   probes AS (
  SELECT string_agg(public.catalog_fold_v1(s), '|' ORDER BY ord) AS p   -- 🔒 SCHEMA-QUALIFIED
  FROM unnest(ARRAY['Château Margaux','Grüner Veltliner®','Cuvée № 5','Straß','Œnologie','Ølgod',
                    E'a  b', E'a\tb', E'a\u00a0b', E'a\u200bb', E'a\u200cb', '  x  ']
             ) WITH ORDINALITY AS t(s, ord)
)
SELECT 'fold1:' || md5(defs.d || '~' || ext.v || '~' || dict.k || '~' || probes.p)
FROM defs, ext, dict, probes;
-- ours, 2026-07-26: fold1:aff3f19f44ae1df7010843bf278b05cb
`

// Each appendix starts its statement with `SET LOCAL search_path = '';` (B after its comment
// header). The runner sends that command on its own, then the query, on the same read-only
// transaction (Prisma runs one statement per call).
export const SEARCH_PATH_LINE = `SET LOCAL search_path = '';\n`
export function splitAppendix(text: string): { setup: string; query: string } {
  const at = text.indexOf(SEARCH_PATH_LINE)
  if (at < 0 || text.indexOf(SEARCH_PATH_LINE, at + 1) >= 0) throw new Error('an appendix must carry exactly one search_path line')
  return { setup: `SET LOCAL search_path = ''`, query: text.slice(at + SEARCH_PATH_LINE.length) }
}
