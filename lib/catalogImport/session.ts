import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/prisma'
import { ApiRefusal } from '@/lib/catalogApi/errors'
import type { Authenticated } from '@/lib/catalogApi/auth'
import { sha256Hex } from '@/lib/catalogApi/signing'
import { handshakePreflight, importHoldActive, readHandshake, type Handshake } from '@/lib/catalogApi/handshake'
import { CatalogGateBusy, catalogGateReleased, isLockTimeout, takeCatalogGateExclusive, tryImportAdmission } from '@/lib/catalogLock'
import { CATALOG_SEARCH_LOCK, discardSearchWords, publishSearchWords } from '@/lib/catalogWrite'
import {
  BodyShape, LARGE_ROWS, OPS, SESSION_ID, parseAbandonBody, parseBatchBody, parseFinalizeBody, parseOpenBody, sameExpected,
  type Expected, type OpCounts,
} from '@/lib/catalogImport/body'
import { planFirst } from '@/lib/catalogImport/plan'
import { ClosureMoved, loadState } from '@/lib/catalogImport/state'
import { executePlan } from '@/lib/catalogImport/execute'
import { refreshLineup } from '@/lib/sessionRehydrate'
import { appliedAck, checkFailedAck, refusedAck, type Outcome } from '@/lib/catalogImport/ack'

// The import's sessions and batches (contract v1 § 4; build plan § 5 precedence, § 6.2, § 6.4).
// 🔒 Order everywhere: authentication and scope (the route wrapper + here), then what is
// already RECORDED (answered whatever the handshake or the session's state says now), then
// the handshake (the read-only preflight), the state, and only then admission, under which
// every check is made AGAIN before anything is written. Admission is a TRY (held → 429 busy).

type Tx = Prisma.TransactionClient

export class ImportBusy extends Error {}

const REAL_RETENTION = '180 days'
const DRY_RETENTION = '30 days'
const EXPIRY = '7 days'
const MISSING_LISTED = 1000
const ADMISSION_TX = { timeout: 15_000, maxWait: 2_000, isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted }
const BATCH_TX = { timeout: 45_000, maxWait: 2_000, isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted }

type SessionRow = {
  id: string; dry_run: boolean; large: boolean; expected: Expected; open_sha: string; key_id: string
  pin_contract: string; pin_fold: string; pin_fingerprint: string; pin_generation: string; opened_at: Date; last_sealed_at: Date | null
  state: 'open' | 'closed' | 'abandoned'; close_action: string | null; close_sha: string | null; closed_at: Date | null
  result: unknown; expired: boolean; expires_at: Date
}
type SlotRow = {
  n: number; body_sha: string; outcome: Outcome; rows_total: number; op_counts: OpCounts; ack: unknown; ack_gone: boolean
}

async function readSession(db: Tx | typeof prisma, id: string, lock = false): Promise<SessionRow | null> {
  const rows = await db.$queryRaw<SessionRow[]>`
    SELECT s.id, s.dry_run, s.large, s.expected, s.open_sha, s.key_id, s.pin_contract, s.pin_fold, s.pin_fingerprint, s.pin_generation,
           s.opened_at, s.last_sealed_at, s.state, s.close_action, s.close_sha, s.closed_at, s.result,
           greatest(s.opened_at, coalesce(s.last_sealed_at, s.opened_at)) + ${EXPIRY}::interval AS expires_at,
           (s.state = 'open' AND greatest(s.opened_at, coalesce(s.last_sealed_at, s.opened_at)) + ${EXPIRY}::interval <= now()) AS expired
      FROM catalog_import_sessions s WHERE s.id = ${id} ${lock ? Prisma.sql`FOR UPDATE` : Prisma.empty}`
  return rows[0] ?? null
}

async function readSlot(db: Tx | typeof prisma, session: string, n: number): Promise<SlotRow | null> {
  const rows = await db.$queryRaw<SlotRow[]>`
    SELECT n, body_sha, outcome, rows_total, op_counts, ack, (ack IS NULL OR ack_expires_at <= now()) AS ack_gone
      FROM catalog_import_batches WHERE session_id = ${session} AND n = ${n}`
  return rows[0] ?? null
}

