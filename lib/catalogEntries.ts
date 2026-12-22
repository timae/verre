import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/prisma'
import { scrub, cleanCountry, cleanUrl } from '@/lib/textSafe'
import { assertAbv } from '@/lib/catalogWrite'

// ── catalogEntries: THE catalogue read for display, and THE merge resolver ──
//
// 🔒 Merges never rewrite: a merge points one entry at another (`links_to`,
// status 'linked') and destroys nothing, so every read must FOLLOW the pointer
// before it shows or counts anything (catalogue model change § 8b). Forgetting
// it fails silently (the same wine twice on a profile, a name already merged
// away), so there is ONE resolver and every catalogue read goes through this
// module or lib/catalogSearch.ts (which uses `resolveEffectiveIds` from here).
// CI census: scripts/check-catalog-reads.mjs lists every statement outside the
// two that reads the catalogue tables.
//
// The line-up's `entry` key (lib/session.ts wineToWire), the snapshot a link
// writes (`snapshotFromEntry`), and a copied link ("had a sip",
// `linkableLink`) all come from here.

type Db = Prisma.TransactionClient | typeof prisma

// Reads resolve chains transitively with a VISITED SET and a DEPTH CAP, so
// corrupt data (a cycle that slipped past the write-side guards) fails safely
// instead of looping forever. `links_to <> id` and the `(status = 'linked') =
// (links_to IS NOT NULL)` CHECKs make a self-link or a pointerless tombstone
// impossible, but a longer cycle is not structurally excluded.
export const MERGE_DEPTH_CAP = 10

type MergeTable = 'producers' | 'wine_products' | 'wine_vintages'

// Each round follows one hop for every id still pointing somewhere; then each
// starting id walks to the end of its chain, bounded by the same cap. Ids that
// are not tombstones resolve to themselves. Callers run it ONLY when a row they
// hold is `linked` (anything else resolves to itself by the CHECK): the common
// read is one statement, not two.
export async function resolveEffectiveIds(table: MergeTable, ids: string[], db: Db = prisma): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  if (!ids.length) return out
  let frontier = [...new Set(ids)]
  const seen = new Set(frontier)
  const chain = new Map<string, string>()
  for (let depth = 0; depth < MERGE_DEPTH_CAP && frontier.length; depth++) {
    const rows = await db.$queryRawUnsafe<{ id: string; links_to: string | null }[]>(
      `SELECT id, links_to FROM ${table} WHERE id = ANY($1)`,
      frontier,
    )
    const next: string[] = []
    for (const r of rows) {
      if (!r.links_to) continue
      chain.set(r.id, r.links_to)
      if (!seen.has(r.links_to)) { seen.add(r.links_to); next.push(r.links_to) }
    }
    frontier = next
  }
  for (const id of ids) {
    let cur = id
    const walked = new Set([cur])
    for (let i = 0; i < MERGE_DEPTH_CAP; i++) {
      const nxt = chain.get(cur)
      if (!nxt || walked.has(nxt)) break
      walked.add(nxt)
      cur = nxt
    }
    out.set(id, cur)
  }
  return out
}

// What a bottle IS, as the catalogue says now (merges followed). `vintageId`
// null = a product-grain link (year unknown); set with `year: null` = the NV
// row. 🔒 Label identity throughout: a blind row replaces the whole object
// (lib/wineRedaction.ts), never field by field. `producer` is the lead
// producer's (effective) name: stored vs resolved producer counts are a
// separate contract (§ 8b) and nothing here exposes a count.
//
// ⚠️ After a PRODUCT merge a year MERGED into the survivor's stays a child of the
// merged-away product, and its bottles keep it (a moved year takes them along:
// RFC § Product × vintage merges compose), so (productId, vintageId)
// here is not always a linkable pair: a re-link goes through search, a copied
// link through `linkableLink`.
export type CatalogEntry = {
  productId: string
  vintageId: string | null
  producerId: string
  producer: string
  name: string
  year: number | null
  category: string
  colour: string | null
  sparkling: boolean
  style: string | null
  abv: number | null
  grapes: string[]
  region: string | null
  country: string | null
  description: string | null
  vinification: string | null
}

