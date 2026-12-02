import type { Prisma } from '@prisma/client'
import { closureSeeds, ENTRY_ID, foldCandidates, type Link, type ProducerState, type ReportState, type State, type WineState, type YearState } from '@/lib/catalogImport/plan'

// The input closure of one batch (build plan § 6.1, § 6.4 step 4–5), read inside the batch's
// transaction AFTER the exclusive gate: under it no app writer can change these rows, and every
// row is also locked here as it is read (FOR UPDATE, each statement in id order), the belt
// against a hand fix that skipped the gate. Stored values as they are (merge pointers
// included): the import works on stored entries, never on resolved ones.
//
// Loaded in rounds until nothing new turns up (a merge family is small; a round is a handful of
// statements):
//   producers  every one a row names or links, and their merge chains (forward); for a
//              lifecycle row's producers also the aliases pointing at them (backward)
//   wines      FULL (years, EANs): every one a row names, a year row targets, a named year sits
//              under, and the aliases pointing at a lifecycle row's wines; CHAIN only (status,
//              pointer, links): the merge chains of every loaded wine and year's wine, and the
//              wines linked to a lifecycle row's producer
//   years      every one a row names, every year of a full wine, the merge chains (forward) of
//              loaded years and the years pointing at them (the redirects the batch-end check
//              reads)
// then the producer links of every loaded wine, the EANs of the full wines and of every EAN a row
// names, the reports a close names and the open alcohol reports of the loaded years, the
// latest merge / retire audit rows of the lifecycle entities, `lastChange`, purge records,
// folds.

type Tx = Prisma.TransactionClient

// A dependency read again after locking differs (a hand fix that skipped the gate): busy.
export class ClosureMoved extends Error {}

const MAX_ROUNDS = 64
const AUDIT_TYPE = { producer: 'producer', wine: 'product', year: 'vintage' } as const

type ProducerRow = { id: string; name: string; country: string | null; region: string | null; website: string | null; status: string; links_to: string | null }
// abv is read as `trim_scale(abv)::text`, the form `abvText` gives a sent value (stored 12.50 →
// "12.5", 14.00 → "14"), so the planner compares alcohol by VALUE: the settle mirror, `touched`.
type WineRow = {
  id: string; scope: string; name: string; category: string; style: string | null; colour: string | null; sparkling: boolean
  abv: string | null; grapes: string[]; region: string | null; country: string | null; description: string | null
  vinification: string | null; status: string; links_to: string | null
}
type YearRow = { id: string; product_id: string; year: number | null; abv: string | null; grapes: string[]; grapes_override: boolean; status: string; links_to: string | null }

