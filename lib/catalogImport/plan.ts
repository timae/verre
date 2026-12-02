import { COUNTRY_CODES } from '@/lib/countries'
import { JsonNumber, abvText, jsonInteger } from '@/lib/catalogImport/json'

// THE PLANNER (contract v1 § 5, § 6; build plan § 6.1). Pure: the rows of one batch and the
// state loaded under the gate in, either every error (with its positions) or the accepted
// transitions in delivery order out. Rows are checked in order, each against the state the
// rows before it left; a refused row's effects are not applied, and a later row that depends
// on one is `blocked` with that row's position. Nothing is normalised: an accepted value is
// written as sent.

export type EntityType = 'producer' | 'wine' | 'year' | 'report'
export type Role = 'lead' | 'collaborator'
export type Link = { id: string; role: Role }

export type ProducerState = {
  id: string; name: string; country: string | null; region: string | null; website: string | null
  status: string; linksTo: string | null
}
export type WineState = {
  id: string; scope: string; name: string; category: string; style: string | null; colour: string | null
  sparkling: boolean; abv: string | null; grapes: string[]; region: string | null; country: string | null
  description: string | null; vinification: string | null; status: string; linksTo: string | null
  producers: Link[]; eans: string[]
}
export type YearState = {
  id: string; wine: string; year: number | null; abv: string | null; grapes: string[]; grapesOverride: boolean
  status: string; linksTo: string | null
}

// An alcohol report (`catalog_review_items`): `userAbv` = reason 'user-abv' (the only kind
// the import may close), `open` = not resolved.
export type ReportState = { id: number; vintage: string; userAbv: boolean; open: boolean }

// The input closure (build plan § 6.1), loaded under the gate (lib/catalogImport/state.ts):
// every entity a row names or references, their merge chains both ways (the pointers they
// follow, the aliases pointing at them), EVERY year of every wine a year row names or
// targets or a loaded year sits under (the occupied slots, the year redirects), the wines
// linked to a producer a lifecycle row names, the current owner of every EAN a row names and
// every EAN of a wine a row names, the reports a `close` names and the open alcohol reports
// of the loaded years, the latest `merge` / `retire` audit row's prior status of every entity
// a lifecycle row names, `lastChange` and purge records, and the fold of every string a "not
// blank once folded" rule reads.
export type State = {
  producers: Map<string, ProducerState>
  wines: Map<string, WineState>
  years: Map<string, YearState>
  eanOwner: Map<string, string>
  // EAN holders that are NOT shared wines (none today): they still hold the code, but a
  // diagnostic never names them (contract § 7.3: nothing private to one user leaves).
  privateEanOwners?: Set<string>
  lastChange: Map<string, bigint>
  purged: Set<string>
  folds: Map<string, string>
  reports: Map<number, ReportState>
  // `<type>:<id>` → the prior status the latest audit row of that action recorded.
  priors: Map<string, { merge?: string; retire?: string }>
  // The wines whose EVERY year was loaded (closureSeeds `full`): the only ones a slot check or
  // a wine merge may read. Absent = all (a unit fixture holds complete wines).
  full?: Set<string>
}

export const ROW_CODES = {
  stale: 'stale', exists: 'stale', gone: 'stale', loser_has_wines: 'stale', loser_has_years: 'stale',
  loser_has_eans: 'stale', retire_has_wines: 'stale', ref_merged: 'stale', ref_retired: 'stale',
  ean_conflict: 'stale', report_unknown: 'stale',
  field_invalid: 'invalid', field_unknown: 'invalid', field_missing: 'invalid', lead_count: 'invalid',
  unknown_ref: 'invalid', duplicate_year: 'invalid', type_op: 'invalid',
  merge_self: 'impossible', merge_cycle: 'impossible', merge_cross_wine: 'impossible', merge_chain: 'impossible',
  unmerge_not_merged: 'impossible', retire_not_live: 'impossible', unretire_not_retired: 'impossible', purged: 'impossible',
  blocked: null,
} as const
export type RowCode = keyof typeof ROW_CODES

export type RowError = {
  pos: number; op: string | null; type: string | null; id: string | number | null
  class: 'stale' | 'invalid' | 'impossible' | null; code: RowCode; field: string | null; message: string
  blockedBy?: number
  detail?: Record<string, unknown>
}

export type ProducerFields = Partial<Pick<ProducerState, 'name' | 'country' | 'region' | 'website'>>
export type WineFields = Partial<Pick<WineState, 'name' | 'category' | 'style' | 'colour' | 'sparkling' | 'abv' | 'grapes'
  | 'region' | 'country' | 'description' | 'vinification'>>
export type YearFields = Partial<Pick<YearState, 'wine' | 'year' | 'abv' | 'grapes' | 'grapesOverride'>>

export type LifecycleOp = 'merge' | 'unmerge' | 'retire' | 'unretire'
export type Transition =
  | { kind: 'producer'; pos: number; id: string; create: boolean; fields: ProducerFields; confirm: boolean; renamed: boolean }
  | { kind: 'wine'; pos: number; id: string; create: boolean; fields: WineFields; confirm: boolean
      producers: { before: Link[]; after: Link[] } | null; reindex: boolean }
  // `slots`: the year slot (`<wine>|<year or nv>`) a create takes, or a move / year change
  // frees and takes; null when the row leaves its slot (the executor's runs read it).
  | { kind: 'year'; pos: number; id: string; create: boolean; fields: YearFields; confirm: boolean; moveFrom: string | null
      slots: { from: string | null; to: string } | null }
  // status + links_to + the audit row (contract § 5.2–5.4). `auditPrior`: the prior status the
  // audit row records (a re-point carries the original one forward, so an unmerge restores it);
  // `target`: the survivor a merge points at or an unmerge leaves (the audit row's target_id,
  // required for both by catalog_audit_target_check), null otherwise.
  | { kind: 'lifecycle'; pos: number; type: 'producer' | 'wine' | 'year'; id: string; op: LifecycleOp
      status: string; linksTo: string | null; auditPrior: string; target: string | null }
  | { kind: 'close'; pos: number; id: number; reason: string }

// What the accepted rows change that a bottle or a save copies (build plan § 7.2), before the
// alias closure (lib/catalogImport/follow.ts closes it over aliases in both states). Creates
// are left out: no bottle names a new id. Retire and unretire change nothing copied.
export type Touched = { producers: string[]; wines: string[]; years: string[] }

export type PlanOk = {
  ok: true
  transitions: Transition[]
  // The final EAN set of every wine whose set a row sent, and the positions of the rows that
  // sent it (the journal's positions for the EAN statements).
  eans: Map<string, string[]>
  eanPositions: Map<string, number[]>
  touched: Touched
}
export type PlanRefused = { ok: false; errors: RowError[]; truncated: boolean }
export type PlanResult = PlanOk | PlanRefused

export const MAX_ERRORS = 1000
// Collected before the cut: room for duplicates and late errors; rows past it are dropped
// (positions only grow, so the first MAX_ERRORS by position are always kept).
const KEEP_ERRORS = 2 * MAX_ERRORS
export const ENTRY_ID = /^[A-Za-z0-9_-]{21}$/
const TYPES: readonly EntityType[] = ['producer', 'wine', 'year', 'report']
const YEAR_MIN = 1800
const YEAR_MAX = 2200
const STYLES = ['dessert', 'fortified']
const COLOURS = ['red', 'white', 'rose']
const EAN_FORMAT = /^([0-9]{8}|[0-9]{12}|[0-9]{13}|[0-9]{14})$/

const FIELDS: Record<'producer' | 'wine' | 'year', readonly string[]> = {
  producer: ['name', 'country', 'region', 'website'],
  wine: ['name', 'category', 'style', 'colour', 'sparkling', 'abv', 'grapes', 'region', 'country', 'description', 'vinification', 'producers', 'eans'],
  year: ['wine', 'year', 'abv', 'grapes', 'grapesOverride'],
}
const FOLDED_FIELDS = ['name', 'region', 'description', 'vinification']

// The SQL function gtin_check_digit_ok, ported (pinned against it by the integration suite).
export function gtinCheckDigitOk(code: string): boolean {
  if (!/^[0-9]+$/.test(code)) return false
  let total = 0
  let weight = 3
  for (let i = code.length - 2; i >= 0; i--) { total += Number(code[i]) * weight; weight = 4 - weight }
  return (10 - (total % 10)) % 10 === Number(code[code.length - 1])
}