export type CatalogLink = { productId?: string | null; vintageId?: string | null }
export const entryKey = (productId: string, vintageId: string | null | undefined) => `${productId}|${vintageId ?? ''}`

type ProductRow = {
  id: string; name: string; category: string; style: string | null; colour: string | null; sparkling: boolean
  abv: Prisma.Decimal | null; grapes: string[]; region: string | null; country: string | null
  description: string | null; vinification: string | null; status: string
  producer_id: string; producer_name: string; producer_status: string
}
type VintageRow = { id: string; product_id: string; year: number | null; abv: Prisma.Decimal | null; grapes: string[]; grapes_override: boolean; status: string }
const num = (d: Prisma.Decimal | null) => (d === null ? null : Number(d))

const PRODUCT_COLS = `wp.id, wp.name, wp.category, wp.style, wp.colour, wp.sparkling, wp.abv, wp.grapes, wp.region, wp.country,
  wp.description, wp.vinification, wp.status, pr.id AS producer_id, pr.name AS producer_name, pr.status AS producer_status`
// 🔒 `scope = 'shared'` only: a future `owned` entry is not public catalogue
// data and must never render on a bottle (it reads as no entry: the snapshot).
const PRODUCT_FROM = `wine_products wp
  JOIN product_producers pp ON pp.product_id = wp.id AND pp.role = 'lead'
  JOIN producers pr ON pr.id = pp.producer_id`
const SHARED = `wp.scope = 'shared'`
// 🔒 A YEAR's alcohol on every read: the delivered value, else its open reported
// one (reason 'user-abv', lib/catalogWrite.ts `reportVintageAbv`; at most one
// per vintage by the partial unique, which serves this lookup). One definition
// for the entry read, the merge fetch and the year lookup, so the picker, the
// line-up's entry and a bottle's snapshot agree.
const vintageAbvSql = (v: string) => `COALESCE(${v}.abv, (SELECT r.abv FROM catalog_review_items r
  WHERE r.entity_id = ${v}.id AND r.reason = 'user-abv' AND r.resolved_at IS NULL))`

