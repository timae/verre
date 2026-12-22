// Prints the catalogue search rebuild as ONE SQL script, for the nightly
// `rebuild-catalog-search` scheduledJob (.deploio.yaml): the job image has the
// Prisma CLI and prisma/ but no database client for scripts, so the job pipes
// this through `prisma db execute`. The SQL is the migration's own recipe, read
// by scripts/lib/catalogSearchRebuild.mjs (one spelling; scripts/
// rebuild-catalog-search.mts runs the same steps by hand). Node builtins only.
//
// Waiting is bounded: a rebuild that can't get its lock within 5 s (an import
// batch is applying) fails and is retried, because everyone who wants the
// shared lock queues behind it while it waits. Idempotent.
import { CATALOG_SEARCH_LOCK, readSearchRecipe } from './lib/catalogSearchRebuild.mjs'

console.log(`BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '300s';
SELECT pg_advisory_xact_lock(hashtext('${CATALOG_SEARCH_LOCK}'));
${readSearchRecipe().map(s => s.sql).join('\n')}
COMMIT;
ANALYZE catalog_search_docs, catalog_search_producer_docs, catalog_search_words;`)