const codePoints = (s: string) => [...s].length
// Over `max` code points? Decided by the length first (a code point is at most 2 UTF-16 units),
// so a 5 MiB string is refused without being spread.
const overMax = (s: string, max: number) => s.length > 2 * max || (s.length > max && codePoints(s) > max)
// The longest value a folded field takes (description, vinification: 1,000 code points).
const MAX_FOLDED = 1000
// Text the database can store exactly: well-formed UTF-16 (no lone surrogate, which would
// reach Postgres as U+FFFD) and no NUL (Postgres text refuses it).
const storable = (s: string) => s.isWellFormed() && !s.includes('\u0000')
const key = (type: EntityType, id: string) => `${type}:${id}`
const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof JsonNumber)

// Every string a "not blank once folded" rule will read: the loader folds them in ONE
// statement (`catalog_fold_v1`), so the planner stays pure and agrees with the CHECKs.
export function foldCandidates(rows: Record<string, unknown>[]): string[] {
  const out = new Set<string>()
  for (const r of rows) {
    if (r.op !== 'upsert' || (r.type !== 'producer' && r.type !== 'wine')) continue
    for (const f of FOLDED_FIELDS) {
      const v = r[f]
      // Only a value that can pass its length rule is folded (in SQL, under the gate).
      if (typeof v === 'string' && !overMax(v, MAX_FOLDED) && storable(v)) out.add(v)
    }
  }
  return [...out]
}

// The ids the loader reads (the closure's seeds), from the rows' shapes alone. `lifecycle`:
// the entities a merge, unmerge, retire or unretire names (loser and survivor): their alias
// closure, audit priors and (a producer) linked wines are loaded too. `reports`: the numbers
// a close names. `full`: the wines whose every year is loaded (a year row's `wine`, a wine
// lifecycle row's wines); `slotYears`: the year rows that can take, free or move a slot (a
// `wine` or `year` sent), whose stored wine is loaded in full too. An abv or grapes update
// loads only its own year (perf gate 2026-12-01: every year of every named year's wine was
// 25,920 rows for 1,000 years on the dev catalogue).
export type ClosureSeeds = {
  producers: string[]; wines: string[]; years: string[]; eans: string[]; reports: number[]
  lifecycle: { producers: string[]; wines: string[]; years: string[] }
  full: string[]; slotYears: string[]
}
export function closureSeeds(rows: Record<string, unknown>[]): ClosureSeeds {
  const producers = new Set<string>(), wines = new Set<string>(), years = new Set<string>(), eans = new Set<string>()
  const reports = new Set<number>()
  const lc = { producer: new Set<string>(), wine: new Set<string>(), year: new Set<string>() }
  const full = new Set<string>(), slotYears = new Set<string>()
  const idOf = (v: unknown) => (typeof v === 'string' && ENTRY_ID.test(v) ? v : null)
  for (const r of rows) {
    const id = idOf(r.id)
    if (r.type === 'producer' && id) producers.add(id)
    if (r.type === 'wine' && id) wines.add(id)
    if (r.type === 'year' && id) years.add(id)
    // A set over its cap is refused at its row: it seeds no lookup and no lock.
    if (r.type === 'wine' && Array.isArray(r.producers) && r.producers.length <= MAX_PRODUCERS) {
      for (const l of r.producers) if (isObject(l)) { const p = idOf(l.id); if (p) producers.add(p) }
    }
    if (r.type === 'wine' && Array.isArray(r.eans) && r.eans.length <= MAX_EANS) for (const e of r.eans) if (typeof e === 'string' && EAN_FORMAT.test(e)) eans.add(e)
    if (r.type === 'year') { const w = idOf(r.wine); if (w) { wines.add(w); full.add(w) } }
    if (r.type === 'year' && id && r.op === 'upsert' && (Object.hasOwn(r, 'wine') || Object.hasOwn(r, 'year'))) slotYears.add(id)
    const into = idOf(r.into)
    if (into && r.type === 'producer') producers.add(into)
    if (into && r.type === 'wine') wines.add(into)
    if (into && r.type === 'year') years.add(into)
    if (r.op !== 'upsert' && r.op !== 'close' && (r.type === 'producer' || r.type === 'wine' || r.type === 'year')) {
      if (id) lc[r.type].add(id)
      if (into) lc[r.type].add(into)
      if (r.type === 'wine') { if (id) full.add(id); if (into) full.add(into) }
    }
    if (r.op === 'close' && r.id instanceof JsonNumber) {
      const n = jsonInteger(r.id)
      if (n !== null && n > BigInt(0) && n <= BigInt(2147483647)) reports.add(Number(n))
    }
  }
  const sort = (s: Set<string>) => [...s].sort()
  return {
    producers: sort(producers), wines: sort(wines), years: sort(years), eans: sort(eans), reports: [...reports].sort((a, b) => a - b),
    lifecycle: { producers: sort(lc.producer), wines: sort(lc.wine), years: sort(lc.year) },
    full: sort(full), slotYears: sort(slotYears),
  }
}

// ── Field rules (contract § 5.1) ────────────────────────────────────────────────────────

type Check<T> = { ok: true; value: T } | { ok: false; message: string }
const good = <T>(value: T): Check<T> => ({ ok: true, value })
const bad = <T>(message: string): Check<T> => ({ ok: false, message })

function folded(state: State, s: string): string {
  const f = state.folds.get(s)
  if (f === undefined) throw new Error('catalogue import: a folded value was not loaded')
  return f
}

function textRule(state: State, v: unknown, { max, nullable, foldedNotBlank, min = 0 }: { max: number; nullable: boolean; foldedNotBlank: boolean; min?: number }, what: string): Check<string | null> {
  if (v === null) return nullable ? good(null) : bad(`${what} may not be null`)
  if (typeof v !== 'string' || !storable(v)) return bad(`${what} must be a string (well-formed, no NUL)`)
  if (overMax(v, max) || codePoints(v) < min) return bad(`${what} must be ${min} to ${max} characters`)
  if (foldedNotBlank && folded(state, v) === '') return bad(`${what} must not be blank once folded`)
  return good(v)
}

function nameRule(state: State, v: unknown): Check<string> {
  return textRule(state, v, { max: 255, min: 1, nullable: false, foldedNotBlank: true }, 'name') as Check<string>
}

function countryRule(v: unknown): Check<string | null> {
  if (v === null) return good(null)
  return typeof v === 'string' && COUNTRY_CODES.has(v) ? good(v) : bad('country must be an ISO 3166-1 alpha-2 code or null')
}

function websiteRule(v: unknown): Check<string | null> {
  if (v === null) return good(null)
  if (typeof v !== 'string' || overMax(v, 512) || !storable(v)) return bad('website must be at most 512 characters or null')
  if (!/^https?:\/\/[^\s\u0000-\u001f\u007f]+$/i.test(v)) return bad('website must be an http(s):// address')
  try {
    const u = new URL(v)
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || !u.hostname) return bad('website must be an http(s):// address')
  } catch { return bad('website must be an http(s):// address') }
  return good(v)
}

function abvRule(v: unknown): Check<string | null> {
  if (v === null) return good(null)
  if (!(v instanceof JsonNumber)) return bad('abv must be a number or null')
  const t = abvText(v)
  return t === null ? bad('abv must be from 0 to 25 with at most two decimals') : good(t)
}

// Size caps on the three unbounded sets (ruled 2026-12-01, interpretation 32; told to the data
// side): a stored entity stays small enough that a 1,000-entry pull page fits the instance's
// memory. The dev catalogue's largest: 16 grapes, a 31-character grape, 1 producer, 1 EAN.
export const MAX_GRAPES = 50
export const MAX_GRAPE_CHARS = 100
export const MAX_EANS = 50
export const MAX_PRODUCERS = 20

function grapesRule(v: unknown): Check<string[]> {
  if (!Array.isArray(v) || !v.every(g => typeof g === 'string')) return bad('grapes must be an array of strings (well-formed, no NUL)')
  if (v.length > MAX_GRAPES) return bad(`grapes holds at most ${MAX_GRAPES} names`)
  if (v.some(g => overMax(g, MAX_GRAPE_CHARS))) return bad(`a grape name has at most ${MAX_GRAPE_CHARS} characters`)
  if (!v.every(g => storable(g))) return bad('grapes must be an array of strings (well-formed, no NUL)')
  return good(v as string[])
}

function boolRule(v: unknown, what: string): Check<boolean> {
  return typeof v === 'boolean' ? good(v) : bad(`${what} must be true or false`)
}

function enumRule(v: unknown, values: readonly string[], what: string, nullable: boolean): Check<string | null> {
  if (v === null) return nullable ? good(null) : bad(`${what} may not be null`)
  return typeof v === 'string' && values.includes(v) ? good(v) : bad(`${what} must be one of ${values.join(', ')}${nullable ? ' or null' : ''}`)
}