const effectiveState = (s: SessionRow) => (s.state === 'open' && s.expired ? 'abandoned' : s.state)

function sessionAnswer(s: SessionRow) {
  return {
    session: s.id, dryRun: s.dry_run, large: s.large, expected: s.expected,
    contract: s.pin_contract, foldIdentity: s.pin_fold, schemaFingerprint: s.pin_fingerprint, generation: s.pin_generation,
    state: effectiveState(s), openedAt: s.opened_at.toISOString(),
  }
}

function mismatch(live: Handshake): ApiRefusal {
  return new ApiRefusal('handshake_mismatch', { extra: { live: { contract: live.contract, foldIdentity: live.foldIdentity, schemaFingerprint: live.schemaFingerprint, generation: live.generation } } })
}

// The session's four pins against the live values, and the hold (plan § 4): either → mismatch.
// The generation too (amendment A1): a session opened before a restore or a rewind takes no
// further batch and no finalize.
function checkPins(s: SessionRow, live: Handshake): void {
  if (importHoldActive() || s.pin_contract !== live.contract || s.pin_fold !== live.foldIdentity || s.pin_fingerprint !== live.schemaFingerprint
    || s.pin_generation !== live.generation) {
    throw mismatch(live)
  }
}

function checkScope(auth: Authenticated, s: SessionRow): void {
  if (auth.key.scope === 'import-dry' && !s.dry_run) throw new ApiRefusal('key_scope')
}

async function admitted<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '3s'`)
    if (!await tryImportAdmission(tx)) throw new ImportBusy('another import request is being applied')
    return fn(tx)
  }, ADMISSION_TX)
}

// ── Summaries (finalize, abandon, expiry) ─────────────────────────────────────────────

async function sealedTotals(tx: Tx, session: string) {
  const slots = await tx.$queryRaw<{ n: number; outcome: Outcome; rows_total: number; op_counts: OpCounts }[]>`
    SELECT n, outcome, rows_total, op_counts FROM catalog_import_batches WHERE session_id = ${session} ORDER BY n`
  const ops = Object.fromEntries(OPS.map(op => [op, 0])) as OpCounts
  for (const s of slots) for (const op of OPS) ops[op] += Number(s.op_counts[op] ?? 0)
  return { slots, rows: slots.reduce((a, s) => a + s.rows_total, 0), ops }
}

async function summary(tx: Tx, s: SessionRow, state: 'closed' | 'abandoned', closeAction: string, closedAt: Date) {
  const t = await sealedTotals(tx, s.id)
  const batches: Record<Outcome, number[]> = { applied: [], refused: [], 'dry-run-ok': [], 'dry-run-refused': [] }
  for (const slot of t.slots) batches[slot.outcome].push(slot.n)
  return {
    session: s.id, state, closeAction, closedAt: closedAt.toISOString(), dryRun: s.dry_run, expected: s.expected,
    sealed: { batches: t.slots.length, rows: t.rows, ops: t.ops }, batches,
  }
}

// An open session past its 7 days is WRITTEN abandoned (close_action expiry, closed at the
// moment it expired), under admission. Returns true when it was.
async function writeExpiryIfDue(tx: Tx, s: SessionRow): Promise<boolean> {
  if (!(s.state === 'open' && s.expired)) return false
  const result = await summary(tx, s, 'abandoned', 'expiry', s.expires_at)
  await tx.$executeRaw`UPDATE catalog_import_sessions
      SET state = 'abandoned', close_action = 'expiry', result = ${JSON.stringify(result)}::jsonb,
          closed_at = greatest(opened_at, coalesce(last_sealed_at, opened_at)) + ${EXPIRY}::interval
    WHERE id = ${s.id} AND state = 'open'`
  return true
}

// ── POST /import/sessions ───────────────────────────────────────────────────────────────

export async function openSession(auth: Authenticated): Promise<Record<string, unknown>> {
  const body = parseOpenBody(auth.body)
  if (auth.key.scope === 'import-dry' && !body.dryRun) throw new ApiRefusal('key_scope')
  const openSha = sha256Hex(auth.body)
  const recorded = (s: SessionRow | null) => {
    if (!s) return null
    // An import-dry key never learns anything about a real session (contract § 3: scope first).
    checkScope(auth, s)
    if (s.open_sha !== openSha) throw new ApiRefusal('session_conflict')
    return sessionAnswer(s)
  }
  const early = recorded(await readSession(prisma, body.session))
  if (early) return early
  // Contract § 3: what is recorded, THEN the handshake, the state and the one-at-a-time lock.
  // So a reserved id and a handshake mismatch answer before admission (never `busy`), and
  // again under it.
  const unusable = async (db: Tx | typeof prisma, live: Handshake) => {
    const reserved = await db.$queryRaw<{ id: string }[]>`SELECT id FROM catalog_import_reserved_ids WHERE id = ${body.session}`
    if (reserved.length) throw new ApiRefusal('session_conflict')
    if (importHoldActive() || body.contract !== live.contract || body.foldIdentity !== live.foldIdentity || body.schemaFingerprint !== live.schemaFingerprint
      || body.generation !== live.generation) {
      throw mismatch(live)
    }
  }
  const pre = await handshakePreflight()
  await unusable(prisma, pre)
  return admitted(async (tx) => {
    const done = recorded(await readSession(tx, body.session, true))
    if (done) return done
    const live = await readHandshake(tx)
    await unusable(tx, live)
    if (!body.dryRun) {
      const open = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM catalog_import_sessions WHERE state = 'open' AND NOT dry_run FOR UPDATE`
      for (const o of open) {
        const s = (await readSession(tx, o.id))!
        if (!await writeExpiryIfDue(tx, s)) throw new ApiRefusal('session_busy')
      }
    }
    if (body.expected.rows > LARGE_ROWS && !body.large) throw new ApiRefusal('large_undeclared')
    await tx.$executeRaw`INSERT INTO catalog_import_sessions
        (id, dry_run, large, expected, open_sha, key_id, pin_contract, pin_fold, pin_fingerprint, pin_generation)
      VALUES (${body.session}, ${body.dryRun}, ${body.large}, ${JSON.stringify(body.expected)}::jsonb, ${openSha}, ${auth.key.id},
              ${live.contract}, ${live.foldIdentity}, ${live.schemaFingerprint}, ${live.generation})`
    return sessionAnswer((await readSession(tx, body.session))!)
  })
}

