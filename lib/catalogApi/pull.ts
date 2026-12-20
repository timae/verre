import { Prisma } from '@prisma/client'
import type { NextResponse } from 'next/server'
import { checkRateOrThrow } from '@/lib/rateLimit'
import { authenticate, type Authenticated } from '@/lib/catalogApi/auth'
import { apiError, apiJson } from '@/lib/catalogApi/errors'
import { readHandshake, withAppendixPath, withReadOnly, type Handshake } from '@/lib/catalogApi/handshake'
import { APPENDIX_B_WD1, splitAppendix } from '@/lib/catalogApi/sql'
import {
  type EntityType, type FeedRow, type ProducerRow, type ReportRow, type WineRow, type YearRow,
  ENTITY_TYPES, originWire, producerWire, reportWire, wineWire, yearWire,
} from '@/lib/catalogApi/wire'

// The pull (contract v1 § 7; build plan § 8). Every route: authenticate (pull key) → the
// pull limit → the query's shape → ONE `REPEATABLE READ READ ONLY` transaction, so the
// handshake values, the fence (`upTo`) and the rows come from one snapshot. Parameters are
// parsed from the AUTHENTICATED raw target, never from Next's reserialized URL.

type Tx = Prisma.TransactionClient
type Query = Map<string, string>

// The pull limit per key and minute: CATALOG_PULL_LIMIT_PER_MINUTE, read per request. Unset →
// 300 (contract v1 § 7 said 120; raised at the data side's request, 2026-12-20); 0 → no
// per-minute limit (the read slots below still bound a pull); a value that is not a whole
// number keeps 300 (an operator's typo limits rather than releases). Unset and blank are the
// same (like CATALOG_API_KEYS). The error is a fixed text, never the value (a secret pasted
// into the wrong variable must not reach the logs, as in auth.ts).
export const PULL_LIMIT_DEFAULT = 300
export function pullLimitPerMinute(): { max: number; error: string | null } {
  const raw = (process.env.CATALOG_PULL_LIMIT_PER_MINUTE ?? '').trim()
  if (raw === '') return { max: PULL_LIMIT_DEFAULT, error: null }
  if (!/^(0|[1-9][0-9]{0,6})$/.test(raw)) return { max: PULL_LIMIT_DEFAULT, error: 'expected 0 or a whole number from 1 to 9999999, without leading zeros' }
  return { max: Number(raw), error: null }
}
export const FEED_PAGE_MAX = 1000
export const ENTITY_PAGE_MAX = 1000
export const ENTITY_IDS_MAX = 500
const PULL_TX_MS = 15_000
const DIGEST_TX_MS = 55_000

const ENTRY_ID = /^[A-Za-z0-9_-]{21}$/
const REPORT_ID = /^[1-9][0-9]{0,9}$/
const COUNT = /^(0|[1-9][0-9]{0,15})$/

export class QueryShape extends Error {}

// `?a=1&b=2` of the signed target: every pair `key=value`, no duplicate key, no key outside
// `allowed`, percent-decoded (no `+` rule: nothing here may contain a space). A bare `?`
// or none is no parameters. Anything else is `malformed`.
export function parseQuery(target: string, path: string, allowed: readonly string[]): Query {
  const at = target.indexOf('?')
  if ((at < 0 ? target : target.slice(0, at)) !== path) throw new QueryShape('unexpected path')
  const q: Query = new Map()
  const raw = at < 0 ? '' : target.slice(at + 1)
  if (raw === '') return q
  for (const part of raw.split('&')) {
    const eq = part.indexOf('=')
    if (eq <= 0) throw new QueryShape('a parameter without a value')
    let k: string, v: string
    try { k = decodeURIComponent(part.slice(0, eq)); v = decodeURIComponent(part.slice(eq + 1)) } catch { throw new QueryShape('bad percent-encoding') }
    if (!allowed.includes(k)) throw new QueryShape(`unknown parameter ${k}`)
    if (q.has(k)) throw new QueryShape(`duplicate parameter ${k}`)
    q.set(k, v)
  }
  return q
}

export function countParam(q: Query, name: string, { min, max, fallback }: { min: number; max: number; fallback: number }): number {
  const v = q.get(name)
  if (v === undefined) return fallback
  if (!COUNT.test(v) || Number(v) < min || Number(v) > max) throw new QueryShape(`${name} must be an integer from ${min} to ${max}`)
  return Number(v)
}