function linksRule(v: unknown): Check<Link[]> {
  if (!Array.isArray(v)) return bad('producers must be an array of { id, role }')
  if (v.length > MAX_PRODUCERS) return bad(`producers holds at most ${MAX_PRODUCERS} links`)
  const seen = new Set<string>()
  const out: Link[] = []
  for (const l of v) {
    if (!isObject(l) || Object.keys(l).some(k => k !== 'id' && k !== 'role')) return bad('producers must be an array of { id, role }')
    if (typeof l.id !== 'string' || !ENTRY_ID.test(l.id)) return bad('a producer link id must be a 21-character entry id')
    if (l.role !== 'lead' && l.role !== 'collaborator') return bad('a producer link role must be lead or collaborator')
    if (seen.has(l.id)) return bad('producers names a producer twice')
    seen.add(l.id)
    out.push({ id: l.id, role: l.role })
  }
  return good(out)
}

function eansRule(v: unknown): Check<string[]> {
  if (!Array.isArray(v)) return bad('eans must be an array of codes')
  if (v.length > MAX_EANS) return bad(`eans holds at most ${MAX_EANS} codes`)
  const seen = new Set<string>()
  for (const e of v) {
    if (typeof e !== 'string' || !EAN_FORMAT.test(e)) return bad('an EAN must be 8, 12, 13 or 14 digits')
    if (!gtinCheckDigitOk(e)) return bad('an EAN has a wrong check digit')
    if (seen.has(e)) return bad('eans names a code twice')
    seen.add(e)
  }
  return good(v as string[])
}

function yearValueRule(v: unknown): Check<number | null> {
  if (v === null) return good(null)
  const n = jsonInteger(v)
  if (n === null || n < BigInt(YEAR_MIN) || n > BigInt(YEAR_MAX)) return bad(`year must be an integer from ${YEAR_MIN} to ${YEAR_MAX}, or null`)
  return good(Number(n))
}

// ── The planner ─────────────────────────────────────────────────────────────────────────

type Working = {
  producers: Map<string, ProducerState>
  wines: Map<string, WineState>
  years: Map<string, YearState>
}
type Entity = ProducerState | WineState | YearState
type CatType = 'producer' | 'wine' | 'year'

const yearSlot = (y: number | null) => (y === null ? 'nv' : String(y))
const sameLinks = (a: Link[], b: Link[]) =>
  a.length === b.length && a.every(l => b.some(m => m.id === l.id && m.role === l.role))
const leadOf = (links: Link[]) => links.find(l => l.role === 'lead')?.id ?? null
const differs = (a: unknown, b: unknown) => JSON.stringify(a) !== JSON.stringify(b)
// "live" for retire (contract § 5.4, build plan § 6.1): provisional, confirmed or archived.
const LIVE = ['provisional', 'confirmed', 'archived']
// The read limit: a merge chain of more hops does not resolve (lib/catalogEntries.ts).
export const MERGE_CAP = 10
// An unmerge / unretire with no recorded prior status (the release prechecks require there is
// none on prod): the status a delivered entry lands in.
const PRIOR_FALLBACK = 'confirmed'

// A merge chain from `id` along `links_to` (`id` first), bounded and cycle-safe.
function chainIn(map: Map<string, { linksTo: string | null }>, id: string): string[] {
  const out = [id]
  let cur = map.get(id)
  while (cur?.linksTo && out.length <= MERGE_CAP + 1 && !out.includes(cur.linksTo)) {
    out.push(cur.linksTo)
    cur = map.get(cur.linksTo)
  }
  return out
}

// Every row is checked against the state the rows before it left; a late check (at the end of
// the batch) that refuses an otherwise accepted row plans the batch AGAIN with that row
// refused, so a row that relied on it comes back `blocked` by it (build plan § 6.1: blocked
// propagates through late violations too). Rows refused this way keep their late errors.
// Each round that is not the last refuses at least one more row, so a batch takes at most
// one round per row plus one; nothing is cut short (contract § 4.3: every error found).
function round(rows: Record<string, unknown>[], state: State, forced: Map<number, RowError[]>): { result: PlanResult; done: boolean } {
  const r = planOnce(rows, state, forced)
  // A forced row is refused and so never raises a late error again; the guard only keeps a
  // future check that broke that rule from looping.
  if (!r.late.size || [...r.late.keys()].every(pos => forced.has(pos))) return { result: r.result, done: true }
  // A row found `blocked` by a LATER refused row (one that would have made its check pass): that
  // later row is frozen with the errors it has now, and so is every row it depends on in turn
  // (along its own `blocked` entries), so each keeps its reason in every later round and is never
  // blocked back. A later round could otherwise erase a reason that depended on the waiting row
  // (unmerge Y, unmerge Y again, merge Y back: the second unmerge is wrong only while the first
  // applies), and a lifecycle row on a tainted entity skips its own checks altogether.
  // Every late `blocked` entry, in either direction, freezes its blocker's chain: a row not yet
  // forced is frozen with its errors of this round (as collected, before the ACK's cap); a row
  // already forced is followed through its saved errors.
  const byPos = new Map<number, RowError[]>()
  for (const e of r.all) { const l = byPos.get(e.pos); if (l) l.push(e); else byPos.set(e.pos, [e]) }
  for (const [pos, errs] of r.late) forced.set(pos, errs)
  const visited = new Set<number>()
  const todo: number[] = []
  for (const errs of r.late.values()) for (const e of errs) if (e.code === 'blocked' && e.blockedBy !== undefined) todo.push(e.blockedBy)
  while (todo.length) {
    const x = todo.pop()!
    if (visited.has(x)) continue
    visited.add(x)
    let own = forced.get(x)
    if (!own) { own = byPos.get(x); if (!own) continue; forced.set(x, own) }
    for (const e of own) if (e.code === 'blocked' && e.blockedBy !== undefined) todo.push(e.blockedBy)
  }
  return { result: r.result, done: false }
}

export function plan(rows: Record<string, unknown>[], state: State): PlanResult {
  const forced = new Map<number, RowError[]>()
  for (;;) {
    const r = round(rows, state, forced)
    if (r.done) return r.result
  }
}

// The import's form (lib/catalogImport/session.ts): the FIRST round runs under the gate and
// decides. A batch that needs a second is refused already (a late refusal stands in every
// later round), and the later rounds only work out which rows are `blocked` by it: they run
// after the gate is given back, on the state already loaded, yielding to the event loop
// between rounds (a crafted chain can need one round per row: 999 rows took 2.2 s in all,
// sandbox, in-process, 2026-12-01; one round of them a few ms). Each round copies the whole
// closure, so a crafted chain over a large one could outlast the batch's transaction (45 s) and
// never seal: past ROUNDS_BUDGET_MS the refusal is sealed as the last round left it, marked
// `truncated` (interpretation 37; rows that depend on a refusal not reached yet are listed
// without `blocked`).
export const ROUNDS_BUDGET_MS = 20_000
// A test seam (the integration suite's § 9: the gate is free between rounds); never consulted
// in production.
const ROUND_HOOK = Symbol.for('verre.catalogImport.betweenRounds')
export function planFirst(rows: Record<string, unknown>[], state: State): { result: PlanResult } | { rest: (budgetMs?: number) => Promise<PlanResult> } {
  const forced = new Map<number, RowError[]>()
  const first = round(rows, state, forced)
  if (first.done) return { result: first.result }
  return {
    rest: async (budgetMs = ROUNDS_BUDGET_MS) => {
      const until = Date.now() + budgetMs
      for (;;) {
        await new Promise<void>(resolve => setImmediate(resolve))
        if (process.env.NODE_ENV !== 'production') await (globalThis as unknown as Record<symbol, (() => Promise<void>) | undefined>)[ROUND_HOOK]?.()
        const r = round(rows, state, forced)
        if (r.done) return r.result
        // Every round after the first is a refusal (its forced rows are refused).
        if (Date.now() >= until && !r.result.ok) return { ...r.result, truncated: true }
      }
    },
  }
}

// Late diagnostics are bounded as they are collected (1,000 wines × 50 codes, or a merge
// family's years × its causes): past LATE_KEEP the lists are cut to the lowest positions,
// KEEP_ERRORS errors in all, every refused position keeping its first error (it is forced on
// the next round, and a forced row needs one). A dropped error has KEEP_ERRORS errors at
// lower or equal positions, so it could never be among the ACK's first MAX_ERRORS.
const LATE_KEEP = 2 * KEEP_ERRORS
function pruneLate(late: Map<number, RowError[]>): number {
  let kept = 0
  for (const pos of [...late.keys()].sort((a, b) => a - b)) {
    const list = late.get(pos)!
    const room = Math.max(1, KEEP_ERRORS - kept)
    if (list.length > room) list.length = room
    kept += list.length
  }
  return kept
}