// ── Batches ─────────────────────────────────────────────────────────────────────────────

// A batch number is written in decimal without leading zeros; anything else is malformed. A
// well-formed number past any declarable count (more than 9 digits: expected.batches is at
// most 100,000), whatever its length, is null: no slot can hold it (PUT: batch_number, GET:
// batch_unrecorded). The request line bounds its length.
const BATCH_N = /^(0|[1-9][0-9]*)$/

function parseN(text: string): number | null {
  if (!BATCH_N.test(text)) throw new BodyShape('the batch number must be a positive integer')
  return text.length > 9 ? null : Number(text)
}

async function knownSession(auth: Authenticated, sessionId: string): Promise<SessionRow> {
  if (!SESSION_ID.test(sessionId)) throw new BodyShape('the session id is malformed')
  const s = await readSession(prisma, sessionId)
  if (!s) throw new ApiRefusal('session_unknown')
  checkScope(auth, s)
  return s
}

function recordedBatch(slot: SlotRow, bodySha: string): Record<string, unknown> {
  if (slot.body_sha !== bodySha) throw new ApiRefusal('batch_conflict')
  if (slot.ack_gone) throw new ApiRefusal('ack_expired')
  return slot.ack as Record<string, unknown>
}

export async function getBatch(auth: Authenticated, sessionId: string, nText: string): Promise<Record<string, unknown>> {
  const s = await knownSession(auth, sessionId)
  const n = parseN(nText)
  const slot = n === null ? null : await readSlot(prisma, s.id, n)
  if (!slot) throw new ApiRefusal('batch_unrecorded')
  if (slot.ack_gone) throw new ApiRefusal('ack_expired')
  return slot.ack as Record<string, unknown>
}