// Pull reads share the app's pool (6 on prod): at most PULL_READS of them run at once in this
// process, and at most one digest (a whole-catalogue query of seconds), so a pull key can
// never hold the connections the app's writes need. Over → 429 busy (contract § 6).
// Process-wide (globalThis, like the gate's wait slots); prod runs one replica.
const PULL_READS = 2
const LIMITER_DEADLINE_MS = 500
// While an import request is being handled (it holds one connection, and the gate's two app
// waiters may each hold one), no new pull read starts while one runs, and no digest
// (interpretation 33): a delivery plus pulls take at most five of the six (two reads that
// started before the import), four once those have ended.
const IMPORT_BODIES_KEY = Symbol.for('verre.catalogApi.importBodies')
const importsInFlight = () => (globalThis as unknown as Record<symbol, { n: number } | undefined>)[IMPORT_BODIES_KEY]?.n ?? 0
// Every pull read's statements are bounded below its transaction's 15 s (a digest sets its own
// 50 s): a statement that outlived the transaction would keep its connection after the slot is
// given back.
const PULL_STATEMENT_TIMEOUT = '12s'
type PullSlots = { reads: number; digest: boolean }
const SLOTS_KEY = Symbol.for('verre.catalogApi.pullSlots')
const slots = ((globalThis as unknown as Record<symbol, PullSlots>)[SLOTS_KEY] ??= { reads: 0, digest: false })

// `work`, or a 'limiter deadline' rejection after `ms`, where a reply that has ARRIVED wins. When
// the process was stalled (a 1/8 core busy with other pages), the timer and the reply become
// ready in the same turn and Node runs timers before I/O, so a plain race refused pulls Redis had
// already answered (prod load test 2026-12-20: 14 of 16 refusals, 0.8 to 1 s late). The timer
// only schedules the refusal, for after this turn's I/O (setImmediate runs after the poll phase).
export function beforeDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => setImmediate(() => reject(new Error('limiter deadline'))), ms) })
  return Promise.race([work, late]).finally(() => clearTimeout(timer))
}

// The per-minute limit (rl:catalog-pull:<keyId> → 429 busy). A 500 ms deadline: the shared
// Redis client queues commands while it reconnects, and a pull must not wait on it; a timeout
// or a Redis error is `busy` too (a limited key never reads unmetered). null = admitted.
async function meterPull(keyId: string, max: number): Promise<NextResponse | null> {
  try {
    const rl = await beforeDeadline(checkRateOrThrow(`rl:catalog-pull:${keyId}`, max, 60), LIMITER_DEADLINE_MS)
    return rl.allowed ? null : apiError('busy', { retryAfter: rl.retryAfter })
  } catch (err) {
    console.error('catalog pull: the limiter is unavailable, refusing', err)
    return apiError('busy', { retryAfter: 5 })
  }
}

// One pull route: auth (pull), the per-minute limit unless it is 0 (no Redis call then), the
// shape (400 malformed), a read slot, the read. An unexpected error is `500 internal`.
export async function servePull(
  req: Request, path: string, allowed: readonly string[],
  run: (q: Query, auth: Authenticated) => Promise<NextResponse>,
  { digest = false }: { digest?: boolean } = {},
): Promise<NextResponse> {
  try {
    const a = await authenticate(req, ['pull'])
    if (!a.ok) return a.response
    const { max } = pullLimitPerMinute()
    const refused = max > 0 ? await meterPull(a.auth.key.id, max) : null
    if (refused) return refused
    let q: Query
    try { q = parseQuery(a.auth.target, path, allowed) } catch (e) {
      if (e instanceof QueryShape) return apiError('malformed', { message: `Malformed query: ${e.message}.` })
      throw e
    }
    if (slots.reads >= PULL_READS || (digest && slots.digest)) return apiError('busy', { retryAfter: digest ? 10 : 2 })
    if (importsInFlight() > 0 && (digest || slots.reads >= 1)) return apiError('busy', { retryAfter: digest ? 10 : 2 })
    slots.reads++
    if (digest) slots.digest = true
    try { return await run(q, a.auth) } finally {
      slots.reads--
      if (digest) slots.digest = false
    }
  } catch (err) {
    if (err instanceof QueryShape) return apiError('malformed', { message: `Malformed query: ${err.message}.` })
    console.error('catalog pull failed', err)
    return apiError('internal')
  }
}

