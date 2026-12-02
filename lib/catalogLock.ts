import { AsyncLocalStorage } from 'node:async_hooks'
import type { Prisma } from '@prisma/client'
import { NextResponse } from 'next/server.js' // .js: operator scripts load this module in plain Node

// ── The catalogue gate (catalogue import, build plan § 6.3) ─────────────────
//
// ONE two-integer advisory lock, `(CATALOG_LOCK_CLASS, CATALOG_GATE_KEY)`. A
// catalogue delivery batch holds it EXCLUSIVELY; every app transaction that
// touches the catalogue, a bottle's link or its copied details, or a save holds
// it SHARED, as the FIRST lock of its transaction:
//   • every attempt of the session mutation contract (lib/sessionMutation.ts),
//     after BEGIN and any Redis lease, before the session advisory lock: every
//     moment write, rating saves, rehydration, the line-up refresh, the wipe,
//     session DELETE, promotion;
//   • the standalone transactions: the check-in POST / PATCH / DELETE, a mint on
//     its own transaction, the crave and unsave routes, saved-list removal,
//     account deletion (after its Redis leases, before `withSessionLocks`);
//   • operator scripts and hand fixes that write the catalogue, links or saves.
// Not gated: the search rebuild and word publication (they keep their search
// lock), reads.
// While a batch holds it, nothing that links, copies, mints, reports, saves,
// reconciles or moves a bottle between moments can run, so the batch's affected
// set cannot change under it, and no app writer holds a lock the batch needs.
//
// 🔒 Waiting is BOUNDED (a waiter holds a pool connection, its Redis leases and
// no Postgres session lock): first a try (an uncontended request takes it at
// once); on contention a wait slot from a PROCESS-WIDE count (globalThis, shared
// across Next's route chunks like the Prisma client), 2 slots, one reserved for
// interactive rating saves (`withCatalogPriority`); then at most
// GATE_WAIT_MS (`lock_timeout` around the one statement). No slot or a timeout:
// `CatalogGateBusy` (the contract turns it into ContractBusy → 503 +
// Retry-After; the standalone routes answer `catalogGateBusy()`). Opportunistic
// repairs take mode 'try': one try, skip on contention.
// Postgres grants queued shared requests before a LATER exclusive one, so a
// waiting writer gets in right after the current batch.
//
// 🔒 The two-integer key space never overlaps the single-bigint one the
// hashtext locks use (Postgres docs, advisory locks). Admission (one batch at a
// time) is `(CATALOG_LOCK_CLASS, CATALOG_ADMISSION_KEY)`.

export const CATALOG_LOCK_CLASS = 1986224500 // 'vcat'
export const CATALOG_GATE_KEY = 1
export const CATALOG_ADMISSION_KEY = 2
export const GATE_WAIT_MS = 3000
const WAIT_SLOTS = 2

export class CatalogGateBusy extends Error {}

export type GateMode = 'wait' | 'try'

type GateState = {
  waiting: { normal: number; priority: number }
  priority: AsyncLocalStorage<true>
  gated: WeakMap<object, true>
}
const g = globalThis as { __verreCatalogGate?: GateState }
const state: GateState = g.__verreCatalogGate ??= {
  waiting: { normal: 0, priority: 0 },
  priority: new AsyncLocalStorage<true>(),
  gated: new WeakMap(),
}

// An interactive rating save (and the promotion, rebuild or reconciliation it
// needs, however deep): its contracts may take the reserved wait slot.
export function withCatalogPriority<T>(fn: () => Promise<T>): Promise<T> {
  return state.priority.run(true, fn)
}

// The waits in flight in this process (tests).
export function catalogGateWaits(): { normal: number; priority: number } {
  return { ...state.waiting }
}