// The entries of these links, keyed by `entryKey` of the STORED link. A link
// whose product row is gone (a hard purge nulls the link; a cached guest
// bottle may still carry an id) is simply absent: the caller shows the
// snapshot. Statements: one when nothing is merged (products + lead producers
// + vintages), plus one per merged grain.
export async function loadEntries(links: CatalogLink[], db: Db = prisma): Promise<Map<string, CatalogEntry>> {
  const out = new Map<string, CatalogEntry>()
  const pairs = new Map<string, { p: string; v: string | null }>()
  for (const l of links) if (typeof l.productId === 'string' && l.productId) pairs.set(entryKey(l.productId, l.vintageId), { p: l.productId, v: typeof l.vintageId === 'string' && l.vintageId ? l.vintageId : null })
  if (!pairs.size) return out
  const pids = [...new Set([...pairs.values()].map(x => x.p))]
  const vids = [...new Set([...pairs.values()].map(x => x.v).filter((v): v is string => !!v))]
  const rows = await db.$queryRawUnsafe<(ProductRow & { kind: 'p' } | VintageRow & { kind: 'v' })[]>(
    `SELECT 'p' AS kind, ${PRODUCT_COLS}, NULL::text AS product_id, NULL::int AS year, false AS grapes_override
       FROM ${PRODUCT_FROM} WHERE wp.id = ANY($1) AND ${SHARED}
     UNION ALL
     SELECT 'v', v.id, NULL, NULL, NULL, NULL, false, ${vintageAbvSql('v')}, v.grapes, NULL, NULL, NULL, NULL, v.status, NULL, NULL, NULL,
            v.product_id, v.year, v.grapes_override
       FROM wine_vintages v WHERE v.id = ANY($2)`,
    pids, vids,
  )
  const products = new Map<string, ProductRow>()
  const vintages = new Map<string, VintageRow>()
  for (const r of rows) {
    if (r.kind === 'p') products.set(r.id, r as ProductRow)
    else vintages.set(r.id, r as VintageRow)
  }
  const fetchProducts = async (ids: string[]) =>
    db.$queryRawUnsafe<ProductRow[]>(`SELECT ${PRODUCT_COLS} FROM ${PRODUCT_FROM} WHERE wp.id = ANY($1) AND ${SHARED}`, ids)
  // A stored year whose CURRENT wine is not the stored one (a year the catalogue moved since:
  // the copy kept in a guest moment's cache; a record row moves with its year by the key's
  // ON UPDATE CASCADE) needs that wine too (catalogue import plan § 7.5).
  const yearWines = [...new Set([...pairs.values()].flatMap(({ p, v }) => {
    const raw = v ? vintages.get(v) : undefined
    return raw && raw.product_id !== p && !products.has(raw.product_id) ? [raw.product_id] : []
  }))]
  if (yearWines.length) for (const r of await fetchProducts(yearWines)) products.set(r.id, r)
  // Follow the merges, only where a row is a tombstone.
  const effProduct = await followMerges('wine_products', [...products.values()], products, db, fetchProducts)
  const effVintage = await followMerges('wine_vintages', [...vintages.values()], vintages, db, async (ids) =>
    db.$queryRawUnsafe<VintageRow[]>(`SELECT v.id, v.product_id, v.year, ${vintageAbvSql('v')} AS abv, v.grapes, v.grapes_override, v.status FROM wine_vintages v WHERE v.id = ANY($1)`, ids))
  const mergedProducers = [...new Set([...products.values()].filter(p => p.producer_status === 'linked').map(p => p.producer_id))]
  const effProducer = mergedProducers.length ? await resolveEffectiveIds('producers', mergedProducers, db) : new Map<string, string>()
  const producerNames = new Map<string, string>()
  if (effProducer.size) {
    for (const r of await db.$queryRawUnsafe<{ id: string; name: string }[]>(`SELECT id, name FROM producers WHERE id = ANY($1)`, [...new Set(effProducer.values())])) producerNames.set(r.id, r.name)
  }
  for (const [key, { p, v }] of pairs) {
    // A moved year: its current wine (resolved) differs from the stored wine (resolved), so the
    // entry follows the year, also when the stored wine is gone (purged).
    const raw = v ? vintages.get(v) : undefined
    const stored = effProduct.get(p) ?? p
    const current = raw ? effProduct.get(raw.product_id) ?? raw.product_id : stored
    const product = products.get(current !== stored && products.has(current) ? current : stored)
    if (!product) continue
    const vintage = v ? vintages.get(effVintage.get(v) ?? v) : undefined
    const producerId = effProducer.get(product.producer_id) ?? product.producer_id
    out.set(key, {
      productId: product.id,
      vintageId: vintage?.id ?? null,
      producerId,
      producer: producerNames.get(producerId) ?? product.producer_name,
      name: product.name,
      year: vintage ? vintage.year : null,
      category: product.category,
      colour: product.colour,
      sparkling: product.sparkling,
      style: product.style,
      abv: num(vintage?.abv ?? null) ?? num(product.abv),
      grapes: vintage?.grapes_override ? vintage.grapes : product.grapes,
      region: product.region,
      country: product.country,
      description: product.description,
      vinification: product.vinification,
    })
  }
  return out
}

// The entries of a guest moment's cached line-up for its live overlay (catalogue import plan
// § 7.5): ONE read-only REPEATABLE READ snapshot, so a read overlapping a delivery (a move and a
// merge) never mixes the two states. A failure answers no entries: the cached snapshot stands.
// 🔒 Read ONCE per catalogue state, not once per poll (review 2026-12-02: a transaction per
// guest poll, every 5 s per viewer, held a pool connection each): the result is kept per set of
// link pairs together with the change journal's counter read IN the same snapshot, and reused
// while the counter (one primary-key read, no transaction) has not moved. Every committed change
// to what an entry shows (the five tables, the alcohol reports) is journalled and moves it, so a
// reuse is exact. Shared by every moment with the same pairs; the oldest of 200 sets goes first.
// Callers must not mutate the returned map or its entries.
const GUEST_MEMO_SETS = 200
const guestMemo = ((globalThis as unknown as Record<symbol, Map<string, { n: bigint; entries: Map<string, CatalogEntry> }>>)[Symbol.for('verre.catalogEntries.guestMemo')] ??= new Map())