export function pullSnapshot<T>(fn: (tx: Tx) => Promise<T>, timeoutMs = PULL_TX_MS): Promise<T> {
  return withReadOnly(async (tx) => {
    await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = '${PULL_STATEMENT_TIMEOUT}'`)
    return fn(tx)
  }, { repeatableRead: true, timeoutMs })
}

async function fence(tx: Tx): Promise<{ upTo: number; prunedBelow: number }> {
  const [c] = await tx.$queryRaw<{ n: bigint; pruned_below: bigint }[]>`SELECT n, pruned_below FROM catalog_feed_counter WHERE one`
  return { upTo: Number(c.n), prunedBelow: Number(c.pruned_below) }
}

// ── States (§ 7.3), by ids or by a keyset page on the primary key ─────────────────────

type Filter = { ids: string[] } | { after: string | null; limit: number; partition: string | null }

function where(alias: string, f: Filter, numeric: boolean): Prisma.Sql {
  const id = Prisma.raw(`${alias}.id`)
  if ('ids' in f) return numeric ? Prisma.sql`${id} = ANY(${f.ids.map(Number)}::int[])` : Prisma.sql`${id} = ANY(${f.ids}::text[])`
  const parts: Prisma.Sql[] = []
  if (f.after !== null) parts.push(numeric ? Prisma.sql`${id} > ${Number(f.after)}::int` : Prisma.sql`${id} > ${f.after}`)
  if (f.partition !== null) parts.push(numeric ? Prisma.sql`left(${id}::text, 1) = ${f.partition}` : Prisma.sql`left(${id}, 1) = ${f.partition}`)
  return parts.length ? Prisma.join(parts, ' AND ') : Prisma.sql`true`
}
const page = (alias: string, f: Filter): Prisma.Sql =>
  'ids' in f ? Prisma.empty : Prisma.sql`ORDER BY ${Prisma.raw(`${alias}.id`)} LIMIT ${f.limit}`

export async function loadStates(tx: Tx, type: EntityType, f: Filter): Promise<{ id: string | number }[]> {
  if (type === 'producer') {
    const rows = await tx.$queryRaw<ProducerRow[]>`
      SELECT p.id, p.name, p.country, p.region, p.website, p.status, p.links_to, p.created_at, p.updated_at,
             coalesce(l.n, 0) AS last_change
        FROM producers p
        LEFT JOIN catalog_entity_last l ON l.entity_type = 'producer' AND l.entity_id = p.id
       WHERE ${where('p', f, false)} ${page('p', f)}`
    return rows.map(producerWire)
  }
  if (type === 'wine') {
    const rows = await tx.$queryRaw<WineRow[]>`
      SELECT p.id, p.name, p.category, p.style, p.colour, p.sparkling, p.abv, p.grapes, p.region, p.country,
             p.description, p.vinification,
             coalesce((SELECT json_agg(json_build_array(pp.producer_id, pp.role)) FROM product_producers pp WHERE pp.product_id = p.id), '[]'::json) AS producers,
             coalesce((SELECT array_agg(e.ean::text) FROM product_eans e WHERE e.product_id = p.id), '{}'::text[]) AS eans,
             p.status, p.links_to, p.created_at, p.updated_at, coalesce(l.n, 0) AS last_change
        FROM wine_products p
        LEFT JOIN catalog_entity_last l ON l.entity_type = 'wine' AND l.entity_id = p.id
       WHERE p.scope = 'shared' AND ${where('p', f, false)} ${page('p', f)}`
    return rows.map(wineWire)
  }
  if (type === 'year') {
    const rows = await tx.$queryRaw<YearRow[]>`
      SELECT v.id, v.product_id, v.year, v.abv, v.grapes, v.grapes_override, v.status, v.links_to,
             v.created_at, v.updated_at, coalesce(l.n, 0) AS last_change
        FROM wine_vintages v
        JOIN wine_products p ON p.id = v.product_id AND p.scope = 'shared'
        LEFT JOIN catalog_entity_last l ON l.entity_type = 'year' AND l.entity_id = v.id
       WHERE ${where('v', f, false)} ${page('v', f)}`
    return rows.map(yearWire)
  }
  const rows = await tx.$queryRaw<ReportRow[]>`
    SELECT r.id, r.entity_id, r.abv, r.created_at, r.resolved_at, r.resolution, r.note, coalesce(l.n, 0) AS last_change
      FROM catalog_review_items r
      LEFT JOIN catalog_entity_last l ON l.entity_type = 'report' AND l.entity_id = r.id::text
     WHERE r.reason = 'user-abv' AND ${where('r', f, true)} ${page('r', f)}`
  return rows.map(reportWire)
}

// ── The five reads ─────────────────────────────────────────────────────────────────────

export function readHandshakeOnly(): Promise<Handshake> {
  return pullSnapshot(readHandshake)
}

export type FeedPage = { expired: true } | { expired: false; body: Record<string, unknown> }

export function readFeed(after: number, limit: number): Promise<FeedPage> {
  return pullSnapshot(async (tx) => {
    const hs = await readHandshake(tx)
    const { upTo, prunedBelow } = await fence(tx)
    // Resuming from `after` needs every entry above it; entries at or below pruned_below
    // may be gone (plan § 8: `after < pruned_below` → 410, the boundary itself is kept).
    if (after < prunedBelow) return { expired: true }
    const rows = await tx.$queryRaw<FeedRow[]>`
      SELECT f.n, f.entity_type, f.entity_id, f.op, f.origin_kind, f.origin_actor, f.origin_session,
             f.origin_batch, f.origin_pos
        FROM catalog_feed f WHERE f.n > ${after} ORDER BY f.n LIMIT ${limit}`
    const states = new Map<string, unknown>()
    for (const type of ENTITY_TYPES) {
      const ids = [...new Set(rows.filter(r => r.entity_type === type).map(r => r.entity_id))]
      if (!ids.length) continue
      for (const s of await loadStates(tx, type, { ids })) states.set(`${type}:${s.id}`, s)
    }
    const entries = rows.map(r => ({
      n: Number(r.n), type: r.entity_type, id: r.entity_type === 'report' ? Number(r.entity_id) : r.entity_id,
      op: r.op, origin: originWire(r), state: states.get(`${r.entity_type}:${r.entity_id}`) ?? null,
    }))
    return { expired: false, body: { ...hs, upTo, entries, next: entries.length ? entries[entries.length - 1].n : upTo } }
  })
}

// A report number is a Postgres int: past 2^31-1 the cast would fail (a 500), so it is refused here.
export type IdTest = { test(s: string): boolean }
const REPORT_NUMBER: IdTest = { test: s => REPORT_ID.test(s) && Number(s) <= 2_147_483_647 }
// Text the database can hold in an id column (`varchar(21)`): well-formed, no NUL.
const storedText = (s: string, max: number) => s.length > 0 && s.isWellFormed() && !s.includes('\u0000') && [...s].length <= max
export function idFormat(type: EntityType): IdTest {
  return type === 'report' ? REPORT_NUMBER : ENTRY_ID
}

// `after` resumes from a page's own `next`, so it takes any NONEMPTY id the database can hold (an entry
// id column is up to 21 characters of any kind; every stored id today is 21 of the entry
// alphabet), never stalling a pager on an id a hand fix may have written. A bound parameter.
const STORED_ENTRY_ID: IdTest = { test: s => storedText(s, 21) }
export function afterFormat(type: EntityType): IdTest {
  return type === 'report' ? REPORT_NUMBER : STORED_ENTRY_ID
}
// A partition is the first character of a stored id (appendix B's `part`): any one character.
export const PARTITION: IdTest = { test: s => storedText(s, 1) }

export function readEntities(type: EntityType, f: Filter): Promise<Record<string, unknown>> {
  return pullSnapshot(async (tx) => {
    const hs = await readHandshake(tx)
    const { upTo } = await fence(tx)
    const entities = await loadStates(tx, type, f)
    if ('ids' in f) {
      const found = new Set(entities.map(e => String(e.id)))
      const missing = f.ids.filter(id => !found.has(id)).map(id => (type === 'report' ? Number(id) : id))
      return { ...hs, upTo, type, entities, missing }
    }
    const next = entities.length === f.limit ? entities[entities.length - 1].id : null
    return { ...hs, upTo, type, entities, next }
  })
}

export function readDigest(): Promise<Record<string, unknown>> {
  return pullSnapshot(async (tx) => {
    const hs = await readHandshake(tx)
    await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = '50s'`)
    const { setup, query } = splitAppendix(APPENDIX_B_WD1)
    const rows = await withAppendixPath(tx, setup, () =>
      tx.$queryRawUnsafe<{ tbl: string; part: string; n: bigint; digest: string }[]>(query))
    const { upTo } = await fence(tx)
    return { ...hs, upTo, version: 'wd1', rows: rows.map(r => ({ tbl: r.tbl, part: r.part, n: Number(r.n), digest: r.digest })) }
  }, DIGEST_TX_MS)
}

export function readPurged(after: number | null): Promise<Record<string, unknown>> {
  return pullSnapshot(async (tx) => {
    const hs = await readHandshake(tx)
    const { upTo } = await fence(tx)
    const rows = await tx.$queryRaw<{ entity_type: EntityType; entity_id: string; n: bigint }[]>`
      SELECT p.entity_type, p.entity_id, p.n FROM catalog_purged p
       WHERE ${after === null ? Prisma.sql`true` : Prisma.sql`p.n > ${after}`}
       ORDER BY p.n, p.entity_type, p.entity_id`
    const purged = rows.map(r => ({ type: r.entity_type, id: r.entity_type === 'report' ? Number(r.entity_id) : r.entity_id, n: Number(r.n) }))
    return { ...hs, upTo, purged }
  })
}

export { apiJson }
