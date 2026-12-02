// The pull's wire shapes (contract v1 § 7.3; build plan § 8): ONE allow-list per type, so a
// future column stays off the pull until both sides add it. Statuses mapped to the wire's
// names, Decimals through Number(), timestamps ISO UTC, the producer and EAN sets sorted
// (code-unit order), report ids numbers, `lastChange` 0 when the entity was never journalled.
// Never included: who added, edited or reported anything; private entries; bottles,
// ratings, saves, counts.

export type EntityType = 'producer' | 'wine' | 'year' | 'report'
export const ENTITY_TYPES: readonly EntityType[] = ['producer', 'wine', 'year', 'report']

const STATUS: Record<string, string> = {
  provisional: 'provisional', confirmed: 'confirmed', linked: 'merged', archived: 'archived', rejected: 'retired',
}

export function wireStatus(stored: string): string {
  const s = STATUS[stored]
  if (!s) throw new Error(`unknown catalogue status ${stored}`)
  return s
}

const iso = (d: Date | null): string | null => (d === null ? null : d.toISOString())
const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v))
const byCodeUnit = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

export type ProducerRow = {
  id: string; name: string; country: string | null; region: string | null; website: string | null
  status: string; links_to: string | null; created_at: Date; updated_at: Date; last_change: bigint | number
}
export type WineRow = {
  id: string; name: string; category: string; style: string | null; colour: string | null; sparkling: boolean
  abv: unknown; grapes: string[]; region: string | null; country: string | null; description: string | null
  vinification: string | null; producers: [string, string][]; eans: string[]
  status: string; links_to: string | null; created_at: Date; updated_at: Date; last_change: bigint | number
}
export type YearRow = {
  id: string; product_id: string; year: number | null; abv: unknown; grapes: string[]; grapes_override: boolean
  status: string; links_to: string | null; created_at: Date; updated_at: Date; last_change: bigint | number
}
export type ReportRow = {
  id: number; entity_id: string; abv: unknown; created_at: Date; resolved_at: Date | null
  resolution: string | null; note: string | null; last_change: bigint | number
}

export const producerWire = (r: ProducerRow) => ({
  id: r.id, name: r.name, country: r.country, region: r.region, website: r.website,
  status: wireStatus(r.status), linksTo: r.links_to,
  createdAt: iso(r.created_at), updatedAt: iso(r.updated_at), lastChange: Number(r.last_change),
})

export const wineWire = (r: WineRow) => ({
  id: r.id, name: r.name, category: r.category, style: r.style, colour: r.colour, sparkling: r.sparkling,
  abv: num(r.abv), grapes: r.grapes, region: r.region, country: r.country,
  description: r.description, vinification: r.vinification,
  producers: [...r.producers].sort((a, b) => byCodeUnit(a[0], b[0]) || byCodeUnit(a[1], b[1])).map(([id, role]) => ({ id, role })),
  eans: [...r.eans].sort(byCodeUnit),
  status: wireStatus(r.status), linksTo: r.links_to,
  createdAt: iso(r.created_at), updatedAt: iso(r.updated_at), lastChange: Number(r.last_change),
})

export const yearWire = (r: YearRow) => ({
  id: r.id, wine: r.product_id, year: r.year, abv: num(r.abv), grapes: r.grapes, grapesOverride: r.grapes_override,
  status: wireStatus(r.status), linksTo: r.links_to,
  createdAt: iso(r.created_at), updatedAt: iso(r.updated_at), lastChange: Number(r.last_change),
})

export const reportWire = (r: ReportRow) => ({
  id: Number(r.id), reason: 'user-abv', year: r.entity_id, abv: num(r.abv),
  createdAt: iso(r.created_at), resolvedAt: iso(r.resolved_at), resolution: r.resolution,
  // Contract § 7.3: `note` is THEIR close reason; a hand note on our side never leaves.
  note: r.resolution === 'not-taken' ? r.note : null,
  lastChange: Number(r.last_change),
})

export type FeedRow = {
  n: bigint | number; entity_type: EntityType; entity_id: string; op: string
  origin_kind: string; origin_actor: string | null; origin_session: string | null
  origin_batch: number | null; origin_pos: number[] | null
}

export function originWire(r: FeedRow) {
  if (r.origin_kind === 'import') {
    return { kind: 'import', session: r.origin_session, batch: r.origin_batch, pos: r.origin_pos ?? [] }
  }
  if (r.origin_kind === 'app') return { kind: 'app', actor: r.origin_actor }
  return { kind: 'other' }
}