export async function loadEntriesConsistent(links: CatalogLink[]): Promise<Map<string, CatalogEntry>> {
  if (!links.some(l => l.productId)) return new Map()
  const key = [...new Set(links.filter(l => typeof l.productId === 'string' && l.productId).map(l => entryKey(l.productId as string, l.vintageId)))].sort().join(' ')
  const held = guestMemo.get(key)
  if (held) {
    const now = await prisma.$queryRaw<{ n: bigint }[]>`SELECT n FROM catalog_feed_counter WHERE one`.then(r => r[0]?.n ?? null, () => null)
    if (now !== null && now === held.n) {
      guestMemo.delete(key)
      guestMemo.set(key, held)
      return held.entries
    }
  }
  try {
    const read = await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY')
      const [c] = await tx.$queryRaw<{ n: bigint }[]>`SELECT n FROM catalog_feed_counter WHERE one`
      return { n: c?.n ?? null, entries: await loadEntries(links, tx) }
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 10_000, maxWait: 2_000 })
    if (read.n !== null) {
      guestMemo.delete(key)
      guestMemo.set(key, { n: read.n, entries: read.entries })
      if (guestMemo.size > GUEST_MEMO_SETS) guestMemo.delete(guestMemo.keys().next().value as string)
    }
    return read.entries
  } catch (err) {
    console.error('[catalog] the live entries of a guest line-up were not read, serving the cached snapshot:', err)
    return new Map()
  }
}

// Tombstones among `held` → their survivors (fetched into `into`). Returns
// stored id → effective id for the tombstones only.
async function followMerges<T extends { id: string; status: string }>(
  table: MergeTable, held: T[], into: Map<string, T>, db: Db, fetch: (ids: string[]) => Promise<T[]>,
): Promise<Map<string, string>> {
  const tombstones = held.filter(r => r.status === 'linked').map(r => r.id)
  if (!tombstones.length) return new Map()
  const eff = await resolveEffectiveIds(table, tombstones, db)
  const missing = [...new Set(eff.values())].filter(id => !into.has(id))
  if (missing.length) for (const r of await fetch(missing)) into.set(r.id, r)
  return eff
}

// The snapshot a link writes on the occurrence (spec § 1: written at link time
// from the entry and its lead producer, never from the body's free text).
// `type` is the legacy token the cached line-up keeps until build step 9
// (derived from the PAIR only: a link always rewrites `style`, spec § 8a.0; the
// alcohol-free fact is the abv). Grape, region and the origin country are copied
// as display history (a purged entry still renders; the badges count grapes).
export type EntrySnapshot = {
  name: string; producer: string; vintage: string; type: string
  colour: string | null; sparkling: boolean; abv: number | null
  grape: string; region: string; country: string
}
export function snapshotFromEntry(e: CatalogEntry): EntrySnapshot {
  return {
    name: e.name,
    producer: e.producer,
    vintage: e.vintageId === null ? '' : e.year === null ? 'NV' : String(e.year),
    type: e.sparkling ? 'spark' : e.colour ?? '',
    colour: e.colour,
    sparkling: e.sparkling,
    abv: e.abv,
    grape: e.grapes.join(', ').slice(0, 255),
    region: e.region ?? '',
    country: e.country ?? '',
  }
}