// `all`: every error collected, before the ACK's cap (round() freezes from it).
function planOnce(rows: Record<string, unknown>[], state: State, forced: Map<number, RowError[]>): { result: PlanResult; late: Map<number, RowError[]>; all: RowError[] } {
  const w: Working = { producers: new Map(state.producers), wines: new Map(state.wines), years: new Map(state.years) }
  const reports = new Map([...state.reports].map(([id, r]) => [id, { ...r }]))
  const priors = new Map([...state.priors].map(([k, p]) => [k, { ...p }]))
  const errors: RowError[] = []
  let overflow = false
  const transitions: Transition[] = []
  // A key an earlier refused row touched → the first such position (`blocked`).
  const taint = new Map<string, number>()
  // Entities created by an earlier row of this batch (accepted or refused): their `seen` is null.
  const createdAt = new Map<string, number>()
  const finalEans = new Map<string, { set: string[]; pos: number }>()
  // The rows whose subject is an entity (`<type>:<id>` → positions, increasing).
  const rowsNaming = new Map<string, number[]>()
  const nameRow = (k: string, pos: number) => { const l = rowsNaming.get(k); if (l) l.push(pos); else rowsNaming.set(k, [pos]) }
  // The rows that sent a wine's `eans` (the journal's positions for its EAN statements).
  const eanSetters = new Map<string, number[]>()
  // Accepted lifecycle and move rows per entity (the late checks' causes), and the entities
  // merged by this batch and still merged (`<type>:<id>` → the latest merge row).
  const changedAt = new Map<string, number[]>()
  const mergedAt = new Map<string, number>()
  // The years this batch unmerged (`<id>` → the latest such row): a year made live under a wine
  // that stays merged away is refused at batch end.
  const unmergedAt = new Map<string, number>()
  const touched = { producers: new Set<string>(), wines: new Set<string>(), years: new Set<string>() }
  const changed = (k: string, pos: number) => changedAt.set(k, [...(changedAt.get(k) ?? []), pos])
  const mapOf = (t: CatType): Map<string, Entity> => (t === 'producer' ? w.producers : t === 'wine' ? w.wines : w.years) as Map<string, Entity>
  // Who points at whom (kept current as lifecycle rows apply), and which wines link a producer.
  const incoming = { producer: new Map<string, Set<string>>(), wine: new Map<string, Set<string>>(), year: new Map<string, Set<string>>() }
  const point = (t: CatType, from: string, to: string | null, add: boolean) => {
    if (!to) return
    const m = incoming[t]
    if (add) m.set(to, (m.get(to) ?? new Set()).add(from))
    else m.get(to)?.delete(from)
  }
  for (const t of ['producer', 'wine', 'year'] as const) for (const e of mapOf(t).values()) point(t, e.id, e.linksTo, true)
  const linkedWines = new Map<string, Set<string>>()
  const relink = (wine: string, before: Link[], after: Link[]) => {
    for (const l of before) linkedWines.get(l.id)?.delete(wine)
    for (const l of after) linkedWines.set(l.id, (linkedWines.get(l.id) ?? new Set()).add(wine))
  }
  for (const x of w.wines.values()) relink(x.id, [], x.producers)
  const reportsOfYear = new Map<string, number[]>()
  for (const r of reports.values()) if (r.userAbv) reportsOfYear.set(r.vintage, [...(reportsOfYear.get(r.vintage) ?? []), r.id])
  // The longest chain of aliases pointing (through each other) at `id`, in hops.
  const depthIn = (t: CatType, id: string): number => {
    let level = [id], depth = 0
    const seen = new Set(level)
    while (depth <= MERGE_CAP + 1) {
      const next = level.flatMap(x => [...(incoming[t].get(x) ?? [])]).filter(x => !seen.has(x))
      if (!next.length) return depth
      for (const x of next) seen.add(x)
      level = next
      depth++
    }
    return depth
  }
  const chainOf = (t: CatType, id: string) => chainIn(mapOf(t), id)
  const resolveWine = (id: string) => chainOf('wine', id).at(-1)!
  const sharedWine = (id: string) => w.wines.get(id)?.scope === 'shared'
  // The occupied year slots of a wine, kept current as rows apply.
  const slots = new Map<string, Map<string, string>>()
  const slotsOf = (wine: string) => {
    let m = slots.get(wine)
    if (!m) {
      // 🔒 Never decide a slot on a wine whose years were not all loaded (state.ts loads them
      // only for the rows that can take, free or move a slot, and for wine lifecycle rows).
      if (state.full && !state.full.has(wine)) throw new Error(`catalogue import: the closure holds only some years of ${wine}`)
      m = new Map()
      for (const y of w.years.values()) if (y.wine === wine) m.set(yearSlot(y.year), y.id)
      slots.set(wine, m)
    }
    return m
  }

  rows.forEach((row, pos) => {
    const op = row.op as string
    const type = typeof row.type === 'string' && (TYPES as readonly string[]).includes(row.type) ? row.type as EntityType : null
    const rawId = typeof row.id === 'string' || typeof row.id === 'number' ? row.id : row.id instanceof JsonNumber ? Number(row.id.source) : null
    const errs: RowError[] = []
    // Diagnostics are bounded as they are collected (a row of 100,000 unknown fields must not
    // build 100,000 errors for an ACK that keeps 1,000): past the cap they are dropped, and the
    // count past MAX_ERRORS still marks the ACK `truncated`.
    const err = (code: RowCode, field: string | null, message: string, extra: Partial<RowError> = {}) => {
      if (errs.length < KEEP_ERRORS) errs.push({ pos, op, type: typeof row.type === 'string' ? row.type : null, id: rawId, class: ROW_CODES[code], code, field, message, ...extra })
      else overflow = true
    }
    const deps: string[] = []
    const effects: string[] = []
    // A state-dependent check that reads what an earlier REFUSED row touched can't be judged:
    // the row is `blocked` by that row instead (the check is skipped).
    const tainted = (k: string) => { deps.push(k); return taint.has(k) }

    const finish = (accept: (() => void) | null) => {
      const late = forced.get(pos)
      // A row refused at batch end was ACCEPTED when that refusal was found, so whatever taints
      // it now was refused in the same round (two wines claiming one EAN): its own late error
      // is the reason, not a `blocked` by its co-refused neighbour.
      // A running minimum: a long EAN set can name the same blocker thousands of times.
      let blocker: number | undefined
      if (!late) for (const d of deps) { const b = taint.get(d); if (b !== undefined && (blocker === undefined || b < blocker)) blocker = b }
      if (blocker !== undefined) err('blocked', null, `depends on the refused row at position ${blocker}`, { blockedBy: blocker })
      // A forced row's errors, each once: a row frozen with its own errors (round(), above) finds
      // most of them again when its checks run (only those are compared; a late row has none).
      if (late) {
        const sig = (x: RowError) => `${x.code}\u0000${x.field}\u0000${x.message}\u0000${x.blockedBy}\u0000${JSON.stringify(x.detail ?? null)}`
        const own = errs.length ? new Set(errs.map(sig)) : null
        for (const e of late) if (!own?.has(sig(e))) errs.push(e)
      }
      if (errs.length || !accept) {
        for (const e of errs) { if (errors.length < KEEP_ERRORS) errors.push(e); else overflow = true }
        for (const k of effects) if (!taint.has(k)) taint.set(k, pos)
        return
      }
      accept()
    }

    if (!type || (op === 'close') !== (type === 'report')) {
      if (!('type' in row)) err('field_missing', 'type', 'type is required')
      else if (!type) err('field_invalid', 'type', 'type must be producer, wine, year or report')
      else err('type_op', 'type', `${op} is not allowed for this type`)
      if (type && type !== 'report' && typeof row.id === 'string') effects.push(key(type, row.id))
      return finish(null)
    }
    const present = (f: string) => f in row

    // ── close: a report handled, value not taken (contract § 5.5) ──
    if (op === 'close') {
      for (const k of Object.keys(row)) if (!['op', 'type', 'id', 'reason'].includes(k)) err('field_unknown', k, 'unknown field for a report close')
      const n = row.id instanceof JsonNumber ? jsonInteger(row.id) : null
      const id = n !== null && n > BigInt(0) && n <= BigInt(2147483647) ? Number(n) : null
      if (!present('id')) err('field_missing', 'id', 'id is required')
      else if (id === null) err('field_invalid', 'id', 'id must be a report number')
      let reason: string | undefined
      if (!present('reason')) err('field_missing', 'reason', 'reason is required')
      else if (typeof row.reason !== 'string' || overMax(row.reason, 255) || !storable(row.reason)) err('field_invalid', 'reason', 'reason must be a string of at most 255 characters (well-formed, no NUL)')
      else reason = row.reason
      if (id === null) return finish(null)
      const k = key('report', String(id))
      effects.push(k)
      nameRow(k, pos)
      const report = reports.get(id)
      if (!tainted(k) && !report?.userAbv) err('report_unknown', null, 'not an alcohol report')
      return finish(reason !== undefined && report?.userAbv ? () => {
        // Already closed (before the batch, by an earlier row, or settled by an earlier
        // year's alcohol): a no-op.
        if (!report.open) return
        report.open = false
        touched.years.add(report.vintage)
        transitions.push({ kind: 'close', pos, id, reason })
      } : null)
    }

    const t = type as CatType
    const lifecycle = op !== 'upsert'

    // ── shape: id, seen, unknown fields ──
    const allowed = ['op', 'type', 'id', 'seen', ...(op === 'upsert' ? FIELDS[t] : op === 'merge' ? ['into'] : [])]
    for (const k of Object.keys(row)) if (!allowed.includes(k)) err('field_unknown', k, `unknown field for ${t} ${op}`)
    const id = typeof row.id === 'string' && ENTRY_ID.test(row.id) ? row.id : null
    if (!('id' in row)) err('field_missing', 'id', 'id is required')
    else if (!id) err('field_invalid', 'id', 'id must be a 21-character entry id')
    let seen: bigint | null | undefined
    if (!('seen' in row)) err('field_missing', 'seen', lifecycle ? 'seen is required' : 'seen is required (null for a create)')
    else if (row.seen === null) seen = null
    else {
      const n = jsonInteger(row.seen)
      if (n === null || n < BigInt(0)) err('field_invalid', 'seen', 'seen must be a non-negative integer or null')
      else seen = n
    }
    let into: string | null = null
    if (op === 'merge') {
      if (!present('into')) err('field_missing', 'into', 'into is required')
      else if (typeof row.into !== 'string' || !ENTRY_ID.test(row.into)) err('field_invalid', 'into', 'into must be a 21-character entry id')
      else into = row.into
    }
    if (!id) return finish(null)
    const k = key(t, id)
    effects.push(k)
    deps.push(k)
    nameRow(k, pos)
    // Narrower effects for the end-of-batch checks only a status change or a move can satisfy:
    // a refused fact edit can't empty a merged-away wine or a retiring producer (contract § 4.3,
    // `blocked` = depends on the bad row).
    if (op === 'merge' || op === 'retire') effects.push(`ends:${k}`)
    // Only a merge into ANOTHER entry can put a year back under a merge.
    if (op === 'merge' && into !== null && into !== id) effects.push(`merges:${k}`)
    if (op === 'unmerge') effects.push(`unmerges:${k}`)
    // Only an explicit empty replacement can leave a merged-away wine without EANs.
    if (t === 'wine' && op === 'upsert' && Array.isArray(row.eans) && row.eans.length === 0) effects.push(`eanclear:${k}`)

    // ── existence and `seen` (frozen pre-batch lastChange) ──
    const storedBefore = t === 'producer' ? state.producers.get(id) : t === 'wine' ? state.wines.get(id) : state.years.get(id)
    const ownedBefore = t === 'wine' ? state.wines.get(id)?.scope === 'owned'
      : t === 'year' ? state.wines.get(state.years.get(id)?.wine ?? '')?.scope === 'owned' : false
    const existedBefore = storedBefore !== undefined && !ownedBefore
    const createdEarlier = createdAt.has(k)
    let create = false
    if (seen !== undefined) {
      if (existedBefore) {
        const last = state.lastChange.get(k) ?? BigInt(0)
        if (seen === null && !lifecycle) err('exists', null, 'create of an id that exists (send its lastChange as seen)')
        else if (seen === null) err('stale', 'seen', `seen must be the entity's lastChange (now ${last})`)
        else if (seen !== last) err('stale', 'seen', `changed since ${seen} (now ${last})`)
      } else if (storedBefore !== undefined) {
        // An owned entry is outside the export: to the data side its id does not exist,
        // yet it can't be created.
        if (lifecycle || seen !== null) err('gone', null, 'the id is not on prod')
        else err('exists', null, 'create of an id that exists')
      } else if (createdEarlier) {
        if (seen !== null) err('stale', 'seen', 'seen must be null on a row of an id created earlier in this batch')
      } else if (lifecycle) {
        err('gone', null, 'the id is not on prod')
      } else if (state.purged.has(k)) {
        err(seen === null ? 'purged' : 'gone', null, seen === null ? 'the id was purged and cannot be created again' : 'the id is not on prod')
      } else if (seen !== null) {
        err('gone', null, 'the id is not on prod')
      } else {
        create = true
      }
    }
    if (create) createdAt.set(k, pos)

    // ── merge, unmerge, retire, unretire (contract § 5.2–5.4) ──
    if (lifecycle) {
      const cur = mapOf(t).get(id)
      // An owned entry is answered exactly like an unknown id: no check reads its state.
      if (!cur || taint.has(k) || ownedBefore) {
        if (!cur && !errs.length && !taint.has(k)) err('gone', null, 'the id is not on prod')
        // A self-merge is wrong whatever the state: listed even while the entity is tainted.
        else if (cur && !ownedBefore && op === 'merge' && into === id) err('merge_self', 'into', 'an entry cannot be merged into itself')
        return finish(null)
      }
      const p = priors.get(k) ?? {}
      const apply = (status: string, linksTo: string | null, auditPrior: string, after: () => void) => {
        point(t, id, cur.linksTo, false)
        point(t, id, linksTo, true)
        mapOf(t).set(id, { ...cur, status, linksTo })
        priors.set(k, p)
        after()
        transitions.push({ kind: 'lifecycle', pos, type: t, id, op: op as LifecycleOp, status, linksTo, auditPrior, target: op === 'merge' ? linksTo : op === 'unmerge' ? cur.linksTo : null })
      }
      const touch = () => (t === 'producer' ? touched.producers : t === 'wine' ? touched.wines : touched.years).add(id)

      if (op === 'merge') {
        if (into === id) err('merge_self', 'into', 'an entry cannot be merged into itself')
        else if (into && !tainted(key(t, into))) {
          const s = mapOf(t).get(into)
          if (!s || (t === 'wine' && !sharedWine(into)) || (t === 'year' && !sharedWine((s as YearState).wine))) {
            err('unknown_ref', 'into', 'into names an unknown entry', { detail: { ref: into } })
          } else {
            if (s.status === 'linked') err('ref_merged', 'into', 'into names a merged-away entry (point at the final survivor)', { detail: { ref: into } })
            else if (s.status === 'rejected') err('ref_retired', 'into', 'into names a retired entry', { detail: { ref: into } })
            const chain = chainOf(t, into)
            if (chain.includes(id)) err('merge_cycle', 'into', 'the survivor resolves back to the loser')
            else if (depthIn(t, id) + chain.length > MERGE_CAP) err('merge_chain', 'into', `the merge would leave a chain longer than ${MERGE_CAP} steps`)
            if (t === 'year') {
              const lw = (cur as YearState).wine, sw = (s as YearState).wine
              const wines = [...new Set([...chainOf('wine', lw), ...chainOf('wine', sw)])]
              if (!wines.some(x => tainted(key('wine', x))) && resolveWine(lw) !== resolveWine(sw)) {
                err('merge_cross_wine', 'into', 'the two years belong to different wines (merge the wines first)')
              }
            }
          }
        }
        return finish(into ? () => {
          // A merge into the survivor it already points at changes nothing (no write, no audit),
          // but its end-of-batch loser checks still hold (a row before it may have given the
          // loser an EAN, a year or a link).
          if (cur.status === 'linked' && cur.linksTo === into) { mergedAt.set(k, pos); return }
          // A re-point keeps the status the entry had when its current merge began.
          const auditPrior = cur.status === 'linked' ? (p.merge ?? PRIOR_FALLBACK) : cur.status
          p.merge = auditPrior
          apply('linked', into, auditPrior, () => { mergedAt.set(k, pos); changed(k, pos); touch() })
        } : null)
      }
      if (op === 'unmerge') {
        if (cur.status !== 'linked') err('unmerge_not_merged', null, 'the entry is not merged')
        return finish(() => apply(p.merge ?? PRIOR_FALLBACK, null, 'linked', () => {
          mergedAt.delete(k); changed(k, pos); touch()
          if (t === 'year') unmergedAt.set(id, pos)
        }))
      }
      if (op === 'retire') {
        if (!LIVE.includes(cur.status)) err('retire_not_live', null, 'only a live entry (provisional, confirmed or archived) can be retired')
        else if (t === 'producer' && !tainted(`unlinks:${id}`)) {
          const linked = [...(linkedWines.get(id) ?? [])].sort()
          if (!linked.some(x => tainted(`ends:wine:${x}`))) {
            const live = linked.filter(x => { const s = w.wines.get(x)!.status; return s !== 'linked' && s !== 'rejected' })
            if (live.length) err('retire_has_wines', null, 'the producer still has live wines (retire or move them first)', { detail: { wines: live.filter(sharedWine).slice(0, 20) } })
          }
        }
        return finish(() => { p.retire = cur.status; apply('rejected', cur.linksTo, cur.status, () => {}) })
      }
      // unretire
      if (cur.status !== 'rejected') err('unretire_not_retired', null, 'the entry is not retired')
      return finish(() => apply(p.retire ?? PRIOR_FALLBACK, cur.linksTo, 'rejected', () => {}))
    }

    // ── upsert (contract § 5.1) ──
    const current = t === 'producer' ? w.producers.get(id) : t === 'wine' ? w.wines.get(id) : w.years.get(id)
    const isUpdate = !create && current !== undefined && existedBefore || (!create && createdEarlier && current !== undefined)
    const field = <T>(f: string, c: Check<T>): T | undefined => {
      if (!c.ok) { err('field_invalid', f, c.message); return undefined }
      return c.value
    }

    if (t === 'producer') {
      const fields: ProducerFields = {}
      if (present('name')) fields.name = field('name', nameRule(state, row.name))
      else if (create) err('field_missing', 'name', 'name is required on a create')
      if (present('country')) fields.country = field('country', countryRule(row.country))
      if (present('region')) fields.region = field('region', textRule(state, row.region, { max: 255, nullable: true, foldedNotBlank: true }, 'region'))
      if (present('website')) fields.website = field('website', websiteRule(row.website))
      return finish(create || isUpdate ? () => {
        const before = w.producers.get(id)
        const next: ProducerState = before
          ? { ...before, ...fields, status: before.status === 'provisional' ? 'confirmed' : before.status }
          : { id, name: fields.name!, country: fields.country ?? null, region: fields.region ?? null, website: fields.website ?? null, status: 'confirmed', linksTo: null }
        w.producers.set(id, next)
        const renamed = create || (fields.name !== undefined && fields.name !== before!.name)
        if (!create && renamed) touched.producers.add(id)
        transitions.push({ kind: 'producer', pos, id, create, fields, confirm: before?.status === 'provisional', renamed })
      } : null)
    }

    if (t === 'wine') {
      const fields: WineFields = {}
      if (present('name')) fields.name = field('name', nameRule(state, row.name))
      else if (create) err('field_missing', 'name', 'name is required on a create')
      if (present('category')) fields.category = field('category', enumRule(row.category, ['wine'], 'category', false)) as string | undefined
      if (present('style')) fields.style = field('style', enumRule(row.style, STYLES, 'style', true))
      if (present('colour')) fields.colour = field('colour', enumRule(row.colour, COLOURS, 'colour', true))
      if (present('sparkling')) fields.sparkling = field('sparkling', boolRule(row.sparkling, 'sparkling'))
      if (present('abv')) fields.abv = field('abv', abvRule(row.abv))
      if (present('grapes')) fields.grapes = field('grapes', grapesRule(row.grapes))
      if (present('region')) fields.region = field('region', textRule(state, row.region, { max: 255, nullable: true, foldedNotBlank: true }, 'region'))
      if (present('country')) fields.country = field('country', countryRule(row.country))
      if (present('description')) fields.description = field('description', textRule(state, row.description, { max: 1000, nullable: true, foldedNotBlank: true }, 'description'))
      if (present('vinification')) fields.vinification = field('vinification', textRule(state, row.vinification, { max: 1000, nullable: true, foldedNotBlank: true }, 'vinification'))
      let links: Link[] | undefined
      if (present('producers')) links = field('producers', linksRule(row.producers))
      else if (create) err('field_missing', 'producers', 'producers is required on a create')
      let eans: string[] | undefined
      if (present('eans')) eans = field('eans', eansRule(row.eans))
      // An owned wine is judged as if absent (the same diagnostics as an unknown id).
      const before = ownedBefore ? undefined : w.wines.get(id)
      if (links) {
        if (links.filter(l => l.role === 'lead').length !== 1) err('lead_count', 'producers', 'producers must have exactly one lead')
        const stored = new Set((before?.producers ?? []).map(l => l.id))
        for (const l of links) {
          // Only a reference the row sets or changes is checked (contract § 5.1).
          if (stored.has(l.id)) continue
          if (tainted(key('producer', l.id))) continue
          const p = w.producers.get(l.id)
          if (!p) err('unknown_ref', 'producers', 'a producer link names an unknown producer', { detail: { ref: l.id } })
          else if (p.status === 'linked') err('ref_merged', 'producers', 'a producer link names a merged-away producer', { detail: { ref: l.id } })
          else if (p.status === 'rejected') err('ref_retired', 'producers', 'a producer link names a retired producer', { detail: { ref: l.id } })
        }
        // The producers this row would UNLINK: a refused such row may be what a later check
        // (retire_has_wines, loser_has_wines) needed, so that check is blocked by it. A link it
        // would only add can't make either pass.
        for (const l of before?.producers ?? []) if (!links.some(m => m.id === l.id)) effects.push(`unlinks:${l.id}`)
      }
      if (eans) for (const e of new Set([...(before?.eans ?? []), ...eans])) { deps.push(`ean:${e}`); effects.push(`ean:${e}`) }
      // A replacement that fails its validation still WOULD have released the wine's codes:
      // a later claim of one of them depends on this row (blocked, not ean_conflict).
      else if (present('eans')) for (const e of before?.eans ?? []) effects.push(`ean:${e}`)
      return finish(create || isUpdate ? () => {
        const base: WineState = before ?? {
          id, scope: 'shared', name: '', category: 'wine', style: null, colour: null, sparkling: false, abv: null, grapes: [],
          region: null, country: null, description: null, vinification: null, status: 'confirmed', linksTo: null, producers: [], eans: [],
        }
        const next: WineState = {
          ...base, ...fields,
          status: base.status === 'provisional' ? 'confirmed' : base.status,
          producers: links ?? base.producers,
          eans: eans ?? base.eans,
        }
        w.wines.set(id, next)
        relink(id, base.producers, next.producers)
        if (eans) {
          finalEans.set(id, { set: eans, pos })
          const l = eanSetters.get(id); if (l) l.push(pos); else eanSetters.set(id, [pos])
        }
        const releaded = links !== undefined && leadOf(links) !== leadOf(base.producers)
        const relinked = links !== undefined && !sameLinks(links, base.producers)
        if (!create && (relinked || Object.entries(fields).some(([f, v]) => v !== undefined && differs(v, base[f as keyof WineState])))) touched.wines.add(id)
        transitions.push({
          kind: 'wine', pos, id, create, fields, confirm: before?.status === 'provisional',
          producers: links && (create || relinked) ? { before: base.producers, after: links } : null,
          reindex: create || releaded || (fields.name !== undefined && fields.name !== base.name)
            || (fields.region !== undefined && fields.region !== base.region),
        })
      } : null)
    }

    // year
    const fields: YearFields = {}
    const before = ownedBefore ? undefined : w.years.get(id)
    if (present('wine')) {
      if (typeof row.wine !== 'string' || !ENTRY_ID.test(row.wine)) err('field_invalid', 'wine', 'wine must be a 21-character entry id')
      else fields.wine = row.wine
    } else if (create) err('field_missing', 'wine', 'wine is required on a create')
    if (present('year')) fields.year = field('year', yearValueRule(row.year))
    else if (create) err('field_missing', 'year', 'year is required on a create (null for non-vintage)')
    if (present('abv')) fields.abv = field('abv', abvRule(row.abv))
    if (present('grapes')) fields.grapes = field('grapes', grapesRule(row.grapes))
    if (present('grapesOverride')) fields.grapesOverride = field('grapesOverride', boolRule(row.grapesOverride, 'grapesOverride'))
    if (row.grapesOverride === true && !present('grapes')) err('field_missing', 'grapes', 'setting grapesOverride to true needs grapes in the same row')
    const finalOverride = fields.grapesOverride ?? before?.grapesOverride ?? false
    const finalGrapes = fields.grapes ?? before?.grapes ?? []
    if ((present('grapes') || present('grapesOverride')) && !finalOverride && finalGrapes.length > 0) {
      err('field_invalid', 'grapes', 'grapes must be [] while grapesOverride is false')
    }
    const targetWine = fields.wine ?? before?.wine
    const moving = fields.wine !== undefined && (create || fields.wine !== before?.wine)
    if (moving && fields.wine) {
      const target = w.wines.get(fields.wine)
      // The moves a refused row would have made, for the batch-end checks: an existing year moved
      // to a known shared wine leaves its old wine (`moves:`, a loser's live years), and to one that
      // is not merged it is no longer under a merged-away wine (`movesto:`, amendment A2).
      if (before && target && target.scope === 'shared') {
        effects.push(`moves:${k}`)
        if (target.status !== 'linked') effects.push(`movesto:${k}`)
      }
      if (tainted(key('wine', fields.wine))) { /* blocked */ }
      else if (!target || target.scope !== 'shared') err('unknown_ref', 'wine', 'wine names an unknown wine', { detail: { ref: fields.wine } })
      else if (target.status === 'linked') err('ref_merged', 'wine', 'wine names a merged-away wine', { detail: { ref: fields.wine } })
      else if (target.status === 'rejected') err('ref_retired', 'wine', 'wine names a retired wine', { detail: { ref: fields.wine } })
    }
    const finalYear = fields.year !== undefined ? fields.year : before?.year
    // Only on a SHARED target: an owned wine is `unknown_ref` above, and its years must never be
    // named in a diagnostic (contract § 7.3).
    if (targetWine && sharedWine(targetWine) && finalYear !== undefined && (moving || (fields.year !== undefined && fields.year !== before?.year))) {
      const holder = slotsOf(targetWine).get(yearSlot(finalYear))
      if (tainted(`slot:${targetWine}:${yearSlot(finalYear)}`)) { /* blocked */ }
      else if (holder !== undefined && holder !== id) err('duplicate_year', 'year', 'the wine already has this year (merge instead)', { detail: { holder } })
    }
    // The slots a refused year row would have taken or freed (only a row that changes its slot).
    if (create || present('wine') || present('year')) {
      if (targetWine && finalYear !== undefined) effects.push(`slot:${targetWine}:${yearSlot(finalYear)}`)
      if (before) effects.push(`slot:${before.wine}:${yearSlot(before.year)}`)
    }
    // A year's alcohol changed to a DIFFERENT value settles its open report, NULL to a value
    // included (the database's trigger, 20261202090000: AFTER UPDATE, so a created year never
    // settles); the same value again or a clear to NULL does not. Both sides are `abvText`'s form
    // (state.ts reads `trim_scale`), so 12.5 and a stored 12.50 are the same. A refused row that
    // would have settled it blocks a later close of the report.
    const settles = before !== undefined && fields.abv !== undefined && fields.abv !== null && fields.abv !== before.abv
      ? (reportsOfYear.get(id) ?? []).filter(r => reports.get(r)!.open) : []
    for (const r of settles) effects.push(key('report', String(r)))
    return finish(create || isUpdate ? () => {
      const base: YearState = before ?? { id, wine: fields.wine!, year: null, abv: null, grapes: [], grapesOverride: false, status: 'confirmed', linksTo: null }
      const next: YearState = { ...base, ...fields, status: base.status === 'provisional' ? 'confirmed' : base.status }
      const slotChange = create || moving || (fields.year !== undefined && fields.year !== before?.year)
      if (slotChange) {
        if (before) slotsOf(before.wine).delete(yearSlot(before.year))
        slotsOf(next.wine).set(yearSlot(next.year), id)
      }
      w.years.set(id, next)
      for (const r of settles) reports.get(r)!.open = false
      if (before && moving) changed(k, pos)
      if (!create && Object.entries(fields).some(([f, v]) => v !== undefined && differs(v, base[f as keyof YearState]))) touched.years.add(id)
      transitions.push({ kind: 'year', pos, id, create, fields, confirm: before?.status === 'provisional', moveFrom: before && moving ? before.wine : null,
        slots: slotChange ? { from: before ? `${before.wine}|${yearSlot(before.year)}` : null, to: `${next.wine}|${yearSlot(next.year)}` } : null })
    } : null)
  })

  // ── At batch end: no cascading, and year merges stay within one wine (contract § 5.2) ──
  const late = new Map<number, RowError[]>()
  let lateCount = 0
  const addLate = (pos: number, e: RowError) => {
    const list = late.get(pos)
    if (!list) late.set(pos, [e])
    else list.push(e)
    if (++lateCount > LATE_KEEP) { lateCount = pruneLate(late); overflow = true }
  }
  const lateErr = (cause: number, code: RowCode, message: string, detail: Record<string, unknown>, blocker?: number) => {
    const r = rows[cause]
    addLate(cause, blocker !== undefined
      ? { pos: cause, op: r.op as string, type: r.type as string, id: r.id as string, class: null, code: 'blocked', field: null, message: `depends on the refused row at position ${blocker}`, blockedBy: blocker }
      : { pos: cause, op: r.op as string, type: r.type as string, id: r.id as string, class: ROW_CODES[code], code, field: null, message, detail })
  }
  const firstTaint = (keys: string[]) => {
    let first: number | undefined
    for (const x of keys) { const p = taint.get(x); if (p !== undefined && (first === undefined || p < first)) first = p }
    return first
  }
  for (const [k, pos] of [...mergedAt].sort((a, b) => a[1] - b[1])) {
    const [t, id] = k.split(':') as [CatType, string]
    if (t === 'producer') {
      const linked = [...(linkedWines.get(id) ?? [])].sort()
      if (!linked.length) continue
      const b = firstTaint([`unlinks:${id}`])
      lateErr(pos, 'loser_has_wines', 'the merged-away producer still has wine links at the end of the batch', { wines: linked.filter(sharedWine).slice(0, 20) }, b)
    } else if (t === 'wine') {
      const years = [...slotsOf(id).values()].filter(y => w.years.get(y)?.status !== 'linked').sort()
      if (years.length) {
        // Only a refused row that would have moved or merged one of these years could change it
        // (a retired year is still not merged).
        const b = firstTaint(years.flatMap(y => [`merges:year:${y}`, `moves:year:${y}`]))
        lateErr(pos, 'loser_has_years', 'the merged-away wine still has live years at the end of the batch', { years: years.slice(0, 20) }, b)
      }
      const eans = w.wines.get(id)?.eans ?? []
      if (eans.length) {
        // Only a refused row that would have emptied this wine's own set could satisfy it.
        lateErr(pos, 'loser_has_eans', 'the merged-away wine still has EANs at the end of the batch', { eans: eans.slice(0, 20) }, firstTaint([`eanclear:wine:${id}`]))
      }
    }
  }
  // The same two rules for a wine merged away BEFORE this batch (the data side's review,
  // 2026-12-02): a row that leaves such a wine with a live year (a year's unmerge) or with EANs
  // (an upsert sending a non-empty set) is refused, judged at batch end like the merge's own
  // checks (a later row may unmerge the wine). A wine this batch merged is the merge row's (above).
  const stillMerged = (wine: string) => w.wines.get(wine)?.status === 'linked' && !mergedAt.has(key('wine', wine))
  for (const [yid, pos] of [...unmergedAt].sort((a, b) => a[1] - b[1])) {
    const y = w.years.get(yid)
    if (!y || y.status === 'linked' || !stillMerged(y.wine)) continue
    const b = firstTaint([`unmerges:wine:${y.wine}`, `merges:year:${yid}`, `movesto:year:${yid}`])
    lateErr(pos, 'loser_has_years', 'the year\'s wine is still merged away at the end of the batch (unmerge the wine first)', { years: [yid] }, b)
  }
  for (const [wine, f] of [...finalEans].sort((a, b) => a[1].pos - b[1].pos)) {
    if (!f.set.length || !stillMerged(wine)) continue
    lateErr(f.pos, 'loser_has_eans', 'the wine is merged away at the end of the batch: it can hold no EANs', { eans: f.set.slice(0, 20) },
      firstTaint([`unmerges:wine:${wine}`, `eanclear:wine:${wine}`]))
  }
  // Year redirects (contract § 5.2): every merged year a row of this batch could have moved
  // off its wine's family points at a year of the same (resolved) wine. Affected: the years a
  // row merged, unmerged or moved; the years under a wine whose resolution a row changed
  // (that wine and its aliases, before and after); and the years pointing at any of those.
  {
    const winesChanged = [...changedAt.keys()].filter(x => x.startsWith('wine:')).map(x => x.slice(5))
    const incomingBefore = new Map<string, string[]>()
    for (const s of state.wines.values()) if (s.linksTo) { const l = incomingBefore.get(s.linksTo); if (l) l.push(s.id); else incomingBefore.set(s.linksTo, [s.id]) }
    const family = new Set<string>()
    for (const x of winesChanged) {
      const walk = [x]
      while (walk.length) {
        const y = walk.pop()!
        if (family.has(y)) continue
        family.add(y)
        // Appended one by one: a wide merge family must not hit the engine's argument limit.
        for (const x of incoming.wine.get(y) ?? []) walk.push(x)
        for (const x of incomingBefore.get(y) ?? []) walk.push(x)
      }
    }
    const affected = new Set<string>([...changedAt.keys()].filter(x => x.startsWith('year:')).map(x => x.slice(5)))
    for (const y of w.years.values()) if (family.has(y.wine) || family.has(state.years.get(y.id)?.wine ?? '')) affected.add(y.id)
    for (const y of [...affected]) for (const src of incoming.year.get(y) ?? []) affected.add(src)
    const before = state.wines as Map<string, { linksTo: string | null }>
    for (const yid of [...affected].sort()) {
      const y = w.years.get(yid)
      if (!y || y.status !== 'linked' || !y.linksTo) continue
      const target = w.years.get(y.linksTo)
      if (!target) continue
      const wineChains = [...new Set([y.wine, target.wine, state.years.get(yid)?.wine, state.years.get(y.linksTo)?.wine]
        .filter((x): x is string => !!x).flatMap(x => [...chainOf('wine', x), ...chainIn(before, x)]))]
      const keys = [key('year', yid), key('year', y.linksTo), ...wineChains.map(x => key('wine', x))]
      const causes = [...new Set(keys.flatMap(x => changedAt.get(x) ?? []))].sort((a, b) => a - b)
      if (!causes.length || resolveWine(y.wine) === resolveWine(target.wine)) continue
      const b = firstTaint(keys)
      for (const c of causes) lateErr(c, 'merge_cross_wine', 'a merged year would point at a year of another wine (unmerge or re-point the years too)', { year: yid, into: y.linksTo }, b)
    }
  }
  if (late.size) {
    for (const list of late.values()) for (const e of list) errors.push(e)
    return { result: refusedResult(errors, overflow), late, all: errors }
  }

  // ── At batch end: the final EAN map (contract § 5.1) ──
  // A conflict is a late refusal like the ones above: the batch is planned again with that row
  // refused, so a row that relied on it (a year under a refused create) comes back `blocked`.
  const claims = new Map<string, string[]>()
  for (const [wine, f] of finalEans) for (const e of f.set) { const owners = claims.get(e); if (owners) owners.push(wine); else claims.set(e, [wine]) }
  const conflictErr = (wine: string, ean: string, wines: string[], message: string) => {
    const f = finalEans.get(wine)!
    // Every row of the batch whose subject is a named wine (an incumbent edited elsewhere in
    // the batch keeps its code by omission: its rows are named too).
    const positions = mergeSorted(rowsNaming.get(key('wine', wines[0])) ?? [], wines[1] ? rowsNaming.get(key('wine', wines[1])) ?? [] : [])
    const blocker = taint.get(`ean:${ean}`)
    const e: RowError = blocker !== undefined
      ? { pos: f.pos, op: 'upsert', type: 'wine', id: wine, class: null, code: 'blocked', field: 'eans', message: `depends on the refused row at position ${blocker}`, blockedBy: blocker }
      : { pos: f.pos, op: 'upsert', type: 'wine', id: wine, class: 'stale', code: 'ean_conflict', field: 'eans', message, detail: { ean, wines, positions } }
    addLate(f.pos, e)
  }
  // Each conflict names its claimant and ONE other wine (never the whole list: 1,000 wines
  // sharing 100 codes must not build 10^8 position slots before the 1,000-error cap).
  for (const [ean, wines] of [...claims].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (wines.length > 1) {
      for (const wine of wines) conflictErr(wine, ean, [wine, wines[0] === wine ? wines[1] : wines[0]], 'two wines claim the same EAN')
      continue
    }
    const owner = state.eanOwner.get(ean)
    if (owner !== undefined && owner !== wines[0] && !finalEans.has(owner)) {
      const named = state.privateEanOwners?.has(owner) ? [wines[0]] : [wines[0], owner]
      conflictErr(wines[0], ean, named, 'the EAN is still held by a wine whose set is not in this batch')
    }
  }
  if (late.size) {
    for (const list of late.values()) for (const e of list) errors.push(e)
    return { result: refusedResult(errors, overflow), late, all: errors }
  }

  if (errors.length) return { result: refusedResult(errors, overflow), late, all: errors }
  const eanPositions = new Map<string, number[]>()
  for (const [wine, setters] of eanSetters) eanPositions.set(wine, setters)
  const sorted = (s: Set<string>) => [...s].sort()
  return {
    result: {
      ok: true, transitions, eans: new Map([...finalEans].map(([wine, f]) => [wine, f.set])), eanPositions,
      touched: { producers: sorted(touched.producers), wines: sorted(touched.wines), years: sorted(touched.years) },
    },
    late,
    all: [],
  }
}

