import type { Prisma } from '@prisma/client'
import {
  importApplyEans, importCloseReport, importLifecycle, importLifecycles, importWriteProducer, importWriteProducers, importWriteWine,
  importWriteWines, importWriteYear, importWriteYears, indexProducers, indexProducts, productsLedBy,
} from '@/lib/catalogWrite'
import type { PlanOk, Transition } from '@/lib/catalogImport/plan'
import { applyFollow, prepareFollow } from '@/lib/catalogImport/follow'

// The ordered executor (build plan § 6.4 steps 5–8): the bottles and moments the batch affects
// read and locked (lib/catalogImport/follow.ts), then the planner's accepted transitions in
// delivery order, one to three statements each, every row's statements under ITS origin (the
// journal's positions), then the final EAN map, then the lead checks made immediate, then the
// search docs, then bottles and saves follow. Runs inside `SAVEPOINT apply` of the batch's
// transaction. Returns the codes of the moments whose line-up changed (projected after COMMIT).

type Tx = Prisma.TransactionClient
export type ImportOrigin = { session: string; batch: number }

export async function setImportOrigin(tx: Tx, o: ImportOrigin, pos: number[], posBy?: Record<string, number[]>): Promise<void> {
  const json = JSON.stringify({ kind: 'import', session: o.session, batch: o.batch, pos, ...(posBy ? { posBy } : {}) })
  await tx.$executeRaw`SELECT set_config('verre.catalog_origin', ${json}, true)`
}

// A test seam for `check_failed` (build plan § 10): never consulted in production.
export type HookStage = 'apply' | 'search' | 'follow'
export type ImportTestHook = (stage: HookStage, tx: Tx) => Promise<void>
const HOOK = Symbol.for('verre.catalogImport.testHook')
async function hook(stage: HookStage, tx: Tx): Promise<void> {
  if (process.env.NODE_ENV === 'production') return
  const h = (globalThis as unknown as Record<symbol, ImportTestHook | undefined>)[HOOK]
  if (h) await h(stage, tx)
}

// Runs that one statement can write (build plan § 6.4, the measured optimisation: per-row
// statements were most of a batch's app CPU on a 1/8-core instance, perf gate 2026-12-01).
// Consecutive transitions with the same key form a run while their entities are distinct; a
// row that sets a wine's producers on an update, moves a year or changes its `year`, or closes
// a report is written alone, as before. A lifecycle run also keeps every id and survivor
// distinct (a row never points at another row of its run).
function groupKey(t: Transition): string | null {
  const keys = (f: Record<string, unknown>) => Object.keys(f).filter(k => f[k] !== undefined).sort().join(',')
  // A create writes every column (defaults for what was left out), so creates share a run
  // whatever they sent; an update writes only the fields sent, so its run shares them.
  if ((t.kind === 'producer' || t.kind === 'wine' || t.kind === 'year') && t.create) return `${t.kind}:create`
  if (t.kind === 'producer') return `producer:update:${keys(t.fields)}`
  if (t.kind === 'wine') return t.producers ? null : `wine:update:${keys(t.fields)}`
  // A year that moves or changes its year joins only rows that do the same (the slot rule in
  // runsOf keeps them apart); one that sends `wine` or `year` unchanged stands alone.
  if (t.kind === 'year') return t.slots ? `year:slot:${keys(t.fields)}` : t.fields.wine === undefined && t.fields.year === undefined ? `year:update:${keys(t.fields)}` : null
  if (t.kind === 'lifecycle') return `lifecycle:${t.type}`
  return null
}
// A row's own entity, and (a lifecycle row) the survivor it points at or leaves. Several merges
// into ONE survivor are independent; a row whose entity another row of the run points at, or
// that points at another row's entity, is not.
const ownOf = (t: Transition): string => (t.kind === 'close' ? `report:${t.id}` : t.id)
const refsOf = (t: Transition): string[] => (t.kind === 'lifecycle' ? [t.linksTo, t.target].filter((x): x is string => !!x) : [])
const UNGROUPED = Symbol.for('verre.catalogImport.ungrouped')
function grouping(): boolean {
  return process.env.NODE_ENV === 'production' || (globalThis as unknown as Record<symbol, boolean | undefined>)[UNGROUPED] !== true
}
export function runsOf(ts: Transition[], group = grouping()): Transition[][] {
  const runs: Transition[][] = []
  for (let i = 0; i < ts.length;) {
    const k = group ? groupKey(ts[i]) : null
    const own = new Set([ownOf(ts[i])]), refs = new Set(refsOf(ts[i]))
    // Year slots: Postgres checks the (wine, year) key ROW BY ROW inside one statement, so a
    // run never holds a row that takes a slot another row of the run frees or takes.
    const freed = new Set<string>(), taken = new Set<string>()
    const slotsOk = (t: Transition) => t.kind !== 'year' || !t.slots || (!freed.has(t.slots.to) && !taken.has(t.slots.to) && !(t.slots.from && taken.has(t.slots.from)))
    const holdSlots = (t: Transition) => { if (t.kind === 'year' && t.slots) { if (t.slots.from) freed.add(t.slots.from); taken.add(t.slots.to) } }
    holdSlots(ts[i])
    let j = i + 1
    for (; k && j < ts.length && groupKey(ts[j]) === k; j++) {
      const o = ownOf(ts[j]), r = refsOf(ts[j])
      if (own.has(o) || refs.has(o) || r.some(x => own.has(x)) || !slotsOk(ts[j])) break
      own.add(o); for (const x of r) refs.add(x)
      holdSlots(ts[j])
    }
    runs.push(ts.slice(i, j))
    i = j
  }
  return runs
}