// A stored link made LINKABLE for a new bottle ("had a sip" copies its
// source's link): the effective product, and the effective vintage when it is
// still that product's, else the product's own vintage of the same year, else
// product grain. null when nothing linkable is left (purged, or rejected).
export async function linkableLink(link: CatalogLink, db: Db = prisma): Promise<{ productId: string; vintageId: string | null } | null> {
  if (!link.productId) return null
  const productId = (await resolveEffectiveIds('wine_products', [link.productId], db)).get(link.productId)!
  const p = (await db.$queryRaw<{ status: string; scope: string }[]>`SELECT status, scope FROM wine_products WHERE id = ${productId}`)[0]
  if (!p || !LINKABLE.includes(p.status) || p.scope !== 'shared') return null
  if (!link.vintageId) return { productId, vintageId: null }
  const vintageId = (await resolveEffectiveIds('wine_vintages', [link.vintageId], db)).get(link.vintageId)!
  const v = (await db.$queryRaw<{ product_id: string; year: number | null; status: string }[]>`
    SELECT product_id, year, status FROM wine_vintages WHERE id = ${vintageId}`)[0]
  if (!v) return { productId, vintageId: null }
  if (v.product_id === productId && LINKABLE.includes(v.status)) return { productId, vintageId }
  const same = (await db.$queryRaw<{ id: string }[]>`
    SELECT id FROM wine_vintages WHERE product_id = ${productId} AND year IS NOT DISTINCT FROM ${v.year}
       AND status = ANY(${LINKABLE}::text[])`)[0]
  return { productId, vintageId: same?.id ?? null }
}
const LINKABLE = ['provisional', 'confirmed', 'archived']

// The vintage lookup (both search routes, spec § 2): the vintages of this
// product, ids and years only, NV included. `productId` is resolved through
// merges first (a pick from an old list names the survivor's years). null =
// not a product anyone may link (unknown, rejected, not shared): the caller
// answers the generic denial. 🔒 The statuses a PICK accepts (`LINKABLE`:
// archived included), so the lookup and a pick never disagree about an id
// (security review r1: they did for an archived product, which told it).
// Only the wine's own years are listed: a PRODUCT merge leaves no live year under
// the merged-away wine (each moved to the survivor or merged into its same year,
// RFC § Product × vintage merges compose). One left there by a hand fix would be
// missing here, and adding it again would mint a second row of that year.
// A wine's linkable years, each with its OWN alcohol (delivered, else its open
// reported one: `vintageAbvSql`), and the wine's alcohol (the picker shows the
// year's read-only, and offers the field on a listed year without one).
// 🔒 Decimal columns: coerced to numbers here (root CLAUDE.md, the wire trap).
export async function productVintages(productId: string, db: Db = prisma): Promise<{ abv: number | null; vintages: { id: string; year: number | null; abv: number | null }[] } | null> {
  const eff = (await resolveEffectiveIds('wine_products', [productId], db)).get(productId)!
  const p = (await db.$queryRaw<{ status: string; scope: string; abv: unknown }[]>`SELECT status, scope, abv FROM wine_products WHERE id = ${eff}`)[0]
  if (!p || !LINKABLE.includes(p.status) || p.scope !== 'shared') return null
  const rows = await db.$queryRawUnsafe<{ id: string; year: number | null; abv: unknown }[]>(
    `SELECT v.id, v.year, ${vintageAbvSql('v')} AS abv FROM wine_vintages v
      WHERE v.product_id = $1 AND v.status = ANY($2::text[])
      ORDER BY v.year DESC NULLS FIRST, v.id`, eff, LINKABLE)
  const num = (v: unknown) => (v === null || v === undefined ? null : Number(v))
  return { abv: num(p.abv), vintages: rows.map(r => ({ id: r.id, year: r.year, abv: num(r.abv) })) }
}