// SQLSTATE of a database error as Prisma 7 (driver adapter) reports it.
export function sqlState(err: unknown): string | null {
  const e = err as { code?: unknown; meta?: { code?: unknown; driverAdapterError?: { cause?: { originalCode?: unknown; kind?: unknown } } }; cause?: { code?: unknown } } | null
  if (!e || typeof e !== 'object') return null
  const c = e.meta?.driverAdapterError?.cause?.originalCode ?? e.meta?.code ?? e.cause?.code ?? e.code
  return typeof c === 'string' && /^[0-9A-Z]{5}$/.test(c) ? c : null
}

// Retryable with the same body (429 busy + Retry-After): admission held, the gate or a lock
// not got within the bound, a deadlock, no pool connection within maxWait. Nothing applied.
function isRetryable(err: unknown): boolean {
  const code = sqlState(err)
  if (err instanceof ImportBusy || err instanceof CatalogGateBusy || err instanceof ClosureMoved || isLockTimeout(err)) return true
  if (code === '55P03' || code === '40P01' || code === '40001') return true
  const e = err as { code?: unknown; message?: unknown } | null
  return e?.code === 'P2028' && /unable to start a transaction/i.test(String(e.message))
}
export { isRetryable as isImportBusy }

type BatchResult = { ack: Record<string, unknown> } | { recorded: SlotRow }