export async function executePlan(tx: Tx, plan: PlanOk, origin: ImportOrigin): Promise<{ moments: string[] }> {
  const follow = await prepareFollow(tx, plan.touched)
  const renamedProducers: string[] = []
  const reindexWines = new Set<string>()
  const runs = runsOf(plan.transitions)
  if (process.env.NODE_ENV !== 'production') (globalThis as unknown as Record<symbol, number[][]>)[Symbol.for('verre.catalogImport.lastRuns')] = runs.map(r => r.map(t => t.pos))
  for (const run of runs) {
    if (run.length > 1) {
      const t0 = run[0]
      const type = t0.kind === 'lifecycle' ? t0.type : t0.kind
      await setImportOrigin(tx, origin, [], Object.fromEntries(run.map(t => [`${type}:${(t as { id: string }).id}`, [t.pos]])))
      if (t0.kind === 'producer') {
        const ts = run as Extract<Transition, { kind: 'producer' }>[]
        await importWriteProducers(tx, ts)
        for (const t of ts) if (t.renamed) renamedProducers.push(t.id)
      } else if (t0.kind === 'wine') {
        const ts = run as Extract<Transition, { kind: 'wine' }>[]
        await importWriteWines(tx, ts)
        for (const t of ts) if (t.reindex) reindexWines.add(t.id)
      } else if (t0.kind === 'year') {
        await importWriteYears(tx, run as Extract<Transition, { kind: 'year' }>[])
      } else if (t0.kind === 'lifecycle') {
        const ts = run as Extract<Transition, { kind: 'lifecycle' }>[]
        await importLifecycles(tx, ts, origin)
        for (const t of ts) {
          if (t.type === 'producer' && (t.op === 'merge' || t.op === 'unmerge')) renamedProducers.push(t.id)
          if (t.type === 'wine' && (t.op === 'merge' || t.op === 'unmerge')) reindexWines.add(t.id)
        }
      } else throw new Error('catalogue import: a run of an ungroupable kind')
      continue
    }
    const t = run[0]
    await setImportOrigin(tx, origin, [t.pos])
    if (t.kind === 'producer') {
      await importWriteProducer(tx, t)
      if (t.renamed) renamedProducers.push(t.id)
    } else if (t.kind === 'wine') {
      await importWriteWine(tx, t)
      if (t.reindex) reindexWines.add(t.id)
    } else if (t.kind === 'year') {
      await importWriteYear(tx, t)
    } else if (t.kind === 'lifecycle') {
      await importLifecycle(tx, t, origin)
      // A producer merge or unmerge changes the effective producer of the wines its group leads
      // (their docs carry the survivor's words); a wine's own merge or unmerge re-indexes it.
      if (t.type === 'producer' && (t.op === 'merge' || t.op === 'unmerge')) renamedProducers.push(t.id)
      if (t.type === 'wine' && (t.op === 'merge' || t.op === 'unmerge')) reindexWines.add(t.id)
    } else {
      await importCloseReport(tx, t.id, t.reason)
    }
  }
  if (plan.eans.size) {
    await setImportOrigin(tx, origin, [], Object.fromEntries([...plan.eanPositions].map(([w, p]) => [`wine:${w}`, p])))
    await importApplyEans(tx, plan.eans)
  }
  await tx.$executeRawUnsafe('SET CONSTRAINTS public.product_producers_lead_required, public.wine_products_lead_required IMMEDIATE')
  await hook('apply', tx)
  // Search docs (build plan § 6.7): created or renamed producers; wines created, renamed,
  // re-regioned, re-led, merged or unmerged; wines whose lead (or an alias of it) was renamed,
  // merged or unmerged.
  await indexProducers(tx, renamedProducers)
  for (const p of await productsLedBy(tx, renamedProducers)) reindexWines.add(p)
  await indexProducts(tx, [...reindexWines])
  await hook('search', tx)
  await applyFollow(tx, follow)
  await hook('follow', tx)
  return { moments: follow.codes }
}