// Is this `create` the caller's own retry on a bottle it already created this
// entry for (lib/catalogLink.ts applyRelink)? 🔒 True only when the mint would
// produce EXACTLY what the bottle already carries: the current product (and a
// new producer) minted by `userId`, and every field the body can set equal to
// what is stored, compared after the mint's own normalisation (lib/catalogWrite
// `createProducer` / `createProduct` / `createVintage`, lib/catalogAddFlow): the
// product's name, category, style, colour, sparkling, grapes, region, origin;
// the producer (its id, or a new one's name, country, region, website); the
// collaborators; the year or its absence; the vintage's grapes override; the
// abv where the mint puts it (the vintage's when a year is given, else the
// product's). A body the mint would REFUSE is never a replay (the mint gives
// its 400). Review r2: names + year only swallowed a correction (red → white);
// Codex r1: leaving the vintage grapes / collaborators / a website unmodelled
// made an identical retry of such a create mint twice. (On a bottle hidden
// from the caller a create is refused before this runs: the replay answer
// would tell which hidden bottle is which wine.) A branch-2 body (`productId`
// + year) is never a replay here: it links an existing vintage idempotently.
export async function isReplayedCreate(
  db: Db, current: CatalogLink, body: Record<string, unknown>, userId: number,
): Promise<boolean> {
  if (!current.productId || body.productId !== undefined) return false
  if (body.producerId !== undefined && (typeof body.producerId !== 'string' || !body.producerId)) return false
  const product = body.product
  if (!product || typeof product !== 'object' || Array.isArray(product)) return false
  const pf = product as Record<string, unknown>
  if (pf.abv !== undefined) return false   // the mint refuses an abv inside product
  // A body the mint would refuse is never a replay (Codex r2: 25.001 rounded
  // to a stored 25 answered 200 where the mint answers 400).
  try { assertAbv(body.abv) } catch { return false }
  const txt = (v: unknown) => (typeof v === 'string' ? (scrub(v) ?? '').trim() : '')
  const opt = (v: unknown, max = 255) => txt(v).slice(0, max) || null
  const code = (v: unknown) => cleanCountry(txt(v).slice(0, 64)) || null
  const grapes = (v: unknown) => (Array.isArray(v) ? [...new Set(v.map(g => txt(g).slice(0, 64)).filter(Boolean))].slice(0, 24) : [])
  const num = (v: unknown) => (v === undefined || v === null || v === '' ? null : Math.round(Number(v) * 100) / 100)
  const category = typeof pf.category === 'string' ? (pf.category.trim() || 'wine') : 'wine'
  // The kind as the mint stores it, or undefined where the mint would refuse.
  const colour = pf.colour === undefined || pf.colour === null ? null : ['red', 'white', 'rose'].includes(pf.colour as string) ? pf.colour as string : undefined
  const sparkling = pf.sparkling === undefined ? false : typeof pf.sparkling === 'boolean' ? pf.sparkling : undefined
  const style = pf.style === undefined || pf.style === null ? null
    : typeof pf.style !== 'string' ? undefined
    : category !== 'wine' ? opt(pf.style, 64)
    : ['dessert', 'fortified'].includes(pf.style) ? pf.style : undefined
  if (colour === undefined || sparkling === undefined || style === undefined) return false
  if (category === 'wine' && colour === null && !sparkling) return false   // the type is required
  const collaborators = body.collaboratorIds === undefined ? [] : body.collaboratorIds
  if (!Array.isArray(collaborators) || collaborators.some(c => typeof c !== 'string' || !c)) return false
  const row = (await db.$queryRaw<{
    name: string; added_by: number | null; category: string; colour: string | null; sparkling: boolean; style: string | null; grapes: string[]
    region: string | null; country: string | null; abv: Prisma.Decimal | null
    producer_id: string; producer_name: string; producer_added_by: number | null; producer_country: string | null; producer_region: string | null
    producer_website: string | null; collaborators: string[]
  }[]>`
    SELECT wp.name, wp.added_by, wp.category, wp.colour, wp.sparkling, wp.style, wp.grapes, wp.region, wp.country, wp.abv,
           pr.id AS producer_id, pr.name AS producer_name, pr.added_by AS producer_added_by, pr.country AS producer_country,
           pr.region AS producer_region, pr.website AS producer_website,
           ARRAY(SELECT c.producer_id FROM product_producers c WHERE c.product_id = wp.id AND c.role = 'collaborator' ORDER BY c.producer_id) AS collaborators
      FROM wine_products wp
      JOIN product_producers pp ON pp.product_id = wp.id AND pp.role = 'lead'
      JOIN producers pr ON pr.id = pp.producer_id
     WHERE wp.id = ${current.productId}`)[0]
  if (!row || row.added_by !== userId) return false
  if (txt(pf.name) !== row.name || category !== row.category || colour !== row.colour || sparkling !== row.sparkling
    || style !== row.style || grapes(pf.grapes).join('\u0000') !== row.grapes.join('\u0000')
    || opt(pf.region) !== row.region || code(pf.country) !== row.country) return false
  if (typeof body.producerId === 'string') { if (body.producerId !== row.producer_id) return false }
  else {
    const p = body.producer
    if (!p || typeof p !== 'object' || Array.isArray(p)) return false
    const pp = p as Record<string, unknown>
    if (row.producer_added_by !== userId || txt(pp.name) !== row.producer_name || code(pp.country) !== row.producer_country
      || opt(pp.region) !== row.producer_region || (cleanUrl(pp.website).slice(0, 512) || null) !== row.producer_website) return false
  }
  const wantCollab = [...new Set(collaborators as string[])].filter(c => c !== row.producer_id).sort()
  if (wantCollab.join('\u0000') !== row.collaborators.join('\u0000')) return false
  const abv = num(body.abv)
  const hasVg = body.vintageGrapes !== undefined
  if (!('year' in body)) return !hasVg && !current.vintageId && abv === (row.abv === null ? null : Number(row.abv))
  if (!current.vintageId || row.abv !== null) return false
  if (hasVg && (!Array.isArray(body.vintageGrapes) || body.vintageGrapes.some(g => typeof g !== 'string' || !txt(g)))) return false
  const vg = hasVg ? [...new Set((body.vintageGrapes as string[]).map(g => txt(g).slice(0, 64)))] : []
  if (vg.length > 24) return false
  const v = (await db.$queryRaw<{ year: number | null; abv: Prisma.Decimal | null; grapes: string[]; grapes_override: boolean }[]>`
    SELECT year, abv, grapes, grapes_override FROM wine_vintages WHERE id = ${current.vintageId}`)[0]
  return !!v && v.year === (body.year ?? null) && abv === (v.abv === null ? null : Number(v.abv))
    && v.grapes_override === hasVg && v.grapes.join('\u0000') === vg.join('\u0000')
}