export async function putBatch(auth: Authenticated, sessionId: string, nText: string): Promise<Record<string, unknown>> {
  const s = await knownSession(auth, sessionId)
  const parsed = parseN(nText)
  if (parsed === null) throw new ApiRefusal('batch_number')
  const n = parsed
  const bodySha = sha256Hex(auth.body)
  const slot = await readSlot(prisma, s.id, n)
  if (slot) return recordedBatch(slot, bodySha)
  const batch = parseBatchBody(auth.body)
  if (n < 1 || n > s.expected.batches) throw new ApiRefusal('batch_number')
  if (batch === 'too-many') throw new ApiRefusal('batch_too_large', { message: 'A batch has at most 1000 rows.' })
  const live = await handshakePreflight()
  checkPins(s, live)
  // An open session past its expiry goes on to admission, where the expiry is written.
  if (s.state !== 'open') throw new ApiRefusal('session_closed')

  let tx0: Tx | null = null
  let dryRun = s.dry_run
  let moments: string[] = []
  try {
    const out: BatchResult | 'closed' = await prisma.$transaction(async (tx) => {
      tx0 = tx
      await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = '30s'`)
      await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '3s'`)
      if (!await tryImportAdmission(tx)) throw new ImportBusy('another batch is being applied')
      const cur = (await readSession(tx, s.id, true))!
      const sealedNow = await readSlot(tx, s.id, n)
      if (sealedNow) return { recorded: sealedNow }
      checkPins(cur, live)
      if (await writeExpiryIfDue(tx, cur)) return 'closed'
      if (cur.state !== 'open') throw new ApiRefusal('session_closed')
      dryRun = cur.dry_run
      const totals = await sealedTotals(tx, cur.id)
      if (totals.rows + batch.rows.length > cur.expected.rows || OPS.some(op => totals.ops[op] + batch.counts[op] > cur.expected.ops[op])) {
        throw new ApiRefusal('over_declared')
      }
      const head = { session: cur.id, batch: n, bodySha256: bodySha }
      const seal = async (ack: { outcome: Outcome }) => {
        // ONE clock sample at sealing (not now(), the transaction's start): the slot's date, its
        // retention and the session's activity all count from when the answer was sealed.
        const [{ at }] = await tx.$queryRaw<{ at: Date }[]>`SELECT clock_timestamp() AS at`
        await tx.$executeRaw`INSERT INTO catalog_import_batches (session_id, n, body_sha, outcome, rows_total, op_counts, ack, sealed_at, ack_expires_at)
          VALUES (${cur.id}, ${n}, ${bodySha}, ${ack.outcome}, ${batch.rows.length}, ${JSON.stringify(batch.counts)}::jsonb,
                  ${JSON.stringify(ack)}::jsonb, ${at}, ${at}::timestamptz + ${dryRun ? DRY_RETENTION : REAL_RETENTION}::interval)`
        await tx.$executeRaw`UPDATE catalog_import_sessions SET last_sealed_at = ${at} WHERE id = ${cur.id}`
        return { ack: ack as unknown as Record<string, unknown> }
      }

      // A refusal rolls back to `batch`, taken BEFORE the gate: a transaction-level advisory lock
      // taken after a savepoint is released by a rollback to it, and so are the search lock and
      // the closure's row locks. App writes go on while the refusal is worked out and sealed.
      await tx.$executeRawUnsafe('SAVEPOINT batch')
      await takeCatalogGateExclusive(tx)
      try {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext(${CATALOG_SEARCH_LOCK}))`
      } catch (err) {
        if (isLockTimeout(err)) throw new ImportBusy('the catalogue search is being rebuilt')
        throw err
      }
      // The decisive handshake: under the gate, which a fingerprint-moving migration takes.
      checkPins(cur, await readHandshake(tx))
      const state = await loadState(tx, batch.rows)
      const first = planFirst(batch.rows, state)
      if ('rest' in first || !first.result.ok) {
        await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT batch')
        catalogGateReleased(tx)
        const p = 'rest' in first ? await first.rest() : first.result
        if (p.ok) throw new Error('catalogue import: a batch refused in its first round planned as accepted')
        return seal(refusedAck(head, dryRun, p.errors, p.truncated))
      }
      const p = first.result
      await tx.$executeRawUnsafe('SAVEPOINT apply')
      try {
        moments = (await executePlan(tx, p, { session: cur.id, batch: n })).moments
      } catch (err) {
        const code = sqlState(err)
        if (code === null || !code.startsWith('23')) throw err
        await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT apply')
        discardSearchWords(tx)
        return seal(checkFailedAck(head, dryRun, `a database check failed (SQLSTATE ${code}): our validation missed something`))
      }
      if (dryRun) {
        await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT apply')
        discardSearchWords(tx)
      }
      return seal(appliedAck(head, batch.rows, state, dryRun))
    }, BATCH_TX)
    if (out === 'closed') throw new ApiRefusal('session_closed')
    if ('recorded' in out) return recordedBatch(out.recorded, bodySha)
    if (!dryRun && out.ack.outcome === 'applied') {
      void publishSearchWords(tx0 as Tx | null)
      void projectMoments(moments)
    }
    // Answered from the stored copy: the journal's numbering patched it at COMMIT. Never the
    // in-memory ACK, which carries the pre-batch numbers (an unreadable slot is a 500: the
    // sender resends and gets the stored copy).
    const stored = await readSlot(prisma, s.id, n)
    if (!stored) throw new Error('catalogue import: a committed batch has no readable receipt')
    return recordedBatch(stored, bodySha)
  } catch (err) {
    if (err instanceof ApiRefusal || err instanceof BodyShape || isRetryable(err)) throw err
    // An unknown COMMIT outcome: the slot decides (plan § 6.4 step 13).
    const sealed = await readSlot(prisma, s.id, n).catch(() => null)
    if (sealed && sealed.body_sha === bodySha) return recordedBatch(sealed, bodySha)
    throw err
  }
}

// After a real COMMIT, best effort (build plan § 6.4 step 12): the line-ups of the moments whose
// bottles followed, re-projected from the record (two at a time, at most 20; any other moment
// re-projects on its next read, whose stamp no longer matches the record's revision).
const PROJECT_AT_MOST = 20
async function projectMoments(codes: string[]): Promise<void> {
  const queue = codes.slice(0, PROJECT_AT_MOST)
  const worker = async () => {
    for (let c = queue.shift(); c !== undefined; c = queue.shift()) {
      await refreshLineup(c).catch(err => console.error('[catalog import] a line-up was not re-projected (its next read does it)', { code: c, err }))
    }
  }
  await Promise.all([worker(), worker()])
}

// ── POST …/finalize, POST …/abandon ────────────────────────────────────────────────────

export async function finalizeSession(auth: Authenticated, sessionId: string): Promise<Record<string, unknown>> {
  const s = await knownSession(auth, sessionId)
  const sha = sha256Hex(auth.body)
  const recorded = (r: SessionRow) => (r.state === 'closed' && r.close_action === 'finalize' && r.close_sha === sha ? r.result as Record<string, unknown> : null)
  const early = recorded(s)
  if (early) return early
  const expected = parseFinalizeBody(auth.body)
  const live = await handshakePreflight()
  checkPins(s, live)
  // An open session past its expiry goes on to admission, where the expiry is written.
  if (s.state !== 'open') throw new ApiRefusal('session_closed')
  const out = await admitted(async (tx) => {
    const cur = (await readSession(tx, s.id, true))!
    const done = recorded(cur)
    if (done) return done
    checkPins(cur, await readHandshake(tx))
    if (await writeExpiryIfDue(tx, cur)) return 'closed' as const
    if (cur.state !== 'open') throw new ApiRefusal('session_closed')
    if (!sameExpected(expected, cur.expected)) throw new ApiRefusal('session_shape')
    const t = await sealedTotals(tx, cur.id)
    const have = new Set(t.slots.map(x => x.n))
    // The first 1,000 missing numbers, and whether more are missing (interpretation 15: the
    // data side's § 5.5). expected.batches is at most 100,000, so the count is a short loop.
    const missing: number[] = []
    let missingCount = 0
    for (let i = 1; i <= cur.expected.batches; i++) if (!have.has(i) && ++missingCount <= MISSING_LISTED) missing.push(i)
    const opsOff = OPS.filter(op => t.ops[op] !== cur.expected.ops[op])
    if (missing.length || t.rows !== cur.expected.rows || opsOff.length) {
      throw new ApiRefusal('incomplete', { extra: {
        missingBatches: missing,
        missingBatchesTruncated: missingCount > MISSING_LISTED,
        rows: { expected: cur.expected.rows, sealed: t.rows },
        ops: Object.fromEntries(opsOff.map(op => [op, { expected: cur.expected.ops[op], sealed: t.ops[op] }])),
      } })
    }
    const [{ now }] = await tx.$queryRaw<{ now: Date }[]>`SELECT now() AS now`
    const result = await summary(tx, cur, 'closed', 'finalize', now)
    await tx.$executeRaw`UPDATE catalog_import_sessions
        SET state = 'closed', close_action = 'finalize', close_sha = ${sha}, closed_at = ${now}, result = ${JSON.stringify(result)}::jsonb
      WHERE id = ${cur.id} AND state = 'open'`
    return result
  })
  if (out === 'closed') throw new ApiRefusal('session_closed')
  return storedResult(s.id)
}

// A close is answered from its stored copy, like every retry of it (never a substitute).
async function storedResult(id: string): Promise<Record<string, unknown>> {
  const s = await readSession(prisma, id)
  if (!s?.result) throw new Error('catalogue import: a closed session has no readable answer')
  return s.result as Record<string, unknown>
}

// Only an effectively OPEN session is abandoned; a finalize, abandon or expiry already recorded
// is kept (session_closed), except the exact retry of this abandon, which answers its result.
export async function abandonSession(auth: Authenticated, sessionId: string): Promise<Record<string, unknown>> {
  const s = await knownSession(auth, sessionId)
  parseAbandonBody(auth.body)
  const sha = sha256Hex(auth.body)
  const recorded = (r: SessionRow) => (r.state === 'abandoned' && r.close_action === 'abandon' && r.close_sha === sha ? r.result as Record<string, unknown> : null)
  const early = recorded(s)
  if (early) return early
  const out = await admitted(async (tx) => {
    const cur = (await readSession(tx, s.id, true))!
    const again = recorded(cur)
    if (again) return again
    if (await writeExpiryIfDue(tx, cur)) return 'closed' as const
    if (cur.state !== 'open') throw new ApiRefusal('session_closed')
    const [{ now }] = await tx.$queryRaw<{ now: Date }[]>`SELECT now() AS now`
    const result = await summary(tx, cur, 'abandoned', 'abandon', now)
    await tx.$executeRaw`UPDATE catalog_import_sessions
        SET state = 'abandoned', close_action = 'abandon', close_sha = ${sha}, closed_at = ${now}, result = ${JSON.stringify(result)}::jsonb
      WHERE id = ${cur.id} AND state = 'open'`
    return result
  })
  if (out === 'closed') throw new ApiRefusal('session_closed')
  return storedResult(s.id)
}
