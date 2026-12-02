import { JsonNumber, jsonInteger, parseExactJson } from '@/lib/catalogImport/json'

// The import's request bodies (contract v1 § 4): their SHAPE only. A body that fails here
// is `400 malformed` (with a message naming the field, never a value). Pure.

export const OPS = ['upsert', 'merge', 'unmerge', 'retire', 'unretire', 'close'] as const
export type RowOp = typeof OPS[number]
export type OpCounts = Record<RowOp, number>
export type Expected = { batches: number; rows: number; ops: OpCounts }

// Contract § 4.1's alphabet, minus the two ids that are only dots: `.` and `..` are path
// segments the router resolves away (`/sessions/../batches/1` never reaches the batch route),
// so a session opened with one could take no batch and would hold the real-session slot for
// 7 days. Refused as malformed (interpretation 31, ruled 2026-12-01).
export const SESSION_ID = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,64}$/
export const MAX_BATCH_ROWS = 1000
export const LARGE_ROWS = 10_000
// The largest declaration we take (interpretation 36): more is malformed.
const MAX_BATCHES = 100_000
const MAX_ROWS = 100_000_000

export class BodyShape extends Error {}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof JsonNumber)

function parse(body: Buffer): unknown {
  try { return parseExactJson(body) } catch { throw new BodyShape('the body is not JSON (UTF-8, no duplicate keys)') }
}

function onlyKeys(o: Record<string, unknown>, allowed: readonly string[], where: string): void {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) throw new BodyShape(`unknown field ${JSON.stringify(k).slice(0, 80)} in ${where}`)
}

function count(v: unknown, field: string, min: number, max: number): number {
  const n = jsonInteger(v)
  if (n === null || n < BigInt(min) || n > BigInt(max)) throw new BodyShape(`${field} must be an integer from ${min} to ${max}`)
  return Number(n)
}

// `expected`: batches ≥ 1, rows ≥ 0, every one of the six operations named with its count,
// and the operations adding up to the rows.
export function parseExpected(v: unknown): Expected {
  if (!isObject(v)) throw new BodyShape('expected must be an object')
  onlyKeys(v, ['batches', 'rows', 'ops'], 'expected')
  const batches = count(v.batches, 'expected.batches', 1, MAX_BATCHES)
  const rows = count(v.rows, 'expected.rows', 0, MAX_ROWS)
  if (!isObject(v.ops)) throw new BodyShape('expected.ops must be an object')
  onlyKeys(v.ops, OPS, 'expected.ops')
  const ops = {} as OpCounts
  for (const op of OPS) {
    if (!(op in v.ops)) throw new BodyShape(`expected.ops.${op} is missing`)
    ops[op] = count(v.ops[op], `expected.ops.${op}`, 0, MAX_ROWS)
  }
  if (OPS.reduce((s, op) => s + ops[op], 0) !== rows) throw new BodyShape('expected.ops must add up to expected.rows')
  return { batches, rows, ops }
}

export function sameExpected(a: Expected, b: Expected): boolean {
  return a.batches === b.batches && a.rows === b.rows && OPS.every(op => a.ops[op] === b.ops[op])
}

export type OpenBody = {
  session: string; contract: string; foldIdentity: string; schemaFingerprint: string; generation: string
  dryRun: boolean; large: boolean; expected: Expected
}

export function parseOpenBody(body: Buffer): OpenBody {
  const v = parse(body)
  if (!isObject(v)) throw new BodyShape('the body must be an object')
  onlyKeys(v, ['session', 'contract', 'foldIdentity', 'schemaFingerprint', 'generation', 'dryRun', 'large', 'expected'], 'the body')
  if (typeof v.session !== 'string' || !SESSION_ID.test(v.session)) throw new BodyShape('session must be 1 to 64 of [A-Za-z0-9._-]')
  // Any string: one that differs from our values, whatever its length, is a mismatch (409 with
  // the live values, contract § 3), never malformed. The generation is REQUIRED like the other
  // three (amendment A1, ruled 2026-12-02): a pin that may be left out protects nothing.
  for (const f of ['contract', 'foldIdentity', 'schemaFingerprint', 'generation'] as const) {
    if (typeof v[f] !== 'string') throw new BodyShape(`${f} must be a string`)
  }
  for (const f of ['dryRun', 'large'] as const) if (typeof v[f] !== 'boolean') throw new BodyShape(`${f} must be true or false`)
  return {
    session: v.session, contract: v.contract as string, foldIdentity: v.foldIdentity as string,
    schemaFingerprint: v.schemaFingerprint as string, generation: v.generation as string, dryRun: v.dryRun as boolean, large: v.large as boolean,
    expected: parseExpected(v.expected),
  }
}

export function parseFinalizeBody(body: Buffer): Expected {
  const v = parse(body)
  if (!isObject(v)) throw new BodyShape('the body must be an object')
  onlyKeys(v, ['expected'], 'the body')
  return parseExpected(v.expected)
}

// Abandon takes no fields: an empty body or `{}`.
export function parseAbandonBody(body: Buffer): void {
  if (body.length === 0) return
  const v = parse(body)
  if (!isObject(v) || Object.keys(v).length) throw new BodyShape('abandon takes an empty body or {}')
}

// A batch: `{ "rows": [ … ] }`, every row an object whose `op` is one of the six (a missing
// or unknown op is `malformed` before anything is counted, contract § 4.1). Everything else
// about a row is the planner's (row errors in the ACK).
export type BatchBody = { rows: Record<string, unknown>[]; counts: OpCounts }

export function parseBatchBody(body: Buffer): BatchBody | 'too-many' {
  const v = parse(body)
  if (!isObject(v)) throw new BodyShape('the body must be an object')
  onlyKeys(v, ['rows'], 'the body')
  if (!Array.isArray(v.rows)) throw new BodyShape('rows must be an array')
  if (v.rows.length > MAX_BATCH_ROWS) return 'too-many'
  const counts = Object.fromEntries(OPS.map(op => [op, 0])) as OpCounts
  v.rows.forEach((r, pos) => {
    if (!isObject(r)) throw new BodyShape(`row ${pos} must be an object`)
    if (typeof r.op !== 'string' || !(OPS as readonly string[]).includes(r.op)) throw new BodyShape(`row ${pos} has a missing or unknown op`)
    counts[r.op as RowOp]++
  })
  return { rows: v.rows as Record<string, unknown>[], counts }
}