// ── Matching two stored links, merges followed (catalogue model change § 8b) ──
//
// A craving and a bottle (or a rating's bottle) are the SAME WINE when their
// effective product and effective vintage are equal. Both sides hold stored
// ids, which a merge never rewrites, so an equality of raw ids is a forgotten
// resolution (a craving of a merged-away product would stop matching its
// survivor's bottles). These SQL fragments are the one spelling of it, kept
// here so the census (scripts/check-catalog-reads.mjs) sees every catalogue
// read in this module. Same walk as `resolveEffectiveIds`: links_to followed,
// a visited path, at most MERGE_DEPTH_CAP hops (a corrupt cycle stops where the
// TypeScript walk stops).

// One primary-key read when the row is not merged (the common case: the walk
// runs only for a tombstone; measured, the walk on every row cost the Cravings
// list ~0.1 ms per craving).
function effectiveSql(table: 'wine_products' | 'wine_vintages', col: Prisma.Sql): Prisma.Sql {
  const t = Prisma.raw(table)
  return Prisma.sql`(SELECT CASE WHEN e0.links_to IS NULL THEN e0.id ELSE (WITH RECURSIVE ch(id, nxt, d, path) AS (
      SELECT e0.id, e0.links_to, 0, ARRAY[e0.id]::text[]
      UNION ALL
      SELECT p.id, p.links_to, ch.d + 1, ch.path || p.id FROM ch JOIN ${t} p ON p.id = ch.nxt
       WHERE ch.d < ${MERGE_DEPTH_CAP} AND NOT p.id = ANY(ch.path))
    SELECT id FROM ch ORDER BY d DESC LIMIT 1) END
    FROM ${t} e0 WHERE e0.id = (${col}))`
}
// The effective product / vintage id of a stored id column (NULL stays NULL).
export const effectiveProductSql = (col: Prisma.Sql): Prisma.Sql => effectiveSql('wine_products', col)
export const effectiveVintageSql = (col: Prisma.Sql): Prisma.Sql => effectiveSql('wine_vintages', col)