// Two increasing position lists as one, without repeats.
function mergeSorted(a: number[], b: number[]): number[] {
  const out: number[] = []
  let i = 0, j = 0
  while (i < a.length || j < b.length) {
    const x = j >= b.length || (i < a.length && a[i] <= b[j]) ? a[i++] : b[j++]
    if (out[out.length - 1] !== x) out.push(x)
  }
  return out
}

function refusedResult(errors: RowError[], overflow = false): PlanRefused {
  const sorted = untangle(dedupe(errors)).sort((a, b) => a.pos - b.pos)
  return { ok: false, errors: sorted.slice(0, MAX_ERRORS), truncated: overflow || sorted.length > MAX_ERRORS }
}

// `blocked` never forms a cycle (contract § 4.3: a row names the bad row it depends on, and a
// sender follows it to the row to fix). Across planning rounds one can still close: a row refused
// for its own reason is blocked by an earlier row whose batch-end check waited on a row that
// depended on it (unmerge Y, a bad edit of Y, merge Y back: 0 → 2 → 1 → 0). Each cycle is broken,
// before the ACK's cap, at a row with a reason of its own (or another `blocked`): its entry in the
// cycle is dropped. A cycle of rows refused only by each other is left as found (none is known: the
// freeze in round() keeps the reason at the end of a chain) and the search goes on past it.
export function untangle(errors: RowError[]): RowError[] {
  const blocked = new Map<number, RowError[]>()
  const own = new Set<number>()
  for (const e of errors) {
    if (e.code !== 'blocked' || e.blockedBy === undefined) { own.add(e.pos); continue }
    const l = blocked.get(e.pos)
    if (l) l.push(e); else blocked.set(e.pos, [e])
  }
  const drop = new Set<RowError>(), kept = new Set<RowError>()
  const live = (pos: number) => (blocked.get(pos) ?? []).filter(e => !drop.has(e))
  for (let cycle = findCycle(blocked, drop, kept); cycle; cycle = findCycle(blocked, drop, kept)) {
    const cut = cycle.find(e => own.has(e.pos)) ?? cycle.find(e => live(e.pos).length > 1)
    if (cut) drop.add(cut)
    else for (const e of cycle) kept.add(e)
  }
  return drop.size ? errors.filter(e => !drop.has(e)) : errors
}

