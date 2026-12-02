import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/prisma'
import { APPENDIX_A_SF1, FOLD_IDENTITY, splitAppendix } from '@/lib/catalogApi/sql'

// The handshake (contract v1 § 3; build plan § 4): the contract version, the fold
// identity, the schema fingerprint (appendix A, sf1) and the generation (amendment A1, below).
// 🔒 Computed FRESH on every use, never cached. Every value we ANSWER (GET /handshake, the pull,
// a mismatch from the preflight) is read inside a READ ONLY transaction (sf1 is defined as run in
// one); an import's decisive comparison re-reads inside the request's own transaction
// (interpretation 38: the same pure reads, of the system catalogues, the generation's row and the
// WAL position, so the same value).

export const CONTRACT_VERSION = 'v1'
export type Handshake = { contract: typeof CONTRACT_VERSION; foldIdentity: string; schemaFingerprint: string; generation: string }

// The generation (amendment A1 to v1, migration 20261201090600): with the restore runbook's
// renewal it changes on every restore or rewind of this database; on a failover by the timeline,
// unless a timeline number is reused with the same token and table (then only the renewal does). A hash of three things, each of which catches what the others miss
// (verified on PG 17, sandbox, 2026-12-02): the stored token (`catalog_generation_bump`, the
// restore runbook: a copy that comes up by crash recovery, a data-only restore, a restore of some
// tables), the token table's OID (a full dump restore creates the table anew) and the INSERTION
// timeline (the end of every point-in-time restore and every failover starts a new one at once;
// pg_control_checkpoint() would lag until the next checkpoint). Schema-qualified throughout, so
// it reads the same under any search_path. Both functions are PUBLIC on stock Postgres.
const GENERATION = `SELECT 'gen1:' || pg_catalog.left(pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(
    g.token || ':' || g.tableoid::pg_catalog.text || ':' || pg_catalog.left(pg_catalog.pg_walfile_name(pg_catalog.pg_current_wal_lsn()), 8),
    'UTF8')), 'hex'), 32) AS generation
  FROM public.catalog_generation g WHERE g.one`

type Tx = Prisma.TransactionClient

// Inside the caller's read-only transaction. Appendix A's `SET LOCAL search_path = ''` is
// sent as its own command first, then the fold identity, then appendix A's query: every
// name either is schema-qualified or resolves in pg_catalog, so the fold reads the same
// value as under the default path (measured on the throwaway chain DB, 2026-12-01) and a
// schema placed earlier in a path can't shadow a builtin.
export async function readHandshake(tx: Tx): Promise<Handshake> {
  const { setup, query } = splitAppendix(APPENDIX_A_SF1)
  const [fold, sf1] = await withAppendixPath(tx, setup, async () => [
    await tx.$queryRawUnsafe<Record<string, unknown>[]>(FOLD_IDENTITY),
    await tx.$queryRawUnsafe<{ fingerprint: unknown }[]>(query),
  ] as const)
  const gen = await tx.$queryRawUnsafe<{ generation: unknown }[]>(GENERATION)
  const foldIdentity = fold.length === 1 ? Object.values(fold[0])[0] : null
  const schemaFingerprint = sf1.length === 1 ? sf1[0].fingerprint : null
  const generation = gen.length === 1 ? gen[0].generation : null
  // "Cannot compute one" is the same failure as "computes a different one": never skipped.
  if (typeof foldIdentity !== 'string' || !/^fold1:[0-9a-f]{32}$/.test(foldIdentity)) throw new Error('fold identity unavailable')
  if (typeof schemaFingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(schemaFingerprint)) throw new Error('schema fingerprint unavailable')
  if (typeof generation !== 'string' || !/^gen1:[0-9a-f]{32}$/.test(generation)) throw new Error('generation unavailable')
  return { contract: CONTRACT_VERSION, foldIdentity, schemaFingerprint, generation }
}

// An appendix's own `SET LOCAL search_path = ''` (its `setup`, sent as one command), the
// appendix, then the transaction's previous path back (still LOCAL): the reads after it in
// the same transaction name tables unqualified.
export async function withAppendixPath<T>(tx: Tx, setup: string, fn: () => Promise<T>): Promise<T> {
  const [{ path }] = await tx.$queryRaw<{ path: string }[]>`SELECT current_setting('search_path') AS path`
  await tx.$executeRawUnsafe(setup)
  const out = await fn()
  await tx.$queryRaw`SELECT set_config('search_path', ${path}, true)`
  return out
}

// A READ ONLY transaction at the given isolation (the pull: REPEATABLE READ, one snapshot
// for the handshake, the fence and the rows). `SET TRANSACTION READ ONLY` is its first
// command, before any snapshot is taken.
export async function withReadOnly<T>(
  fn: (tx: Tx) => Promise<T>,
  { repeatableRead, timeoutMs }: { repeatableRead: boolean; timeoutMs: number },
): Promise<T> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY')
    return fn(tx)
  }, {
    isolationLevel: repeatableRead ? Prisma.TransactionIsolationLevel.RepeatableRead : Prisma.TransactionIsolationLevel.ReadCommitted,
    timeout: timeoutMs,
    maxWait: 5000,
  })
}

// The import's PREFLIGHT (plan § 4, Codex r4 #2): the live values in their own read-only
// transaction, whose connection is released before the write transaction starts. It answers the
// precedence check (a mismatch before the one-at-a-time lock). The DECISION (contract § 3: every
// open, new batch and finalize checks our values again, a change in between is refused) re-reads
// them with `readHandshake(tx)` inside the request's own transaction, under admission and, for a
// batch, under the gate, which every fingerprint-moving migration takes first: the same query,
// a pure read, so the same value; one connection per request (review 2026-12-02: a second one
// held for the whole request let a delivery plus two pulls take most of a 6-connection pool).
export async function handshakePreflight(): Promise<Handshake> {
  const live = await withReadOnly(readHandshake, { repeatableRead: false, timeoutMs: 15_000 })
  if (process.env.NODE_ENV !== 'production') await (globalThis as unknown as Record<symbol, (() => Promise<void>) | undefined>)[AFTER_PREFLIGHT]?.()
  return live
}
// A test seam (the integration suite's § 9: a fingerprint change between the preflight and
// admission); never consulted in production.
const AFTER_PREFLIGHT = Symbol.for('verre.catalogImport.afterPreflight')

// 🔒 The import hold (plan § 4, § 13 step 8): set CATALOG_IMPORT_HOLD on every serving
// instance after a restore, and before a deploy that moves sf1 or the fold, until both
// sides have re-pinned. While it is on, new opens, batches and finalizes answer
// handshake_mismatch with the live values; recorded retries still answer. Any value but
// empty, `0` or `false` is on (an operator's typo holds rather than releases).
export function importHoldActive(): boolean {
  const v = (process.env.CATALOG_IMPORT_HOLD ?? '').trim().toLowerCase()
  return v !== '' && v !== '0' && v !== 'false'
}