export async function loadState(tx: Tx, rows: Record<string, unknown>[]): Promise<State> {
  const seeds = closureSeeds(rows)
  const producers = new Map<string, ProducerRow>(), wines = new Map<string, WineRow>(), years = new Map<string, YearRow>()
  const fullWines = new Set<string>()
  const want = { producers: new Set(seeds.producers), wines: new Set(seeds.wines), full: new Set(seeds.full), years: new Set(seeds.years) }
  const back = { producers: new Set(seeds.lifecycle.producers), wines: new Set(seeds.lifecycle.wines), years: new Set(seeds.lifecycle.years) }
  const backDone = { producers: new Set<string>(), wines: new Set<string>() }
  const linkedOf = new Set<string>()
  const incomingDone = new Set<string>()
  // Ids already asked for (a create's id is asked for once and never found).
  const asked = { producers: new Set<string>(), wines: new Set<string>(), years: new Set<string>() }
  const fresh = (s: Set<string>, have: { has(k: string): boolean }) => [...s].filter(x => !have.has(x)).sort()

  for (let round = 0; ; round++) {
    if (round === MAX_ROUNDS) throw new Error('catalogue import: the input closure did not settle')
    let grew = false
    // Producers, then their chains.
    const p = fresh(want.producers, asked.producers)
    if (p.length) {
      grew = true
      for (const x of p) asked.producers.add(x)
      for (const r of await tx.$queryRaw<ProducerRow[]>`SELECT id, name, country, region, website, status, links_to FROM producers
          WHERE id = ANY(${p}::text[]) ORDER BY id FOR UPDATE`) producers.set(r.id, r)
    }
    for (const r of producers.values()) if (r.links_to) want.producers.add(r.links_to)
    // Aliases pointing at a lifecycle producer (merge_chain, loser_has_wines through aliases).
    const pb = fresh(back.producers, backDone.producers)
    if (pb.length) {
      grew = true
      for (const x of pb) backDone.producers.add(x)
      for (const r of await tx.$queryRaw<{ id: string }[]>`SELECT id FROM producers WHERE links_to = ANY(${pb}::text[]) ORDER BY id`) {
        want.producers.add(r.id); back.producers.add(r.id)
      }
    }
    // The wines linked to a lifecycle producer (retire_has_wines, loser_has_wines).
    const pl = fresh(new Set(seeds.lifecycle.producers), linkedOf)
    if (pl.length) {
      grew = true
      for (const x of pl) linkedOf.add(x)
      for (const r of await tx.$queryRaw<{ product_id: string }[]>`SELECT DISTINCT product_id FROM product_producers
          WHERE producer_id = ANY(${pl}::text[]) ORDER BY product_id`) want.wines.add(r.product_id)
    }
    // Years: named ones (their homes become full wines), those of full wines, chains, redirects.
    const y = fresh(want.years, asked.years)
    if (y.length) {
      grew = true
      for (const x of y) asked.years.add(x)
      for (const r of await tx.$queryRaw<YearRow[]>`SELECT id, product_id, year, trim_scale(abv)::text AS abv, grapes, grapes_override, status, links_to
          FROM wine_vintages WHERE id = ANY(${y}::text[]) ORDER BY id FOR UPDATE`) years.set(r.id, r)
    }
    for (const id of seeds.slotYears) { const r = years.get(id); if (r) want.full.add(r.product_id) }
    // Aliases pointing at a lifecycle wine: their years are affected by its merge or unmerge.
    const wb = fresh(back.wines, backDone.wines)
    if (wb.length) {
      grew = true
      for (const x of wb) backDone.wines.add(x)
      for (const r of await tx.$queryRaw<{ id: string }[]>`SELECT id FROM wine_products WHERE links_to = ANY(${wb}::text[]) ORDER BY id`) {
        want.wines.add(r.id); want.full.add(r.id); back.wines.add(r.id)
      }
    }
    const wv = fresh(want.wines, asked.wines)
    if (wv.length) {
      grew = true
      for (const x of wv) asked.wines.add(x)
      for (const r of await tx.$queryRaw<WineRow[]>`SELECT id, scope, name, category, style, colour, sparkling, trim_scale(abv)::text AS abv, grapes, region,
            country, description, vinification, status, links_to
          FROM wine_products WHERE id = ANY(${wv}::text[]) ORDER BY id FOR UPDATE`) wines.set(r.id, r)
    }
    for (const r of wines.values()) if (r.links_to) want.wines.add(r.links_to)
    for (const r of years.values()) { want.wines.add(r.product_id); if (r.links_to) want.years.add(r.links_to) }
    const wf = fresh(want.full, fullWines).filter(x => wines.has(x))
    if (wf.length) {
      grew = true
      for (const x of wf) fullWines.add(x)
      for (const r of await tx.$queryRaw<YearRow[]>`SELECT id, product_id, year, trim_scale(abv)::text AS abv, grapes, grapes_override, status, links_to
          FROM wine_vintages WHERE product_id = ANY(${wf}::text[]) ORDER BY id FOR UPDATE`) { years.set(r.id, r); want.years.add(r.id); asked.years.add(r.id) }
    }
    const yi = fresh(new Set(years.keys()), incomingDone)
    if (yi.length) {
      grew = true
      for (const x of yi) incomingDone.add(x)
      for (const r of await tx.$queryRaw<{ id: string }[]>`SELECT id FROM wine_vintages WHERE links_to = ANY(${yi}::text[]) ORDER BY id`) want.years.add(r.id)
    }
    if (!grew) break
  }

  const wineIds = [...wines.keys()].sort()
  const full = [...fullWines].sort()
  const yearIds = [...years.keys()].sort()
  const links = wineIds.length ? await tx.$queryRaw<{ product_id: string; producer_id: string; role: 'lead' | 'collaborator' }[]>`
    SELECT product_id, producer_id, role FROM product_producers WHERE product_id = ANY(${wineIds}::text[])
     ORDER BY product_id, producer_id FOR UPDATE` : []
  // A wine's own codes: for every wine a row names (its set is replaced or it is merged) and
  // every fully loaded one.
  const eanWines = [...new Set([...full, ...seeds.wines])].sort()
  const eans = eanWines.length || seeds.eans.length ? await tx.$queryRaw<{ ean: string; product_id: string; shared: boolean }[]>`
    SELECT e.ean, e.product_id, p.scope = 'shared' AS shared
      FROM product_eans e JOIN wine_products p ON p.id = e.product_id
     WHERE e.product_id = ANY(${eanWines}::text[]) OR e.ean = ANY(${seeds.eans}::text[])
     ORDER BY e.ean FOR UPDATE OF e` : []
  const reports = seeds.reports.length || yearIds.length ? await tx.$queryRaw<{ id: number; entity_id: string; user_abv: boolean; open: boolean }[]>`
    SELECT id, entity_id, reason = 'user-abv' AS user_abv, resolved_at IS NULL AS open FROM catalog_review_items
     WHERE id = ANY(${seeds.reports}::int[])
        OR (reason = 'user-abv' AND resolved_at IS NULL AND entity_id = ANY(${yearIds}::text[]))
     ORDER BY id FOR UPDATE` : []
  const lc = [
    ...seeds.lifecycle.producers.map(id => ['producer', id] as const), ...seeds.lifecycle.wines.map(id => ['wine', id] as const),
    ...seeds.lifecycle.years.map(id => ['year', id] as const),
  ]
  const priors = lc.length ? await tx.$queryRaw<{ entity_type: string; entity_id: string; action: 'merge' | 'retire'; prior_status: string | null }[]>`
    SELECT DISTINCT ON (a.entity_type, a.entity_id, a.action) a.entity_type, a.entity_id, a.action, a.prior_status
      FROM catalog_audit a JOIN unnest(${lc.map(x => AUDIT_TYPE[x[0]])}::text[], ${lc.map(x => x[1])}::text[]) AS k(t, i)
        ON a.entity_type = k.t AND a.entity_id = k.i
     WHERE a.action IN ('merge', 'retire')
     ORDER BY a.entity_type, a.entity_id, a.action, a.id DESC` : []

  // `lastChange` and purge records of the ids the rows name (a report by its number).
  const named: [string, string][] = []
  for (const r of rows) {
    // Only ids of the entry shape reach SQL: anything else is a field error the planner reports
    // (a NUL in a text[] parameter would fail the statement: a 500 with no receipt).
    if ((r.type === 'producer' || r.type === 'wine' || r.type === 'year') && typeof r.id === 'string' && ENTRY_ID.test(r.id)) named.push([r.type, r.id])
  }
  for (const n of seeds.reports) named.push(['report', String(n)])
  const types = named.map(n => n[0]), ids = named.map(n => n[1])
  const last = named.length ? await tx.$queryRaw<{ entity_type: string; entity_id: string; n: bigint }[]>`
    SELECT l.entity_type, l.entity_id, l.n FROM catalog_entity_last l
      JOIN unnest(${types}::text[], ${ids}::text[]) AS k(t, i) ON l.entity_type = k.t AND l.entity_id = k.i` : []
  const purged = named.length ? await tx.$queryRaw<{ entity_type: string; entity_id: string }[]>`
    SELECT p.entity_type, p.entity_id FROM catalog_purged p
      JOIN unnest(${types}::text[], ${ids}::text[]) AS k(t, i) ON p.entity_type = k.t AND p.entity_id = k.i` : []
  const texts = foldCandidates(rows)
  const folds = texts.length ? await tx.$queryRaw<{ t: string; f: string }[]>`
    SELECT t, public.catalog_fold_v1(t) AS f FROM unnest(${texts}::text[]) AS t` : []

  const linksOf = new Map<string, Link[]>()
  for (const l of links) linksOf.set(l.product_id, [...(linksOf.get(l.product_id) ?? []), { id: l.producer_id, role: l.role }])
  const eansOf = new Map<string, string[]>()
  for (const e of eans) eansOf.set(e.product_id, [...(eansOf.get(e.product_id) ?? []), e.ean])
  const typeOf = { producer: 'producer', product: 'wine', vintage: 'year' } as Record<string, string>
  const priorMap = new Map<string, { merge?: string; retire?: string }>()
  for (const a of priors) {
    if (a.prior_status === null) continue
    const k = `${typeOf[a.entity_type]}:${a.entity_id}`
    priorMap.set(k, { ...priorMap.get(k), [a.action]: a.prior_status })
  }

  return {
    producers: new Map([...producers.values()].map(p => [p.id, {
      id: p.id, name: p.name, country: p.country, region: p.region, website: p.website, status: p.status, linksTo: p.links_to,
    } satisfies ProducerState])),
    wines: new Map([...wines.values()].map(p => [p.id, {
      id: p.id, scope: p.scope, name: p.name, category: p.category, style: p.style, colour: p.colour, sparkling: p.sparkling,
      abv: p.abv, grapes: p.grapes, region: p.region, country: p.country, description: p.description, vinification: p.vinification,
      status: p.status, linksTo: p.links_to, producers: linksOf.get(p.id) ?? [], eans: (eansOf.get(p.id) ?? []).sort(),
    } satisfies WineState])),
    years: new Map([...years.values()].map(y => [y.id, {
      id: y.id, wine: y.product_id, year: y.year, abv: y.abv, grapes: y.grapes, grapesOverride: y.grapes_override,
      status: y.status, linksTo: y.links_to,
    } satisfies YearState])),
    eanOwner: new Map(eans.map(e => [e.ean, e.product_id])),
    privateEanOwners: new Set(eans.filter(e => !e.shared).map(e => e.product_id)),
    lastChange: new Map(last.map(l => [`${l.entity_type}:${l.entity_id}`, BigInt(l.n)])),
    purged: new Set(purged.map(p => `${p.entity_type}:${p.entity_id}`)),
    folds: new Map(folds.map(f => [f.t, f.f])),
    reports: new Map(reports.map(r => [r.id, { id: r.id, vintage: r.entity_id, userAbv: r.user_abv, open: r.open } satisfies ReportState])),
    priors: priorMap,
    full: new Set(want.full),
  }
}

// The pre-batch `lastChange` of each row's entity (the ACK's seed, build plan § 6.5).
export function seedLastChange(state: State, type: string, id: string | number): bigint {
  return state.lastChange.get(`${type}:${id}`) ?? BigInt(0)
}