// Every stored product id that resolves to one of these EFFECTIVE ids (the ids
// themselves included): the reverse walk down `links_to`, index-served
// (`wine_products_links_to_idx`), seeded by the given ids only, never a
// catalogue-wide scan. `col IN (${productAliasesSql(ids)})` keeps a match on an
// indexed column.
export function productAliasesSql(effectiveIds: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`SELECT id FROM (WITH RECURSIVE al(id, d) AS (
      SELECT x, 0 FROM unnest(${effectiveIds}) x
      UNION
      SELECT p.id, al.d + 1 FROM wine_products p JOIN al ON p.links_to = al.id WHERE al.d < ${MERGE_DEPTH_CAP})
    SELECT id FROM al) aliases`
}

// "The same wine" between two link pairs (product + vintage columns): the
// effective product equal, and the effective vintage equal (NULL = "this wine,
// any year", a grain of its own). An unlinked side (NULL product) never matches.
export function sameWineSql(a: { p: Prisma.Sql; v: Prisma.Sql }, b: { p: Prisma.Sql; v: Prisma.Sql }): Prisma.Sql {
  return Prisma.sql`((${a.p}) IS NOT NULL AND (${b.p}) IS NOT NULL
    AND ${effectiveProductSql(a.p)} = ${effectiveProductSql(b.p)}
    AND ${effectiveVintageSql(a.v)} IS NOT DISTINCT FROM ${effectiveVintageSql(b.v)})`
}

// The effective id of every TOMBSTONE among `ids` (a SELECT of stored ids), as
// (id, eff) rows: ONE recursive walk per query, seeded only by the tombstones
// (none until phase 3 merges anything: an index probe that returns nothing).
// Callers LEFT JOIN it and read COALESCE(map.eff, stored id). Same walk as
// `resolveEffectiveIds` (at most MERGE_DEPTH_CAP hops, stopping before a node
// already seen). Preferred over a per-row `effectiveProductSql` on a list:
// measured on a Cravings page, the per-row walk's cost ESTIMATE crossed
// Postgres' JIT threshold and the compile alone took ~60 ms.
export function tombstoneMapSql(table: 'wine_products' | 'wine_vintages', ids: Prisma.Sql): Prisma.Sql {
  const t = Prisma.raw(table)
  return Prisma.sql`SELECT DISTINCT ON (start) start AS id, cur AS eff FROM (WITH RECURSIVE ch(start, cur, d, seen) AS (
      SELECT p.id, p.links_to, 1, ARRAY[p.id, p.links_to]::text[] FROM ${t} p WHERE p.links_to IS NOT NULL AND p.id IN (${ids})
      UNION ALL
      SELECT ch.start, p.links_to, ch.d + 1, ch.seen || p.links_to FROM ch JOIN ${t} p ON p.id = ch.cur
       WHERE p.links_to IS NOT NULL AND ch.d < ${MERGE_DEPTH_CAP} AND NOT p.links_to = ANY(ch.seen))
    SELECT start, cur, d FROM ch) walk ORDER BY start, d DESC`
}

// A read surface (feed, profile lists, Saved, ratings) keeps serving through a
// catalogue read failure: its bottles then show their snapshot (an empty map,
// as for a purged link). The line-up has its own (lib/sessionState.ts).
export async function loadEntriesSoft(links: CatalogLink[]): Promise<Map<string, CatalogEntry>> {
  try { return await loadEntries(links) }
  catch (err) { console.error('[catalog] entries unavailable, serving snapshots:', err); return new Map() }
}
