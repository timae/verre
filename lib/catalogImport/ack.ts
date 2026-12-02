import { JsonNumber } from '@/lib/catalogImport/json'
import type { RowError, State } from '@/lib/catalogImport/plan'

// The ACK (contract v1 § 4.3; build plan § 6.5). Stored in the batch's slot in the batch's own
// transaction and always answered from the stored copy.

export type Outcome = 'applied' | 'refused' | 'dry-run-ok' | 'dry-run-refused'
type Head = { session: string; batch: number; bodySha256: string }

// An entry id as sent; a report's number as a JSON number (contract § 4.3).
const rowId = (row: Record<string, unknown>): string | number => (row.id instanceof JsonNumber ? Number(row.id.source) : row.id as string)

// Applied: every input position with its entity's `lastChange`, SEEDED with the pre-batch
// value (0 when none); the journal's numbering patches every position of each entity it
// numbers at COMMIT (an all-no-op batch keeps the seeds and needs no counter). A dry run: the
// same rows without numbers.
export function appliedAck(h: Head, rows: Record<string, unknown>[], state: State, dryRun: boolean) {
  return {
    session: h.session, batch: h.batch, outcome: (dryRun ? 'dry-run-ok' : 'applied') as Outcome, bodySha256: h.bodySha256,
    rows: rows.map((row, pos) => {
      const type = row.type as string, id = rowId(row)
      return dryRun ? { pos, type, id } : { pos, type, id, lastChange: Number(state.lastChange.get(`${type}:${id}`) ?? BigInt(0)) }
    }),
  }
}

// Text echoed from a refused row (its type, id, an unknown field's name) is stored in a jsonb
// column, which takes no NUL and no lone surrogate: made storable and cut to `limit` code
// points, so every refusal can be sealed. The position and field still locate the error.
export function diagnosticText(s: string, limit = 64): string {
  // Only the prefix is ever walked: the same oversized id rides on every error of its row.
  let prefix = '', count = 0
  for (const ch of s) { if (count === limit) break; prefix += ch; count++ }
  return prefix.toWellFormed().replaceAll('\u0000', '\uFFFD')
}
const cleanDeep = (v: unknown): unknown =>
  typeof v === 'string' ? diagnosticText(v, 255)
    : Array.isArray(v) ? v.map(cleanDeep)
    : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [diagnosticText(k), cleanDeep(x)]))
    : v

export function refusedAck(h: Head, dryRun: boolean, errors: RowError[], truncated: boolean) {
  const text = (s: string | null) => (s === null ? null : diagnosticText(s))
  return {
    session: h.session, batch: h.batch, outcome: (dryRun ? 'dry-run-refused' : 'refused') as Outcome, bodySha256: h.bodySha256,
    errors: errors.map(e => ({
      pos: e.pos, op: e.op, type: text(e.type), id: typeof e.id === 'string' ? diagnosticText(e.id) : e.id, class: e.class, code: e.code,
      field: text(e.field), message: diagnosticText(e.message, 1000),
      ...(e.blockedBy !== undefined ? { blockedBy: e.blockedBy } : {}),
      ...(e.detail ? { detail: cleanDeep(e.detail) } : {}),
    })),
    truncated,
  }
}

export function checkFailedAck(h: Head, dryRun: boolean, message: string) {
  return {
    session: h.session, batch: h.batch, outcome: (dryRun ? 'dry-run-refused' : 'refused') as Outcome, bodySha256: h.bodySha256,
    batchError: { code: 'check_failed', message },
  }
}