// One cycle of `blocked` entries (each entry an edge pos → blockedBy), or null; dropped and kept
// entries are not followed. Iterative DFS.
function findCycle(blocked: Map<number, RowError[]>, drop: Set<RowError>, kept: Set<RowError>): RowError[] | null {
  const seen = new Map<number, 'open' | 'done'>()
  for (const start of blocked.keys()) {
    if (seen.has(start)) continue
    const stack: { pos: number; i: number }[] = [{ pos: start, i: 0 }]
    const path: RowError[] = []
    seen.set(start, 'open')
    while (stack.length) {
      const top = stack[stack.length - 1]
      const edges = blocked.get(top.pos) ?? []
      if (top.i >= edges.length) { seen.set(top.pos, 'done'); stack.pop(); path.pop(); continue }
      const e = edges[top.i++]
      if (drop.has(e) || kept.has(e)) continue
      const next = e.blockedBy!
      const at = seen.get(next)
      if (at === 'open') return [...path.slice(stack.findIndex(f => f.pos === next)), e]
      if (at === 'done') continue
      seen.set(next, 'open')
      stack.push({ pos: next, i: 0 })
      path.push(e)
    }
  }
  return null
}

// One entry per (position, code, field, message): a row with two causes of one code keeps both
// only when they differ.
function dedupe(errors: RowError[]): RowError[] {
  const seen = new Set<string>()
  return errors.filter(e => {
    const k = `${e.pos}|${e.code}|${e.field}|${e.message}|${e.blockedBy ?? ''}|${JSON.stringify(e.detail ?? null)}`
    if (seen.has(k)) return false
    seen.add(k)
    return true
  })
}