// Take the gate SHARED, as the first lock of this transaction (idempotent per
// transaction). Throws CatalogGateBusy when it can't within the bound.
export async function takeCatalogGate(tx: Prisma.TransactionClient, mode: GateMode = 'wait'): Promise<void> {
  if (state.gated.has(tx)) return
  const got = await tx.$queryRaw<{ ok: boolean }[]>`
    SELECT pg_try_advisory_xact_lock_shared(${CATALOG_LOCK_CLASS}::int, ${CATALOG_GATE_KEY}::int) AS ok`
  if (got[0]?.ok) { state.gated.set(tx, true); return }
  if (mode === 'try') throw new CatalogGateBusy('the catalogue is being updated (try)')
  const priority = state.priority.getStore() === true
  const w = state.waiting
  if (w.normal + w.priority >= WAIT_SLOTS || (!priority && w.normal >= WAIT_SLOTS - 1)) {
    throw new CatalogGateBusy('the catalogue is being updated (no wait slot)')
  }
  if (priority) w.priority++; else w.normal++
  try {
    const prev = (await tx.$queryRaw<{ v: string }[]>`SELECT current_setting('lock_timeout') AS v`)[0]?.v ?? '0'
    await tx.$executeRaw`SELECT set_config('lock_timeout', ${`${GATE_WAIT_MS}ms`}, true)`
    try {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(${CATALOG_LOCK_CLASS}::int, ${CATALOG_GATE_KEY}::int)`
    } catch (err) {
      // Its lock_timeout, or a shorter statement_timeout (DATABASE_STATEMENT_TIMEOUT_MS)
      // ending this ONE statement: a refused wait either way.
      if (isLockTimeout(err) || isStatementTimeout(err)) throw new CatalogGateBusy('the catalogue is being updated (wait ended)')
      throw err
    }
    await tx.$executeRaw`SELECT set_config('lock_timeout', ${prev}, true)`
  } finally {
    if (priority) w.priority--; else w.normal--
  }
  state.gated.set(tx, true)
}

// ── The import's side (catalogue import, build plan § 6.4) ─────────────────
// Admission: one batch (or open, finalize, abandon) at a time, a TRY, never a wait
// (held → 429 busy at once). The gate EXCLUSIVE: bounded by the batch's own
// `lock_timeout` (3 s, set at its first statement); a timeout is CatalogGateBusy.
// The transaction is then marked like a shared holder, so the chokepoints'
// assertions accept the import's own writes.
export async function tryImportAdmission(tx: Prisma.TransactionClient): Promise<boolean> {
  const got = await tx.$queryRaw<{ ok: boolean }[]>`
    SELECT pg_try_advisory_xact_lock(${CATALOG_LOCK_CLASS}::int, ${CATALOG_ADMISSION_KEY}::int) AS ok`
  return got[0]?.ok === true
}

export async function takeCatalogGateExclusive(tx: Prisma.TransactionClient): Promise<void> {
  try {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${CATALOG_LOCK_CLASS}::int, ${CATALOG_GATE_KEY}::int)`
  } catch (err) {
    if (isLockTimeout(err) || isStatementTimeout(err)) throw new CatalogGateBusy('app writes hold the catalogue (wait ended)')
    throw err
  }
  state.gated.set(tx, true)
}

// A refused batch gives the gate back early (a rollback to the savepoint taken before it
// releases a transaction-level advisory lock): from then on the transaction is not gated, and
// a chokepoint it reached would fail its assertion.
export function catalogGateReleased(tx: Prisma.TransactionClient): void {
  state.gated.delete(tx)
}

// 🔒 Every chokepoint that links, copies, mints, reports, saves or reconciles
// asserts the gate is held by ITS transaction: a writer added without it fails
// loudly in the suites instead of racing a delivery silently.
export function assertCatalogGate(tx: Prisma.TransactionClient | unknown, where: string): void {
  if (!tx || typeof tx !== 'object' || !state.gated.has(tx)) {
    throw new Error(`${where}: the catalogue gate is not held by this transaction (lib/catalogLock.ts takeCatalogGate)`)
  }
}

// ── The origin of a catalogue change (the feed's `origin`, contract § 7.1) ───
//
// Every catalogue writer marks its transaction (`SET LOCAL
// verre.catalog_origin`), so the change journal's triggers (catalogue import,
// release 2) know who made a change. Unset reads as `other` (a migration or a
// hand fix in SQL). 🔒 An existing `import` origin, or `staff` over `user`, is
// KEPT: the strongest claim wins, never the last caller. Postgres decides on
// every call (no cache: a `SET LOCAL` undone by a savepoint rollback must not
// be skipped). The JSON shapes are the journal's contract:
// `{"kind":"app","actor":"user"|"staff"}`; the import writes its own
// `{"kind":"import",…}` (catalogue import, release 2).
export async function markOrigin(tx: Prisma.TransactionClient, actor: 'user' | 'staff' = 'user'): Promise<void> {
  const json = JSON.stringify({ kind: 'app', actor })
  await tx.$executeRaw`
    SELECT set_config('verre.catalog_origin',
      CASE WHEN o.v ->> 'kind' = 'import'
             OR (o.v ->> 'kind' = 'app' AND o.v ->> 'actor' = 'staff' AND ${actor} = 'user')
           THEN o.raw ELSE ${json} END, true)
      FROM (SELECT current_setting('verre.catalog_origin', true) AS raw,
                   nullif(current_setting('verre.catalog_origin', true), '')::jsonb AS v) o`
}

// SQLSTATE 55P03 (lock_not_available). Prisma 7 wraps it in P2010 for a raw
// statement (lib/momentDefaults.ts reads it the same way).
export function isLockTimeout(err: unknown): boolean {
  const e = err as { code?: string; meta?: { code?: string; driverAdapterError?: { cause?: { originalCode?: string } } }; cause?: { code?: string } } | null
  if (!e || typeof e !== 'object') return false
  return e.code === '55P03' || e.cause?.code === '55P03'
    || (e.code === 'P2010' && (e.meta?.code === '55P03' || e.meta?.driverAdapterError?.cause?.originalCode === '55P03'))
}

// SQLSTATE 57014 (query_canceled: statement_timeout), read the same way.
export function isStatementTimeout(err: unknown): boolean {
  const e = err as { code?: string; meta?: { code?: string; driverAdapterError?: { cause?: { originalCode?: string } } }; cause?: { code?: string } } | null
  if (!e || typeof e !== 'object') return false
  return e.code === '57014' || e.cause?.code === '57014'
    || (e.code === 'P2010' && (e.meta?.code === '57014' || e.meta?.driverAdapterError?.cause?.originalCode === '57014'))
}

// The standalone routes' answer to CatalogGateBusy: retryable, like a busy
// moment (503 + Retry-After), never a 500.
export function catalogGateBusy(): NextResponse {
  return NextResponse.json({ error: 'busy, try again' }, { status: 503, headers: { 'Retry-After': '2', 'Cache-Control': 'private, no-store' } })
}
