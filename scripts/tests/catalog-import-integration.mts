// The catalogue import + pull API against a REAL Postgres + Redis (build plan § 10,
// `catalog-import-integration`). The route handlers run in-process; the raw request line the
// preload would capture (lib-node/raw-target.cjs) is supplied through the same
// AsyncLocalStorage, and every request is signed like the data side's sender.
//   § 1  the read-only snapshot (REPEATABLE READ READ ONLY, a write refused, the path restored)
//   § 2  the handshake: the values equal appendix A, the fold query and the generation run directly
//   § 3  auth in front of every pull route; scope; the pull limit (per key, 429 busy; the setting: unset 300, a number, 0 = none)
//   § 4  the feed: entries, origins, states (null when gone), paging, `next`, `upTo`,
//        a cursor past the counter, `cursor_expired` at the retention boundary
//   § 5  entities: ids (found, `missing`, an owned wine is not exported), keyset pages and
//        partitions in primary-key order, reports by number, malformed shapes
//   § 6  the digest equals appendix B run directly, with `upTo`
//   § 7  purged: every purged id with its delete's number; `after`
//   § 8  import sessions: the § 5 precedence route by route (open, PUT, GET, finalize,
//        abandon), replays, conflicts, an expired slot, concurrent identical opens, scope
//   § 9  admission and the gate: a held admission → 429 at once; a held gate → 429 within
//        the bound; the hold; pins moved; the generation bumped under an open session
//   § 10 expiry (lazy, written under admission), finalize (shape, incomplete, close), abandon
//   § 11 dry runs leave nothing (no row, no feed entry, no search doc)
//   § 12 the ordered executor: creates, sets, a lead swap, EAN moves both ways, a year move
//        (its bottle follows by the cascade), year-slot reuse, abv null → value → null (the
//        derived close), provisional → confirmed, ACK numbers patched, an all-no-op batch,
//        refused batches change nothing, the GTIN port against the SQL function
//   § 13 `check_failed` through the test hook (apply and search stages, real and dry)
//   § 14 search docs: equal to the rebuild's (drift report clean) after creates and renames
//   § 15 lifecycle and close: merge, unmerge, retire, unretire with their audit rows and journal
//        entries; bottles, standalone bottles, saves (own link and legacy through the bottle)
//        follow; a moved year's bottle and save; every moment holding an affected bottle bumped
//        (identical text included); both report-close orders and a no-op close; a merge into a
//        same-batch create; a late refusal; `check_failed` while bottles follow
//   § 16 guest moments: the live overlay (current entry, a moved year, a purged old wine, an
//        unlinked bottle, authority unknown, a blind row's allow-list), promotion's pairs
//   § 17 the grouped executor (runs of independent rows in one statement) equals the row-by-row
//        one: the same mixed batch on two isomorphic fixtures, every outcome compared
//   § 18 the contract's guarantees the conformance pass asked to see pinned (2026-12-01):
//        batches in any order, per-operation counts, an all-sealed shortfall, a finalize
//        replayed after the missing seal, expiry extension, retention (180 days, the job),
//        two dry runs that conflict for real (bottles untouched), retire / unretire (picks,
//        search, a linked bottle keeps working), `unknown` on the pull, a pre-feed purge seed
//   § 19 the purge guard (ruled 2026-12-02): a merged-away wine or year, a wine with a merged
//        year and a merge survivor are refused, links, feed and purge list intact; a later
//        unmerge still restores everything
//   § 20 merge chains (kept by the data side): A → B → C → D from three deliveries; reads, picks,
//        bottles, a save and search through the chain; an unmerge of B in the middle
//
//   DATABASE_URL=<throwaway> REDIS_URL=<throwaway> npx tsx scripts/tests/catalog-import-integration.mts
import pg from 'pg'
import { readFileSync } from 'node:fs'
import '../../lib-node/raw-target.cjs'
import { canonicalString, sha256Hex, signCanonical } from '../../lib/catalogApi/signing.ts'

const DB = process.env.DATABASE_URL ?? ''
if (!DB || /\/verre(\?|$)/.test(DB)) throw new Error('refusing to run: DATABASE_URL must point at a THROWAWAY database (never the dev db `verre`)')
if (!process.env.REDIS_URL) throw new Error('refusing to run: REDIS_URL must be set explicitly to a THROWAWAY Redis')

const RUN = Math.random().toString(36).slice(2, 7)
const id = (s: string) => `ti${RUN}${s}`.padEnd(21, '_')
// EAN-13s unique to this run, with their check digit (an earlier run's rows may remain).
const ean13 = (k: number) => {
  const d = `2${String(Date.now()).slice(-9)}${k}0`.slice(0, 12)
  const sum = [...d].reduce((a, c, i) => a + Number(c) * (i % 2 ? 3 : 1), 0)
  return `${d}${(10 - (sum % 10)) % 10}`
}
const EANS = [ean13(1), ean13(2)].sort()
const KEYS = {
  pull: { id: `t-pull-${RUN}`, scope: 'pull', secret: sha256Hex(`pull ${RUN}`) },
  pull2: { id: `t-pull2-${RUN}`, scope: 'pull', secret: sha256Hex(`pull2 ${RUN}`) },
  import: { id: `t-import-${RUN}`, scope: 'import', secret: sha256Hex(`import ${RUN}`) },
  dry: { id: `t-dry-${RUN}`, scope: 'import-dry', secret: sha256Hex(`dry ${RUN}`) },
}
process.env.CATALOG_API_KEYS = JSON.stringify(Object.values(KEYS))

const { prisma } = await import('../../lib/prisma.ts')
const { redis, scanKeys } = await import('../../lib/redis.ts')
const { withReadOnly, readHandshake } = await import('../../lib/catalogApi/handshake.ts')
const routes = {
  handshake: await import('../../app/api/catalog/v1/handshake/route.ts'),
  feed: await import('../../app/api/catalog/v1/feed/route.ts'),
  entities: await import('../../app/api/catalog/v1/entities/route.ts'),
  digest: await import('../../app/api/catalog/v1/digest/route.ts'),
  purged: await import('../../app/api/catalog/v1/purged/route.ts'),
  open: await import('../../app/api/catalog/v1/import/sessions/route.ts'),
  batch: await import('../../app/api/catalog/v1/import/sessions/[session]/batches/[n]/route.ts'),
  finalize: await import('../../app/api/catalog/v1/import/sessions/[session]/finalize/route.ts'),
  abandon: await import('../../app/api/catalog/v1/import/sessions/[session]/abandon/route.ts'),
}

let pass = 0
const failures: string[] = []
function ok(cond: unknown, label: string, detail: unknown = '') {
  if (cond) { pass++; console.log(`  ok   ${label}`) }
  else { failures.push(label); console.log(`  FAIL ${label}${detail === '' ? '' : ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`) }
}

type Key = keyof typeof KEYS
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- loose JSON in a test harness
type Json = any
type Res = { status: number; json: Json; headers: Headers }
const ALS = (globalThis as unknown as Record<symbol, { run<T>(s: object, f: () => T): T }>)[Symbol.for('verre.catalogApi.rawTarget')]
const HOST = 'verre.test'
async function call(route: keyof typeof routes, target: string, { key = 'pull', body = '', method = 'GET', unsigned = false, origin }: { key?: Key; body?: string; method?: string; unsigned?: boolean; origin?: string } = {}): Promise<Res> {
  const k = KEYS[key]
  const timestamp = String(Math.floor(Date.now() / 1000))
  const contentSha256 = sha256Hex(body)
  const signature = signCanonical(Buffer.from(k.secret, 'hex'), canonicalString({ method, host: HOST, target, keyId: k.id, timestamp, contentSha256 }))
  const headers: Record<string, string> = unsigned ? {} : { 'x-catalog-key-id': k.id, 'x-catalog-timestamp': timestamp, 'x-catalog-content-sha256': contentSha256, 'x-catalog-signature': signature }
  if (origin !== undefined) { headers.origin = origin; headers.host = HOST }
  const req = new Request(`http://localhost${target}`, { method, headers, ...(method === 'GET' ? {} : { body }) })
  const handler = (routes[route] as Record<string, (r: Request) => Promise<Response>>)[method]
  const res = await ALS.run({ method, target, host: HOST, bodied: method !== 'GET' && body !== '' }, () => handler(req))
  const text = await res.text()
  let json: Json = null
  try { json = JSON.parse(text) } catch {}
  return { status: res.status, json, headers: res.headers }
}
const resetLimits = async () => { const ks = await scanKeys('rl:catalog-pull:*'); if (ks.length) await redis.del(ks) }

const A = new pg.Client({ connectionString: DB })
await A.connect()
await A.query(`SET TimeZone = 'UTC'`)
const q = async <T = Json>(text: string, params: unknown[] = []) => (await A.query(text, params)).rows as T[]
async function tx<T>(fn: () => Promise<T>, origin?: string): Promise<T> {
  await A.query('BEGIN')
  try {
    await A.query('SELECT pg_advisory_xact_lock_shared(1986224500, 1)')
    if (origin) await A.query(`SELECT set_config('verre.catalog_origin', $1, true)`, [origin])
    const out = await fn()
    await A.query('COMMIT')
    return out
  } catch (e) { await A.query('ROLLBACK'); throw e }
}
const counter = async () => Number((await q(`SELECT n FROM catalog_feed_counter`))[0].n)

await resetLimits()
try {
  // ── § 1 ────────────────────────────────────────────────────────────────────────────
  console.log('§ 1 the read-only snapshot')
  {
    const s = await withReadOnly(async (t) => (await t.$queryRaw<{ iso: string; ro: string }[]>`SELECT current_setting('transaction_isolation') AS iso, current_setting('transaction_read_only') AS ro`)[0], { repeatableRead: true, timeoutMs: 5000 })
    ok(s.iso === 'repeatable read' && s.ro === 'on', `the pull's transaction is REPEATABLE READ READ ONLY (${s.iso}, ${s.ro})`)
    let code = ''
    try { await withReadOnly(t => t.$executeRawUnsafe(`UPDATE catalog_feed_counter SET n = n WHERE one`), { repeatableRead: true, timeoutMs: 5000 }) } catch (e) { code = String((e as { meta?: { code?: string } }).meta?.code ?? (e as Error).message) }
    ok(/25006|read-only/.test(code), `a write inside it is refused (${code.slice(0, 60)})`)
    const after = await withReadOnly(async (t) => { const before = (await t.$queryRaw<{ p: string }[]>`SELECT current_setting('search_path') AS p`)[0].p; await readHandshake(t); const p = (await t.$queryRaw<{ p: string }[]>`SELECT current_setting('search_path') AS p`)[0].p; return { before, p } }, { repeatableRead: true, timeoutMs: 10000 })
    ok(after.p === after.before && after.p !== '', `the handshake gives the transaction its search_path back ("${after.p}")`)
  }

  // ── § 2 ────────────────────────────────────────────────────────────────────────────
  console.log('§ 2 the handshake')
  {
    const appendixA = await import('../../lib/catalogApi/sql.ts')
    await A.query('BEGIN TRANSACTION READ ONLY')
    await A.query(`SET LOCAL search_path = ''`)
    const sf1 = (await A.query(appendixA.splitAppendix(appendixA.APPENDIX_A_SF1).query)).rows[0].fingerprint
    await A.query('COMMIT')
    const fold = Object.values((await A.query(appendixA.FOLD_IDENTITY)).rows[0])[0]
    const r = await call('handshake', '/api/catalog/v1/handshake')
    ok(r.status === 200 && r.json.contract === 'v1' && r.json.schemaFingerprint === sf1 && r.json.foldIdentity === fold,
      `GET /handshake = contract v1, appendix A, the fold query run directly (${String(fold)}, ${String(sf1).slice(0, 12)}…)`, r.json)
    // The generation's definition (amendment A1), retyped here on purpose: a change to it fails this.
    const gen = (await q(`SELECT 'gen1:' || left(encode(sha256(convert_to(g.token || ':' || g.tableoid::text || ':' || left(pg_walfile_name(pg_current_wal_lsn()), 8), 'UTF8')), 'hex'), 32) AS v
      FROM catalog_generation g`))[0].v
    ok(r.json.generation === gen && /^gen1:[0-9a-f]{32}$/.test(gen), `… and the generation: the stored token, the table's OID, the timeline (${gen})`)
    ok(JSON.stringify(Object.keys(r.json)) === '["contract","foldIdentity","schemaFingerprint","generation"]', 'the handshake answer carries exactly the four values')
    ok(r.headers.get('cache-control') === 'private, no-store', 'answers are private, no-store')
  }

  // ── § 3 ────────────────────────────────────────────────────────────────────────────
  console.log('§ 3 auth, scope, the pull limit')
  {
    for (const [route, target] of [['handshake', '/api/catalog/v1/handshake'], ['feed', '/api/catalog/v1/feed?after=0'], ['entities', '/api/catalog/v1/entities?type=producer'], ['digest', '/api/catalog/v1/digest'], ['purged', '/api/catalog/v1/purged']] as const) {
      const u = await call(route, target, { unsigned: true })
      const i = await call(route, target, { key: 'import' })
      ok(u.status === 401 && u.json.error.code === 'auth_invalid' && i.status === 403 && i.json.error.code === 'key_scope', `${route}: unsigned → 401 auth_invalid, an import key → 403 key_scope`)
    }
    // CATALOG_PULL_LIMIT_PER_MINUTE: unset → 300, a number → that, 0 → none (read per request).
    const burst = async (n: number) => {
      let last: Res | null = null, served = 0
      for (let i = 0; i < n; i++) { last = await call('purged', '/api/catalog/v1/purged?after=999999999'); if (last.status === 200) served++ }
      return { served, last: last! }
    }
    delete process.env.CATALOG_PULL_LIMIT_PER_MINUTE
    await resetLimits()
    const dflt = await burst(301)
    ok(dflt.served === 300 && dflt.last.status === 429 && dflt.last.json.error.code === 'busy' && Number(dflt.last.headers.get('retry-after')) >= 1,
      `unset: 300 pulls a minute per key, the 301st → 429 busy + Retry-After (${dflt.served}, ${dflt.last.headers.get('retry-after')})`)
    ok((await call('purged', '/api/catalog/v1/purged?after=999999999', { key: 'pull2' })).status === 200, 'the other pull key keeps its own budget')
    process.env.CATALOG_PULL_LIMIT_PER_MINUTE = '3'
    await resetLimits()
    const three = await burst(4)
    ok(three.served === 3 && three.last.status === 429 && three.last.json.error.code === 'busy', `set to 3: the 4th pull of the minute → 429 busy (${three.served})`)
    process.env.CATALOG_PULL_LIMIT_PER_MINUTE = '0'
    await resetLimits()
    const none = await burst(310)
    ok(none.served === 310 && (await scanKeys('rl:catalog-pull:*')).length === 0, `set to 0: no per-minute limit, 310 pulls served, no counter written (${none.served})`)
    delete process.env.CATALOG_PULL_LIMIT_PER_MINUTE
    const failedAuth = await call('purged', '/api/catalog/v1/purged', { unsigned: true })
    ok(failedAuth.status === 401, 'an unsigned request is answered 401 before the limit (no limiter on auth failures)')
    await resetLimits()
    const m = await call('feed', '/api/catalog/v1/feed?after=1&after=2')
    ok(m.status === 400 && m.json.error.code === 'malformed', 'a duplicate parameter → 400 malformed (after auth)')
    const m2 = await call('feed', '/api/catalog/v1/feed?after=0&limit=1001')
    ok(m2.status === 400 && m2.json.error.code === 'malformed', 'limit 1001 → 400 malformed')
  }

  // ── fixtures ─────────────────────────────────────────────────────────────────────────
  const n0 = await counter()
  await tx(async () => {
    await q(`INSERT INTO producers (id,name,country,status) VALUES ($1,'TI Producer One','AT','confirmed'),($2,'TI Producer Two',NULL,'provisional')`, [id('p1'), id('p2')])
    await q(`INSERT INTO wine_products (id,name,scope,status,abv,grapes,colour) VALUES ($1,'TI Wine','shared','confirmed',13.50,'{Riesling,Gruner}','white')`, [id('w1')])
    await q(`INSERT INTO product_producers (product_id,producer_id,role) VALUES ($1,$2,'lead'),($1,$3,'collaborator')`, [id('w1'), id('p2'), id('p1')])
    await q(`INSERT INTO wine_products (id,name,scope,status) VALUES ($1,'TI Owned','owned','provisional')`, [id('wo')])
    await q(`INSERT INTO product_producers (product_id,producer_id,role) VALUES ($1,$2,'lead')`, [id('wo'), id('p1')])
    await q(`INSERT INTO wine_vintages (id,product_id,year,status) VALUES ($1,$3,2019,'confirmed'),($2,$3,NULL,'confirmed')`, [id('y1'), id('y2'), id('w1')])
    await q(`INSERT INTO product_eans (ean,product_id) VALUES ($2,$1),($3,$1)`, [id('w1'), EANS[0], EANS[1]])
  }, '{"kind":"app","actor":"user"}')
  const [rep] = await tx(() => q<{ id: number }>(`INSERT INTO catalog_review_items (entity_type,entity_id,reason,abv) VALUES ('vintage',$1,'user-abv',12.5) RETURNING id`, [id('y1')]))
  await tx(() => q(`UPDATE producers SET status='linked', links_to=$2 WHERE id=$1`, [id('p2'), id('p1')]), '{"kind":"app","actor":"staff"}')
  await tx(() => q(`UPDATE wine_vintages SET abv = 12.0 WHERE id = $1`, [id('y1')]))
  const n1 = await counter()

  // ── § 4 ────────────────────────────────────────────────────────────────────────────
  console.log('§ 4 the feed')
  {
    const r = await call('feed', `/api/catalog/v1/feed?after=${n0}`)
    const mine = (r.json?.entries ?? []) as Json[]
    const sig = mine.map(e => `${e.type}:${e.op}`).join(' ')
    ok(r.status === 200 && r.json.upTo === n1 && mine.length === n1 - n0, `entries above the cursor up to the counter (${n0} → ${n1}, ${mine.length})`, r.json)
    ok(mine.every((e, i) => e.n === n0 + 1 + i), 'numbered in order, no gap here')
    ok(r.json.next === n1, '`next` = the last n')
    ok(r.json.contract === 'v1' && /^fold1:/.test(r.json.foldIdentity) && /^[0-9a-f]{64}$/.test(r.json.schemaFingerprint) && /^gen1:[0-9a-f]{32}$/.test(r.json.generation),
      'every pull answer carries the four handshake values')
    const w = mine.find(e => e.type === 'wine' && e.id === id('w1'))
    ok(w && w.op === 'create' && JSON.stringify(w.origin) === '{"kind":"app","actor":"user"}', `the wine's create, origin app/user (${JSON.stringify(w?.origin)})`)
    ok(w?.state?.abv === 13.5 && JSON.stringify(w.state.grapes) === '["Riesling","Gruner"]' && JSON.stringify(w.state.producers.map((p: Json) => p.id)) === JSON.stringify([id('p1'), id('p2')].sort()) && JSON.stringify(w.state.eans) === JSON.stringify(EANS),
      `the wine's current state: abv a number, grapes as stored, sets sorted (${JSON.stringify(w?.state?.producers)})`)
    ok(!mine.some(e => e.id === id('wo')), 'an owned wine is never on the feed')
    const merge = mine.find(e => e.type === 'producer' && e.id === id('p2') && e.op === 'merge')
    ok(merge && JSON.stringify(merge.origin) === '{"kind":"app","actor":"staff"}' && merge.state.status === 'merged' && merge.state.linksTo === id('p1'), 'a merge: op merge, origin app/staff, state merged with linksTo')
    const report = mine.find(e => e.type === 'report')
    ok(report && report.id === rep.id && typeof report.id === 'number' && report.op === 'open' && JSON.stringify(report.origin) === '{"kind":"other"}', `a report: a number id, op open, origin other (${JSON.stringify(report)?.slice(0, 120)})`)
    const close = mine.find(e => e.type === 'report' && e.op === 'close')
    ok(close && close.state.resolution === 'value-set' && close.state.resolvedAt !== null && close.state.year === id('y1') && close.state.abv === 12.5, 'the derived close: the report state closed value-set, its reported value kept')
    const y1 = mine.filter(e => e.type === 'year' && e.id === id('y1'))
    ok(y1.length >= 2 && y1.every(e => e.state.abv === 12 && e.state.lastChange === Math.max(...y1.map(x => x.n))), 'two entries of one year both carry its CURRENT state and its latest lastChange')
    ok(sig.includes('producer:create') && sig.includes('year:create') && sig.includes('year:update'), `kinds seen: ${sig}`)
    const paged: Json[] = []
    let after = n0
    for (let i = 0; i < 20; i++) {
      const p = await call('feed', `/api/catalog/v1/feed?after=${after}&limit=3`)
      paged.push(...p.json.entries)
      if (!p.json.entries.length) { ok(p.json.next === n1, 'an empty page: `next` = upTo'); break }
      after = p.json.next
    }
    ok(JSON.stringify(paged.map(e => e.n)) === JSON.stringify(mine.map(e => e.n)), 'paging by `next` with limit 3 returns the same entries')
    const ahead = await call('feed', `/api/catalog/v1/feed?after=${n1 + 1000}`)
    ok(ahead.status === 200 && ahead.json.entries.length === 0 && ahead.json.next === n1, 'a cursor past the counter: no entries, `next` = upTo')
    // Retention (plan § 8): after < pruned_below → 410; after = pruned_below is served.
    await q(`UPDATE catalog_feed_counter SET pruned_below = $1 WHERE one`, [n0 + 1])
    try {
      const gone = await call('feed', `/api/catalog/v1/feed?after=${n0}`)
      const edge = await call('feed', `/api/catalog/v1/feed?after=${n0 + 1}`)
      ok(gone.status === 410 && gone.json.error.code === 'cursor_expired', 'after < pruned_below → 410 cursor_expired')
      ok(edge.status === 200 && edge.json.entries[0]?.n === n0 + 2, 'after = pruned_below is served (the boundary is kept)')
    } finally { await q(`UPDATE catalog_feed_counter SET pruned_below = 0 WHERE one`) }
  }

  // ── § 5 ────────────────────────────────────────────────────────────────────────────
  console.log('§ 5 entities')
  {
    const r = await call('entities', `/api/catalog/v1/entities?type=wine&ids=${id('w1')},${id('wo')},${id('zz')}`)
    ok(r.status === 200 && r.json.entities.length === 1 && r.json.entities[0].id === id('w1') && JSON.stringify(r.json.missing) === JSON.stringify([id('wo'), id('zz')]),
      'ids: the shared wine; the owned and the unknown id are `missing`', r.json)
    ok(typeof r.json.upTo === 'number' && r.json.type === 'wine', 'the answer names its type and carries upTo')
    const enc = await call('entities', `/api/catalog/v1/entities?type=year&ids=${id('y1')}%2C${id('y2')}`)
    ok(enc.status === 200 && enc.json.entities.length === 2 && enc.json.entities.some((y: Json) => y.year === null && y.wine === id('w1')), 'ids sent as %2C decode; a non-vintage year has year null')
    const same500 = await call('entities', `/api/catalog/v1/entities?type=wine&ids=${Array(500).fill(id('w1')).join(',')}`)
    ok(same500.status === 200 && same500.json.entities.length === 1, '500 ids, all the same: one entity')
    const rr = await call('entities', `/api/catalog/v1/entities?type=report&ids=${rep.id},999999999`)
    ok(rr.status === 200 && rr.json.entities[0]?.id === rep.id && JSON.stringify(rr.json.missing) === '[999999999]', 'reports by number; a missing number comes back as a number')
    const pages: string[] = []
    let after: string | null = null
    await resetLimits()
    for (let i = 0; i < 200; i++) {
      const p: Res = await call('entities', `/api/catalog/v1/entities?type=producer&partition=t&limit=7${after ? `&after=${after}` : ''}`)
      if (p.status !== 200) { ok(false, `a partition page answers 200 (${p.status})`, p.json); break }
      pages.push(...p.json.entities.map((e: Json) => e.id))
      if (p.json.next === null) break
      after = p.json.next
    }
    const want = (await q<{ id: string }>(`SELECT id FROM producers WHERE left(id,1) = 't' ORDER BY id`)).map(r => r.id)
    ok(JSON.stringify(pages) === JSON.stringify(want) && pages.includes(id('p1')), `partition t paged by 7 = every producer starting with t, in primary-key order (${pages.length})`)
    const reports = await call('entities', `/api/catalog/v1/entities?type=report&limit=1000`)
    ok(reports.status === 200 && reports.json.entities.every((e: Json, i: number, a: Json[]) => i === 0 || a[i - 1].id < e.id), 'reports page in numeric order')
    for (const [t, why] of [
      [`type=wine&ids=${id('w1')}&limit=5`, 'ids with limit'], ['type=vintage', 'an unknown type'], ['ids=x', 'no type'],
      [`type=wine&ids=short`, 'a malformed id'], [`type=report&ids=${id('w1')}`, 'a text id for reports'], ['type=wine&partition=ab', 'a two-character partition'],
      [`type=wine&ids=${Array.from({ length: 501 }, (_, i) => id(`x${i}`)).join(',')}`, '501 ids'], [`type=wine&ids=${Array(501).fill(id('w1')).join(',')}`, '501 ids, all the same (counted as sent)'], ['type=wine&after=a%00b', 'an after with a NUL'], [`type=wine&after=${'x'.repeat(22)}`, 'an after longer than an id'],
      ['type=report&ids=2147483648', 'a report number past 2^31-1 (ids)'], ['type=report&after=9999999999', 'a report number past 2^31-1 (after)'],
    ]) {
      const m = await call('entities', `/api/catalog/v1/entities?${t}`)
      ok(m.status === 400 && m.json.error.code === 'malformed', `${why} → 400 malformed`)
    }
    // `after` and `partition` are the server's own values (a page's `next`, a digest part): any
    // id the database can hold, a hand-written one with a period included, is accepted.
    for (const t of ['type=wine&after=no.pe', 'type=producer&partition=.', 'type=report&after=2147483647']) {
      ok((await call('entities', `/api/catalog/v1/entities?${t}`)).status === 200, `${t} → 200 (a stored id shape is resumable)`)
    }
  }

  // ── § 6 ────────────────────────────────────────────────────────────────────────────
  console.log('§ 6 the digest')
  {
    const sql = await import('../../lib/catalogApi/sql.ts')
    await A.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
    await A.query(`SET LOCAL search_path = ''`)
    const direct = (await A.query(sql.splitAppendix(sql.APPENDIX_B_WD1).query)).rows
    await A.query('COMMIT')
    const t0 = Date.now()
    const r = await call('digest', '/api/catalog/v1/digest')
    const ms = Date.now() - t0
    ok(r.status === 200 && r.json.version === 'wd1' && JSON.stringify(r.json.rows) === JSON.stringify(direct.map(x => ({ tbl: x.tbl, part: x.part, n: Number(x.n), digest: x.digest }))),
      `/digest = appendix B run directly (${r.json?.rows?.length} rows, ${ms} ms in-process on this DB)`)
    ok(['producers', 'wine_products', 'wine_vintages', 'product_producers', 'product_eans'].every(t => r.json.rows.some((x: Json) => x.tbl === t && x.part === '*')), 'every table has its * row')
    ok(r.json.upTo === await counter(), 'the digest carries upTo')
    // Pull reads share the app's pool: at most 2 at once per instance, one of them a digest
    // (the slots are held here by hand: the reads themselves are too fast to overlap).
    // While an import request is in flight: one pull read at a time, no digest (interpretation 33).
    // The same with the per-minute limit on (the default) and off (0): the slots never depend on it.
    for (const limit of [undefined, '0']) {
      if (limit === undefined) delete process.env.CATALOG_PULL_LIMIT_PER_MINUTE; else process.env.CATALOG_PULL_LIMIT_PER_MINUTE = limit
      const at = `(limit ${limit ?? 'unset'})`
      {
        const IB = Symbol.for('verre.catalogApi.importBodies')
        const G = globalThis as unknown as Record<symbol, { n: number }>
        G[IB] ??= { n: 0 }
        G[IB].n++
        try {
          const dg = await call('digest', '/api/catalog/v1/digest')
          const hsr = await call('handshake', '/api/catalog/v1/handshake')
          ok(dg.status === 429 && dg.json.error.code === 'busy' && hsr.status === 200, `an import in flight: a digest → 429 busy, a single read still answers ${at}`, [dg.status, hsr.status])
        } finally { G[IB].n-- }
      }
      const slots = (globalThis as unknown as Record<symbol, { reads: number; digest: boolean }>)[Symbol.for('verre.catalogApi.pullSlots')]
      slots.digest = true; slots.reads = 1
      const second = await call('digest', '/api/catalog/v1/digest')
      const other = await call('handshake', '/api/catalog/v1/handshake')
      slots.reads = 2
      const third = await call('handshake', '/api/catalog/v1/handshake')
      slots.digest = false; slots.reads = 0
      ok(second.status === 429 && second.json.error.code === 'busy' && Number(second.headers.get('retry-after')) >= 1, `a digest while one runs → 429 busy + Retry-After ${at}`)
      ok(other.status === 200, `… while another read still gets the second slot ${at}`)
      ok(third.status === 429 && third.json.error.code === 'busy', `a third read while two run → 429 busy ${at}`)
      ok((await call('handshake', '/api/catalog/v1/handshake')).status === 200 && slots.reads === 0 && !slots.digest, `the slots are given back after every read ${at}`)
    }
    delete process.env.CATALOG_PULL_LIMIT_PER_MINUTE
  }

  // ── § 7 ────────────────────────────────────────────────────────────────────────────
  console.log('§ 7 purged')
  {
    const before = await counter()
    await tx(async () => {
      // The years by hand: their alcohol report goes with them (the year DELETE trigger), never
      // deleted here; only the other review items are.
      await q(`DELETE FROM wine_vintages WHERE id = ANY($1)`, [[id('y1'), id('y2')]])
      await q(`DELETE FROM catalog_review_items WHERE entity_id = ANY($1) AND reason <> 'user-abv'`, [[id('y1'), id('y2')]])
      await q(`DELETE FROM product_eans WHERE product_id = $1`, [id('w1')])
      await q(`DELETE FROM wine_products WHERE id = ANY($1)`, [[id('w1'), id('wo')]])
      await q(`DELETE FROM producers WHERE id = ANY($1)`, [[id('p2'), id('p1')]])
    })
    const all = await call('purged', '/api/catalog/v1/purged')
    const mine = all.json.purged.filter((p: Json) => String(p.id).startsWith(`ti${RUN}`) || p.id === rep.id)
    ok(all.status === 200 && mine.length === 6 && mine.every((p: Json) => p.n > before), `every id purged here, with its delete's number (${mine.map((p: Json) => `${p.type}`).join(',')})`)
    ok(mine.some((p: Json) => p.type === 'report' && p.id === rep.id) && !mine.some((p: Json) => p.id === id('wo')), 'the report by number (deleted with its year); the owned wine never')
    const gone = await call('entities', `/api/catalog/v1/entities?type=report&ids=${rep.id}`)
    ok(gone.status === 200 && gone.json.entities.length === 0 && JSON.stringify(gone.json.missing) === JSON.stringify([rep.id]), '… and no longer an entity on the pull', gone.json)
    const later = await call('purged', `/api/catalog/v1/purged?after=${before}`)
    ok(later.json.purged.length === mine.length && later.json.purged.every((p: Json) => p.n > before), '`after` keeps only numbers above it')
    const feed = await call('feed', `/api/catalog/v1/feed?after=${before}`)
    ok(feed.json.entries.length >= 6 && feed.json.entries.filter((e: Json) => e.op === 'delete').every((e: Json) => e.state === null), 'a delete on the feed carries state null')
  }

  // ── import helpers ────────────────────────────────────────────────────────────────────
  const OPS = ['upsert', 'merge', 'unmerge', 'retire', 'unretire', 'close'] as const
  const hs = (await call('handshake', '/api/catalog/v1/handshake')).json
  const expectedOf = (batches: Json[][]) => {
    const ops = Object.fromEntries(OPS.map(o => [o, 0])) as Record<string, number>
    for (const b of batches) for (const r of b) ops[r.op]++
    return { batches: batches.length, rows: batches.reduce((a, b) => a + b.length, 0), ops }
  }
  const openBody = (sid: string, expected: Json, over: Json = {}) =>
    JSON.stringify({ session: sid, contract: 'v1', foldIdentity: hs.foldIdentity, schemaFingerprint: hs.schemaFingerprint, generation: hs.generation, dryRun: false, large: false, expected, ...over })
  const SESS = '/api/catalog/v1/import/sessions'
  const open = (body: string, key: Key = 'import') => call('open', SESS, { method: 'POST', body, key })
  const put = (sid: string, n: number | string, rows: Json[] | string, key: Key = 'import') =>
    call('batch', `${SESS}/${sid}/batches/${n}`, { method: 'PUT', body: typeof rows === 'string' ? rows : JSON.stringify({ rows }).replace(/"@num:([^"]+)"/g, '$1'), key })
  const getAck = (sid: string, n: number, key: Key = 'import') => call('batch', `${SESS}/${sid}/batches/${n}`, { key })
  const fin = (sid: string, expected: Json, key: Key = 'import') => call('finalize', `${SESS}/${sid}/finalize`, { method: 'POST', body: JSON.stringify({ expected }), key })
  const abandon = (sid: string, body = '', key: Key = 'import') => call('abandon', `${SESS}/${sid}/abandon`, { method: 'POST', body, key })
  let sidN = 0
  const sid = (tag: string) => `s.${RUN}-${tag}-${++sidN}`
  // One real session start to finish: every batch PUT, then finalize. Returns the ACKs.
  async function deliver(batches: Json[][], opts: { dryRun?: boolean; key?: Key } = {}): Promise<{ sid: string; acks: Res[]; fin: Res }> {
    const s = sid('d')
    const expected = expectedOf(batches)
    const o = await open(openBody(s, expected, { dryRun: opts.dryRun ?? false }), opts.key)
    if (o.status !== 200) throw new Error(`open ${o.status} ${JSON.stringify(o.json)}`)
    const acks: Res[] = []
    for (const [i, b] of batches.entries()) acks.push(await put(s, i + 1, b, opts.key))
    return { sid: s, acks, fin: await fin(s, expected, opts.key) }
  }
  const lastOf = async (type: string, eid: string) => Number((await q(`SELECT n FROM catalog_entity_last WHERE entity_type = $1 AND entity_id = $2`, [type, eid]))[0]?.n ?? 0)
  // Any real session a failed earlier run left open would make every open here session_busy.
  await q(`UPDATE catalog_import_sessions SET state = 'abandoned', close_action = 'abandon', close_sha = repeat('0', 64), closed_at = now(), result = '{}' WHERE state = 'open' AND NOT dry_run`)

  // ── § 8 ────────────────────────────────────────────────────────────────────────────
  console.log('§ 8 import sessions: precedence, replays, conflicts')
  {
    const s = sid('a')
    const one = [{ op: 'upsert', type: 'producer', id: id('ip1'), seen: null, name: 'TI Import One' }]
    const expected = expectedOf([one, one])
    const body = openBody(s, expected)
    const pullKey = await open(body, 'pull')
    ok(pullKey.status === 403 && pullKey.json.error.code === 'key_scope', 'a pull key → 403 key_scope')
    const dryReal = await open(body, 'dry')
    ok(dryReal.status === 403 && dryReal.json.error.code === 'key_scope', 'an import-dry key opening a REAL session → 403 key_scope')
    for (const [b, why] of [
      [JSON.stringify({ ...JSON.parse(body), extra: 1 }), 'an unknown field'],
      [JSON.stringify({ ...JSON.parse(body), session: 'bad id!' }), 'a bad session id'],
      [JSON.stringify({ ...JSON.parse(body), expected: { ...expected, rows: 3 } }), 'ops not adding up to rows'],
      [JSON.stringify({ ...JSON.parse(body), expected: { batches: 1, rows: 0, ops: { upsert: 0 } } }), 'an op count missing'],
      [body.replace('"dryRun":false', '"dryRun":false,"dryRun":false'), 'a duplicate key'],
      [JSON.stringify({ ...JSON.parse(body), generation: undefined }), 'the generation missing (a required pin)'],
      ['not json', 'not JSON'],
    ] as const) {
      const r = await open(b)
      ok(r.status === 400 && r.json.error.code === 'malformed', `open: ${why} → 400 malformed`)
    }
    const wrongPin = await open(openBody(s, expected, { schemaFingerprint: '0'.repeat(64) }))
    ok(wrongPin.status === 409 && wrongPin.json.error.code === 'handshake_mismatch' && wrongPin.json.error.live?.schemaFingerprint === hs.schemaFingerprint,
      'open with another fingerprint → 409 handshake_mismatch carrying the live values')
    const wrongGen = await open(openBody(s, expected, { generation: 'gen1:' + '0'.repeat(32) }))
    ok(wrongGen.status === 409 && wrongGen.json.error.code === 'handshake_mismatch' && wrongGen.json.error.live?.generation === hs.generation,
      'open with another generation → 409 handshake_mismatch carrying the live generation')
    const wrongContract = await open(openBody(s, expected, { contract: 'v2' }))
    ok(wrongContract.status === 409 && wrongContract.json.error.code === 'handshake_mismatch', 'contract v2 → handshake_mismatch')
    const o = await open(body)
    ok(o.status === 200 && o.json.session === s && o.json.state === 'open' && o.json.schemaFingerprint === hs.schemaFingerprint && o.json.generation === hs.generation && o.json.dryRun === false,
      'open → 200, state open, the pins', o.json)
    const again = await open(body)
    ok(again.status === 200 && JSON.stringify(again.json) === JSON.stringify(o.json), 'the exact same open again → the same session')
    const other = await open(openBody(s, expectedOf([one])))
    ok(other.status === 409 && other.json.error.code === 'session_conflict', 'the same id with another body → 409 session_conflict')
    const busy = await open(openBody(sid('b'), expected))
    ok(busy.status === 409 && busy.json.error.code === 'session_busy', 'a second REAL session while one is open → 409 session_busy')
    const drySid = sid('dry')
    const dry = await open(openBody(drySid, expected, { dryRun: true }), 'dry')
    ok(dry.status === 200 && dry.json.dryRun === true, 'a dry-run session opens alongside (an import-dry key)')
    const large = await open(openBody(sid('l'), { batches: 11, rows: 10001, ops: { upsert: 10001, merge: 0, unmerge: 0, retire: 0, unretire: 0, close: 0 } }, { dryRun: true }), 'dry')
    ok(large.status === 409 && large.json.error.code === 'large_undeclared', '10,001 rows without large → 409 large_undeclared')
    const largeOk = await open(openBody(sid('l'), { batches: 11, rows: 10001, ops: { upsert: 10001, merge: 0, unmerge: 0, retire: 0, unretire: 0, close: 0 } }, { dryRun: true, large: true }), 'dry')
    ok(largeOk.status === 200, '… and with large: true it opens')
    // Any string is a handshake value: a long one that differs is a mismatch, never malformed.
    const longPins = await open(openBody(sid('lp'), expected, { dryRun: true, schemaFingerprint: 'f'.repeat(500) }), 'dry')
    ok(longPins.status === 409 && longPins.json.error.code === 'handshake_mismatch' && longPins.json.error.live?.schemaFingerprint === hs.schemaFingerprint, 'a 500-character fingerprint → 409 handshake_mismatch with the live values')
    const g20 = await getAck(s, '12345678901234567890' as unknown as number)
    ok(g20.status === 404 && g20.json.error.code === 'batch_unrecorded', 'GET of a 20-digit batch number → 404 batch_unrecorded (never sealed)')
    const reservedId = sid('r')
    await q(`INSERT INTO catalog_import_reserved_ids (id, reason) VALUES ($1, 'test')`, [reservedId])
    const reserved = await open(openBody(reservedId, expected, { dryRun: true }), 'dry')
    ok(reserved.status === 409 && reserved.json.error.code === 'session_conflict', 'a reserved id → 409 session_conflict')
    // Scope before anything recorded is disclosed (contract § 3): a dry key opening the id of
    // a REAL session learns nothing about it.
    const dryOnRealId = await open(openBody(s, expected, { dryRun: true }), 'dry')
    ok(dryOnRealId.status === 403 && dryOnRealId.json.error.code === 'key_scope', 'an import-dry key opening the id of an existing REAL session → 403 key_scope (not session_conflict)')

    // Batches
    const unknown = await put(sid('none'), 1, one)
    ok(unknown.status === 404 && unknown.json.error.code === 'session_unknown', 'PUT on an unknown session → 404 session_unknown')
    const dryOnReal = await put(s, 1, one, 'dry')
    ok(dryOnReal.status === 403 && dryOnReal.json.error.code === 'key_scope', 'an import-dry key on a real session → 403 key_scope')
    for (const [n, code, why] of [[0, 'batch_number', 'batch 0'], [3, 'batch_number', 'batch 3 of 2'], ['12345678901234567890', 'batch_number', 'a 20-digit number (out of range, not malformed)'],
      ['01', 'malformed', 'a leading zero'], ['x', 'malformed', 'not a number']] as const) {
      const r = await put(s, n, one)
      ok(r.status === 400 && r.json.error.code === code, `${why} → 400 ${code}`)
    }
    const noOp = await put(s, 1, '{"rows":[{"type":"producer"}]}')
    ok(noOp.status === 400 && noOp.json.error.code === 'malformed', 'a row without op → 400 malformed (before counting)')
    const tooMany = await put(s, 1, Array.from({ length: 1001 }, () => one[0]))
    ok(tooMany.status === 413 && tooMany.json.error.code === 'batch_too_large', '1,001 rows → 413 batch_too_large')
    const over = await put(s, 1, [...one, ...one, ...one])
    ok(over.status === 409 && over.json.error.code === 'over_declared', 'more rows than declared → 409 over_declared, nothing sealed')
    const a1 = await put(s, 1, one)
    const lc = await lastOf('producer', id('ip1'))
    ok(a1.status === 200 && a1.json.outcome === 'applied' && a1.json.rows[0].lastChange === lc && lc > 0 && a1.json.bodySha256 === sha256Hex(JSON.stringify({ rows: one })),
      `batch 1 → applied, the row's lastChange = its feed number (${lc})`, a1.json)
    const replay = await put(s, 1, one)
    ok(replay.status === 200 && JSON.stringify(replay.json) === JSON.stringify(a1.json), 'the same batch again → the stored ACK')
    const conflict = await put(s, 1, [{ ...one[0], name: 'Other' }])
    ok(conflict.status === 409 && conflict.json.error.code === 'batch_conflict', 'batch 1 with another body → 409 batch_conflict')
    const g = await getAck(s, 1)
    ok(g.status === 200 && JSON.stringify(g.json) === JSON.stringify(a1.json), 'GET batch 1 → the stored ACK')
    const g2 = await getAck(s, 2)
    ok(g2.status === 404 && g2.json.error.code === 'batch_unrecorded', 'GET of an unsealed number → 404 batch_unrecorded')
    // The second row repeats the create: refused `exists`, and the refused ACK is final too.
    const a2 = await put(s, 2, one)
    ok(a2.status === 200 && a2.json.outcome === 'refused' && a2.json.errors[0].code === 'exists' && a2.json.errors[0].class === 'stale',
      'batch 2 (a create of what batch 1 created) → a refused ACK, `exists`', a2.json)
    const feedBefore = await counter()
    ok(JSON.stringify((await put(s, 2, one)).json) === JSON.stringify(a2.json) && await counter() === feedBefore, 'the refused ACK is final: replayed, nothing applied')
    // Expired ACK (retention): GET and a replay → 410; another body → batch_conflict.
    await q(`UPDATE catalog_import_batches SET ack_expires_at = now() - interval '1 second' WHERE session_id = $1 AND n = 2`, [s])
    ok((await getAck(s, 2)).json?.error?.code === 'ack_expired' && (await put(s, 2, one)).status === 410, 'past retention: GET and the same body → 410 ack_expired')
    ok((await put(s, 2, [{ ...one[0], name: 'Changed' }])).json?.error?.code === 'batch_conflict', '… another body on that expired slot → batch_conflict')
    const f = await fin(s, expected)
    ok(f.status === 200 && f.json.state === 'closed' && JSON.stringify(f.json.batches.applied) === '[1]' && JSON.stringify(f.json.batches.refused) === '[2]',
      'finalize → closed, the summary names applied 1 and refused 2', f.json)
    const fAgain = await fin(s, expected)
    ok(fAgain.status === 200 && JSON.stringify(fAgain.json) === JSON.stringify(f.json), 'the same finalize again → the same result')
    // Text a refused row echoes (its type, its id, an unknown field's name) carrying a NUL or a
    // lone surrogate is still SEALED (jsonb takes neither): a refused ACK, replayable, never a
    // 500 with no receipt.
    const nulType = await put(drySid, 1, '{"rows":[{"op":"upsert","type":"pro\\u0000ducer","id":"x\\u0000","seen":null}]}', 'dry')
    ok(nulType.status === 200 && nulType.json.outcome === 'dry-run-refused' && nulType.json.errors[0].code === 'field_invalid' && nulType.json.errors[0].field === 'type',
      'a type with a NUL → a sealed refusal (field_invalid type), not a 500', nulType.json)
    const nulId = await put(drySid, 2, `{"rows":[{"op":"upsert","type":"producer","id":"a\\u0000b","seen":null,"name":"N","k\\u0000${'é'.repeat(61)}\\ud83c\\udf77x":1}]}`, 'dry')
    ok(nulId.status === 200 && nulId.json.outcome === 'dry-run-refused' && nulId.json.errors.some((e: Json) => e.field === 'id') && nulId.json.errors.some((e: Json) => e.code === 'field_unknown'),
      'an id with a NUL and an unknown field whose name has a NUL and a pair cut at 64 → a sealed refusal', nulId.json)
    ok(JSON.stringify((await getAck(drySid, 2, 'dry')).json) === JSON.stringify(nulId.json), '… and GET answers that stored refusal')
    const closedPut = await put(s, 2, [{ ...one[0], name: 'Late' }])
    ok(closedPut.status === 409 && closedPut.json.error.code === 'batch_conflict', 'a closed session: a sealed number with another body → batch_conflict (recorded first)')
    ok((await put(s, 1, one)).json.outcome === 'applied', 'a closed session still answers a recorded batch')
    const reopen = await open(body)
    ok(reopen.status === 200 && reopen.json.state === 'closed', 'the open retried after the close → the session, state closed')
    process.env.CATALOG_IMPORT_HOLD = '1'
    try {
      ok((await open(body)).status === 200 && (await fin(s, expected)).status === 200 && (await getAck(s, 1)).status === 200,
        'under the hold, what is recorded still answers: the open, the finalize, a stored ACK')
    } finally { delete process.env.CATALOG_IMPORT_HOLD }
    ok((await getAck(s, 1, 'dry')).json?.error?.code === 'key_scope', 'GET with an import-dry key on a real session → 403 key_scope')
    ok((await getAck(sid('none'), 1)).json?.error?.code === 'session_unknown', 'GET on an unknown session → 404 session_unknown')
    const cross = await call('open', SESS, { method: 'POST', body, key: 'import', origin: 'https://elsewhere.example' })
    ok(cross.status === 401 && cross.json.error.code === 'auth_invalid', 'a cross-site Origin on a write route → 401 auth_invalid (the same-origin guard)')
    const same = await call('open', SESS, { method: 'POST', body, key: 'import', origin: `https://${HOST}` })
    ok(same.status === 200, 'a same-origin Origin passes the guard')
    // Concurrent identical opens: exactly one session, every answer the session or busy.
    const c = sid('c')
    const cb = openBody(c, expectedOf([one]))
    const both = await Promise.all([open(cb), open(cb), open(cb)])
    const rows = await q(`SELECT count(*)::int AS n FROM catalog_import_sessions WHERE id = $1`, [c])
    ok(rows[0].n === 1 && both.every(r => r.status === 200 || (r.status === 429 && r.json.error.code === 'busy')) && both.some(r => r.status === 200),
      `three identical opens at once → one session; answers ${both.map(r => r.status).join(',')}`)
    ok((await abandon(c)).json.state === 'abandoned', 'abandon it')
    ok((await abandon(drySid, '', 'dry')).json.state === 'abandoned', 'an import-dry key abandons its dry session')
  }

  // ── § 9 ────────────────────────────────────────────────────────────────────────────
  console.log('§ 9 admission, the gate, the hold, moved pins')
  {
    const row = (name: string) => [{ op: 'upsert', type: 'producer', id: id('ip9'), seen: null, name }]
    const s = sid('g')
    const expected = expectedOf([row('a'), row('a')])
    ok((await open(openBody(s, expected))).status === 200, 'open')
    const rid = sid('r9')
    await q(`INSERT INTO catalog_import_reserved_ids (id, reason) VALUES ($1, 'test')`, [rid])
    // Admission held by someone else: 429 busy at once, nothing sealed.
    await A.query('BEGIN')
    await A.query('SELECT pg_advisory_xact_lock(1986224500, 2)')
    let t0 = Date.now()
    const held = await put(s, 1, row('TI Gate'))
    const heldMs = Date.now() - t0
    const heldFin = await fin(s, expected)
    const heldOpen = await open(openBody(sid('x'), expected, { dryRun: true }), 'dry')
    // Contract § 3: the handshake comes before the one-at-a-time lock.
    const heldBadPins = await open(openBody(sid('x2'), expected, { dryRun: true, schemaFingerprint: '0'.repeat(64) }), 'dry')
    const heldReserved = await open(openBody(rid, expected, { dryRun: true }), 'dry')
    await A.query('ROLLBACK')
    ok(heldBadPins.status === 409 && heldBadPins.json.error.code === 'handshake_mismatch', 'an open with other pins under a held admission → 409 handshake_mismatch (not busy)')
    ok(heldReserved.status === 409 && heldReserved.json.error.code === 'session_conflict', 'a reserved id under a held admission → 409 session_conflict (not busy)')
    ok(held.status === 429 && held.json.error.code === 'busy' && held.headers.get('retry-after') === '2' && heldMs < 2000,
      `admission held → 429 busy + Retry-After 2, at once (${heldMs} ms)`)
    ok(heldFin.status === 429 && heldOpen.status === 429, 'finalize and open under a held admission → 429 busy')
    ok((await getAck(s, 1)).status === 404, '… and nothing was sealed')
    // The gate held SHARED by an app transaction for longer than the bound: the batch's
    // exclusive wait ends at about 3 s → 429 busy, no receipt.
    await A.query('BEGIN')
    await A.query('SELECT pg_advisory_xact_lock_shared(1986224500, 1)')
    t0 = Date.now()
    const gated = await put(s, 1, row('TI Gate'))
    const gatedMs = Date.now() - t0
    await A.query('ROLLBACK')
    ok(gated.status === 429 && gated.json.error.code === 'busy' && gatedMs >= 2500 && gatedMs < 6000,
      `the gate held by an app write → the batch waits ~3 s, then 429 busy (${gatedMs} ms)`)
    ok((await getAck(s, 1)).status === 404, '… and nothing was sealed')
    // The hold: new batches and finalizes refused with the live values; a recorded retry still answers.
    const a1 = await put(s, 1, row('TI Gate'))
    ok(a1.json.outcome === 'applied', 'once free: applied')
    process.env.CATALOG_IMPORT_HOLD = '1'
    try {
      const h = await put(s, 2, row('TI Gate'))
      ok(h.status === 409 && h.json.error.code === 'handshake_mismatch' && h.json.error.live?.foldIdentity === hs.foldIdentity, 'under the hold: a new batch → handshake_mismatch with the live values')
      ok((await fin(s, expected)).json?.error?.code === 'handshake_mismatch', 'under the hold: finalize → handshake_mismatch')
      ok((await open(openBody(sid('h'), expected, { dryRun: true }), 'dry')).json?.error?.code === 'handshake_mismatch', 'under the hold: open → handshake_mismatch')
      ok((await put(s, 1, row('TI Gate'))).json.outcome === 'applied', 'under the hold: a recorded batch still answers')
    } finally { delete process.env.CATALOG_IMPORT_HOLD }
    // The decisive check (contract § 3): the fingerprint moves AFTER the early check and before
    // the one-at-a-time lock (a migration committing in between) → refused, nothing recorded.
    {
      const PRE = Symbol.for('verre.catalogImport.afterPreflight')
      const G = globalThis as unknown as Record<symbol, (() => Promise<void>) | undefined>
      let moved: string | null = null
      const moveSf1 = async <T,>(req: () => Promise<T>): Promise<T> => {
        G[PRE] = async () => {
          delete G[PRE]
          await A.query(`ALTER TABLE producers ADD CONSTRAINT zz_sf1_probe CHECK (true) NOT VALID`)
          moved = (await withReadOnly(readHandshake, { repeatableRead: false, timeoutMs: 10000 })).schemaFingerprint
        }
        try { return await req() } finally { delete G[PRE]; await A.query(`ALTER TABLE producers DROP CONSTRAINT IF EXISTS zz_sf1_probe`) }
      }
      const pb = await moveSf1(() => put(s, 2, row('TI Gate')))
      ok(moved !== null && moved !== hs.schemaFingerprint, 'the probe moves sf1')
      ok(pb.status === 409 && pb.json.error.code === 'handshake_mismatch' && pb.json.error.live?.schemaFingerprint === moved, 'a batch: sf1 moved between the early check and admission → 409 with the live values')
      ok((await getAck(s, 2)).status === 404, '… nothing sealed')
      const pf = await moveSf1(() => fin(s, expected))
      ok(pf.status === 409 && pf.json.error.code === 'handshake_mismatch', 'a finalize: the same → 409 handshake_mismatch')
      ok((await q(`SELECT state FROM catalog_import_sessions WHERE id = $1`, [s]))[0].state === 'open', '… the session still open')
      const fresh = sid('pre')
      const po = await moveSf1(() => open(openBody(fresh, expected, { dryRun: true }), 'dry'))
      ok(po.status === 409 && po.json.error.code === 'handshake_mismatch', 'an open: the same → 409 handshake_mismatch')
      ok((await q(`SELECT count(*)::int AS n FROM catalog_import_sessions WHERE id = $1`, [fresh]))[0].n === 0, '… no session recorded')
      ok((await withReadOnly(readHandshake, { repeatableRead: false, timeoutMs: 10000 })).schemaFingerprint === hs.schemaFingerprint, 'the probe dropped: sf1 back')
    }
    // The pins moved under the session (a restore, a fingerprint-moving deploy).
    await q(`UPDATE catalog_import_sessions SET pin_fingerprint = repeat('0', 64) WHERE id = $1`, [s])
    const moved = await put(s, 2, [{ op: 'upsert', type: 'producer', id: id('ip9'), seen: a1.json.rows[0].lastChange, name: 'x' }])
    ok(moved.status === 409 && moved.json.error.code === 'handshake_mismatch', 'the session pins differ from the live values → handshake_mismatch')
    ok((await abandon(s)).json.state === 'abandoned', 'abandon works whatever the handshake says')
  }
  // The generation (amendment A1): the restore runbook's bump between an open and its next batch.
  // That session takes no further batch and no finalize, its recorded answers still answer, and a
  // new open must carry the new value.
  {
    const s = sid('gen')
    const one = (tag: string) => [{ op: 'upsert', type: 'producer', id: id(tag), seen: null, name: 'TI Gen' }]
    const expected = expectedOf([one('g1'), one('g2')])
    const body = openBody(s, expected)
    const o = await open(body)
    ok(o.status === 200 && o.json.generation === hs.generation, 'open → the generation pinned', o.json)
    ok((await put(s, 1, one('g1'))).json.outcome === 'applied', 'batch 1 applied')
    const before = hs.generation
    await A.query(`SELECT catalog_generation_bump('integration § 9')`)
    const live = (await call('handshake', '/api/catalog/v1/handshake')).json
    ok(/^gen1:[0-9a-f]{32}$/.test(live.generation) && live.generation !== before && live.schemaFingerprint === hs.schemaFingerprint && live.foldIdentity === hs.foldIdentity,
      'the bump: a new generation, the fingerprint and the fold unchanged')
    const b2 = await put(s, 2, one('g2'))
    ok(b2.status === 409 && b2.json.error.code === 'handshake_mismatch' && b2.json.error.live?.generation === live.generation,
      'a batch of a session opened before the bump → 409 handshake_mismatch with the live generation')
    ok((await getAck(s, 2)).status === 404, '… nothing sealed')
    const f = await fin(s, expected)
    ok(f.status === 409 && f.json.error.code === 'handshake_mismatch', 'its finalize → 409 handshake_mismatch')
    ok((await put(s, 1, one('g1'))).json.outcome === 'applied' && (await getAck(s, 1)).status === 200, 'its recorded batch still answers (an exact PUT, a GET)')
    const replay = await open(body)
    ok(replay.status === 200 && replay.json.generation === before, 'the exact open again → the recorded session with its old pin')
    const stale = await open(openBody(sid('gen'), expected, { dryRun: true }), 'dry')
    ok(stale.status === 409 && stale.json.error.code === 'handshake_mismatch' && stale.json.error.live?.generation === live.generation, 'a new open with the old generation → 409')
    Object.assign(hs, live)
    // The old-generation session still holds the one real-session slot: it can only be abandoned.
    const busy = await open(openBody(sid('gen'), expected))
    ok(busy.status === 409 && busy.json.error.code === 'session_busy', 'a new REAL open while the old-generation session is open → 409 session_busy')
    // 🔒 Abandon checks no pin and not the hold (interpretation 13): the sender abandons a session
    // left over from before a restore while the hold is still on.
    process.env.CATALOG_IMPORT_HOLD = '1'
    try {
      ok((await abandon(s)).json.state === 'abandoned', 'abandon works whatever the handshake says: an older generation, under the hold')
    } finally { delete process.env.CATALOG_IMPORT_HOLD }
    const real = sid('gen')
    const fresh = await open(openBody(real, expected))
    ok(fresh.status === 200 && fresh.json.generation === live.generation, '… after its abandon, a new real open with the new generation → 200')
    await abandon(real)
  }
  // A refusal found at batch end needs a second round: it runs with the gate given back (app
  // writes go on), admission still held (one batch at a time).
  {
    const ROUNDS = Symbol.for('verre.catalogImport.betweenRounds')
    const seen: { gate: boolean; admission: boolean }[] = []
    const G = globalThis as unknown as Record<symbol, (() => Promise<void>) | undefined>
    G[ROUNDS] = async () => {
      await A.query('BEGIN')
      const r = await A.query(`SELECT pg_try_advisory_xact_lock_shared(1986224500, 1) AS gate, pg_try_advisory_xact_lock(1986224500, 2) AS admission`)
      await A.query('ROLLBACK')
      seen.push(r.rows[0])
    }
    try {
      const e = ean13(9101)
      const rows = [
        { op: 'upsert', type: 'producer', id: id('rp9'), seen: null, name: 'TI Rounds' },
        { op: 'upsert', type: 'wine', id: id('rw9a'), seen: null, name: 'TI Rounds A', producers: [{ id: id('rp9'), role: 'lead' }], eans: [e] },
        { op: 'upsert', type: 'wine', id: id('rw9b'), seen: null, name: 'TI Rounds B', producers: [{ id: id('rp9'), role: 'lead' }], eans: [e] },
      ]
      const d = await deliver([rows])
      const codes = (d.acks[0].json.errors ?? []).map((x: Json) => `${x.pos}:${x.code}`).join(' ')
      ok(d.acks[0].json.outcome === 'refused' && codes === '1:ean_conflict 2:ean_conflict', 'two new wines claiming one EAN → refused at batch end', codes)
      ok(seen.length === 1 && seen[0].gate === true && seen[0].admission === false, 'the second round runs with the gate free and admission held', seen)
    } finally { delete G[ROUNDS] }
  }

  // ── § 10 ───────────────────────────────────────────────────────────────────────────
  console.log('§ 10 expiry, finalize, abandon')
  {
    const one = [{ op: 'upsert', type: 'producer', id: id('ip10'), seen: null, name: 'TI Ten' }]
    const expected = expectedOf([one, one])
    const s = sid('e')
    ok((await open(openBody(s, expected))).status === 200, 'open')
    const shape = await fin(s, { ...expected, batches: 3 })
    ok(shape.status === 400 && shape.json.error.code === 'session_shape', 'finalize with another expected → 400 session_shape')
    const inc = await fin(s, expected)
    ok(inc.status === 409 && inc.json.error.code === 'incomplete' && JSON.stringify(inc.json.error.missingBatches) === '[1,2]' && inc.json.error.rows.sealed === 0
      && inc.json.error.missingBatchesTruncated === false, 'finalize before any batch → 409 incomplete, listing what is missing (not cut)', inc.json)
    // The list is cut at 1,000 and says so (interpretation 15): 1,000 missing → whole, 1,001 → cut.
    for (const [batches, cut] of [[1000, false], [1001, true]] as const) {
      const ds = sid('cut')
      const exp = { batches, rows: 0, ops: { upsert: 0, merge: 0, unmerge: 0, retire: 0, unretire: 0, close: 0 } }
      ok((await open(openBody(ds, exp, { dryRun: true }), 'dry')).status === 200, `a dry session declaring ${batches} batches`)
      const r = await fin(ds, exp, 'dry')
      const m = r.json?.error?.missingBatches ?? []
      ok(r.status === 409 && r.json.error.code === 'incomplete' && m.length === 1000 && m.every((n: number, i: number) => n === i + 1) && r.json.error.missingBatchesTruncated === cut,
        `finalize with ${batches} missing → the first 1,000 listed, missingBatchesTruncated ${cut}`)
      await abandon(ds, '', 'dry')
    }
    ok((await put(s, 1, one)).json.outcome === 'applied', 'batch 1')
    // 7 days after the last sealed batch: expired. Reads don't extend it.
    await q(`UPDATE catalog_import_sessions SET opened_at = now() - interval '9 days', last_sealed_at = now() - interval '7 days 1 minute' WHERE id = $1`, [s])
    const g = await getAck(s, 1)
    ok(g.status === 200, 'GET of a sealed batch of an expired session still answers')
    const late = await put(s, 2, one)
    ok(late.status === 409 && late.json.error.code === 'session_closed', 'a batch after expiry → 409 session_closed')
    const row = (await q(`SELECT state, close_action, closed_at, last_sealed_at + interval '7 days' AS due, result FROM catalog_import_sessions WHERE id = $1`, [s]))[0]
    ok(row.state === 'abandoned' && row.close_action === 'expiry' && row.closed_at.getTime() === row.due.getTime() && JSON.stringify(row.result.batches.applied) === '[1]',
      'the expiry is WRITTEN (abandoned, expiry, closed at the due moment, the summary)', row)
    ok((await open(openBody(sid('n'), expected))).status === 200, 'expiry freed the one real session slot')
    const s2 = (await q(`SELECT id FROM catalog_import_sessions WHERE state = 'open' AND NOT dry_run`))[0].id
    // An expired-but-unwritten real session doesn't block a new open: the open writes it.
    await q(`UPDATE catalog_import_sessions SET opened_at = now() - interval '8 days' WHERE id = $1`, [s2])
    const s3 = sid('n')
    ok((await open(openBody(s3, expected))).status === 200, 'an open past another session\'s expiry writes that expiry and opens')
    ok((await q(`SELECT close_action FROM catalog_import_sessions WHERE id = $1`, [s2]))[0].close_action === 'expiry', '… the old one is written expired')
    const ab = await abandon(s3)
    ok(ab.status === 200 && ab.json.state === 'abandoned' && ab.json.closeAction === 'abandon', 'abandon → abandoned')
    ok(JSON.stringify((await abandon(s3)).json) === JSON.stringify(ab.json), 'the same abandon again → the same result')
    ok((await abandon(s3, '{}')).json?.error?.code === 'session_closed', 'another abandon body on an abandoned session → session_closed')
    ok((await abandon(s3, '{"x":1}')).json?.error?.code === 'malformed', 'an abandon body with fields → malformed')
    ok((await fin(s3, expected)).json?.error?.code === 'session_closed', 'finalize of an abandoned session → session_closed')
    // A finalize result is kept: abandon afterwards → session_closed.
    const d = await deliver([one.map(r => ({ ...r, id: id('ip10b') }))])
    ok(d.fin.status === 200 && (await abandon(d.sid)).json?.error?.code === 'session_closed', 'abandon after finalize → session_closed, the finalize kept')
  }

  // ── § 11 ───────────────────────────────────────────────────────────────────────────
  console.log('§ 11 dry runs leave nothing')
  {
    const n0 = await counter()
    const rows = [
      { op: 'upsert', type: 'producer', id: id('dp1'), seen: null, name: 'TI Dry Producer' },
      { op: 'upsert', type: 'wine', id: id('dw1'), seen: null, name: 'TI Dry Wine', producers: [{ id: id('dp1'), role: 'lead' }], eans: [ean13(5)] },
      { op: 'upsert', type: 'year', id: id('dy1'), seen: null, wine: id('dw1'), year: 2020 },
    ]
    const d = await deliver([rows, [{ ...rows[0], name: '' }]], { dryRun: true, key: 'dry' })
    ok(d.acks[0].json.outcome === 'dry-run-ok' && d.acks[0].json.rows.length === 3 && !('lastChange' in d.acks[0].json.rows[0]), 'a dry run → dry-run-ok, rows without lastChange', d.acks[0].json)
    ok(d.acks[1].json.outcome === 'dry-run-refused' && d.acks[1].json.errors[0].code === 'field_invalid', 'a bad dry batch → dry-run-refused')
    ok(await counter() === n0, 'no feed entry')
    const left = await q(`SELECT (SELECT count(*) FROM producers WHERE id = $1)::int + (SELECT count(*) FROM wine_products WHERE id = $2)::int
                              + (SELECT count(*) FROM wine_vintages WHERE id = $3)::int + (SELECT count(*) FROM catalog_search_docs WHERE product_id = $2)::int
                              + (SELECT count(*) FROM catalog_search_producer_docs WHERE producer_id = $1)::int AS n`, [id('dp1'), id('dw1'), id('dy1')])
    ok(left[0].n === 0, 'no catalogue row and no search doc')
    ok(d.fin.status === 200 && d.fin.json.batches['dry-run-ok'][0] === 1, 'the dry session finalizes')
    ok((await q(`SELECT ack_expires_at - sealed_at AS keep FROM catalog_import_batches WHERE session_id = $1 AND n = 1`, [d.sid]))[0].keep.days === 30, 'a dry ACK is kept 30 days')
  }

  // ── § 12 ───────────────────────────────────────────────────────────────────────────
  console.log('§ 12 the ordered executor')
  {
    const E = [ean13(6), ean13(7), ean13(8)]
    // A user-created (provisional) producer, as the app makes them.
    await tx(async () => {
      await q(`INSERT INTO producers (id, name, status) VALUES ($1, 'TI Provisional', 'provisional')`, [id('xp1')])
    }, '{"kind":"app","actor":"user"}')
    const n0 = await counter()
    const create = [
      { op: 'upsert', type: 'producer', id: id('xa1'), seen: null, name: 'TI Exec Lead', country: 'FR', region: 'Loire', website: 'https://example.org/a' },
      { op: 'upsert', type: 'wine', id: id('xw1'), seen: null, name: 'TI Exec Wine', colour: 'white', abv: '@num:1.25e1', grapes: ['Chenin'],
        producers: [{ id: id('xa1'), role: 'lead' }, { id: id('xp1'), role: 'collaborator' }], eans: [E[0], E[1]] },
      { op: 'upsert', type: 'year', id: id('xy1'), seen: null, wine: id('xw1'), year: 2019, abv: 13 },
      { op: 'upsert', type: 'year', id: id('xy2'), seen: null, wine: id('xw1'), year: null },
      { op: 'upsert', type: 'wine', id: id('xw1'), seen: null, region: 'Vouvray' },
    ]
    const d1 = await deliver([create])
    const ack = d1.acks[0].json
    const lasts = await Promise.all(ack.rows.map((r: Json) => lastOf(r.type, r.id)))
    ok(ack.outcome === 'applied' && ack.rows.every((r: Json, i: number) => r.lastChange === lasts[i] && r.lastChange > n0),
      `creates applied; every row carries its entity's final number (${ack.rows.map((r: Json) => r.lastChange).join(',')})`, ack)
    ok(ack.rows[1].lastChange === ack.rows[4].lastChange, 'two rows of one wine carry the same final lastChange')
    const w = (await q(`SELECT status, scope, abv::text, grapes, region, colour, sparkling FROM wine_products WHERE id = $1`, [id('xw1')]))[0]
    ok(w.status === 'confirmed' && w.scope === 'shared' && w.abv === '12.50' && w.region === 'Vouvray' && w.sparkling === false,
      'the wine: confirmed, shared, abv from 1.25e1 exactly, the later row\'s region, defaults', w)
    const feed = await q(`SELECT entity_type, entity_id, op, origin_kind, origin_session, origin_batch, origin_pos FROM catalog_feed WHERE origin_session = $1 ORDER BY n`, [d1.sid])
    const wf = feed.filter(f => f.entity_id === id('xw1'))
    ok(wf.length === 1 && wf[0].op === 'create' && JSON.stringify(wf[0].origin_pos) === '[1,4]' && wf[0].origin_batch === 1,
      `the wine is ONE create on the feed (its sets and the later update coalesced), positions [1,4] (${JSON.stringify(wf)})`)
    ok(feed.every(f => f.origin_kind === 'import') && feed.length === 4, `four journal entries, all import (${feed.map(f => `${f.entity_type}:${f.op}`).join(' ')})`)
    const links = await q(`SELECT producer_id, role FROM product_producers WHERE product_id = $1 ORDER BY producer_id`, [id('xw1')])
    ok(JSON.stringify(links.map(l => [l.producer_id, l.role])) === JSON.stringify([[id('xa1'), 'lead'], [id('xp1'), 'collaborator']].sort()), 'the producer set as sent')

    // An update of a provisional entry confirms it; a lead swap; an EAN move both ways; a year
    // move with its bottle following (the cascade); year-slot reuse.
    await q(`INSERT INTO wines (id, name, category, product_id, vintage_id) VALUES ($1, 'TI bottle', 'wine', $2, $3)`, [id('xb1'), id('xw1'), id('xy1')])
    const firstSeen = (await q(`SELECT first_seen FROM product_eans WHERE ean = $1`, [E[1]]))[0].first_seen
    const L = { xp1: await lastOf('producer', id('xp1')), xw1: await lastOf('wine', id('xw1')), xy1: await lastOf('year', id('xy1')) }
    const second = [
      { op: 'upsert', type: 'producer', id: id('xp1'), seen: L.xp1, name: 'TI Provisional Renamed' },
      { op: 'upsert', type: 'wine', id: id('xw2'), seen: null, name: 'TI Exec Second', producers: [{ id: id('xa1'), role: 'lead' }], eans: [E[1], E[2]] },
      { op: 'upsert', type: 'wine', id: id('xw1'), seen: L.xw1, producers: [{ id: id('xa1'), role: 'collaborator' }, { id: id('xp1'), role: 'lead' }], eans: [E[0]] },
      { op: 'upsert', type: 'year', id: id('xy1'), seen: L.xy1, wine: id('xw2') },
      { op: 'upsert', type: 'year', id: id('xy1'), seen: L.xy1, year: 2018 },
      { op: 'upsert', type: 'year', id: id('xy3'), seen: null, wine: id('xw2'), year: 2019 },
    ]
    const d2 = await deliver([second])
    ok(d2.acks[0].json.outcome === 'applied', 'second batch applied', d2.acks[0].json)
    const p = (await q(`SELECT status, name FROM producers WHERE id = $1`, [id('xp1')]))[0]
    ok(p.status === 'confirmed' && p.name === 'TI Provisional Renamed', 'a provisional producer, updated, is confirmed')
    const lead = (await q(`SELECT producer_id FROM product_producers WHERE product_id = $1 AND role = 'lead'`, [id('xw1')]))[0].producer_id
    ok(lead === id('xp1'), 'the lead swap landed (old lead demoted first)')
    const owners = Object.fromEntries((await q(`SELECT ean, product_id, first_seen FROM product_eans WHERE ean = ANY($1)`, [E])).map(r => [r.ean, r]))
    ok(owners[E[0]].product_id === id('xw1') && owners[E[1]].product_id === id('xw2') && owners[E[2]].product_id === id('xw2'), 'the EAN moved to the new wine (new owner first, old owner after)')
    ok(owners[E[1]].first_seen.getTime() === firstSeen.getTime(), 'a moved EAN keeps its first_seen')
    const y = (await q(`SELECT product_id, year FROM wine_vintages WHERE id = $1`, [id('xy1')]))[0]
    ok(y.product_id === id('xw2') && y.year === 2018, 'the year moved, then took 2018')
    ok((await q(`SELECT id FROM wine_vintages WHERE product_id = $1 AND year = 2019`, [id('xw2')]))[0]?.id === id('xy3'), 'the 2019 slot the year left taken by a new year in the same batch')
    const bottle = (await q(`SELECT product_id, vintage_id FROM wines WHERE id = $1`, [id('xb1')]))[0]
    ok(bottle.product_id === id('xw2') && bottle.vintage_id === id('xy1'), 'the bottle linked to the year moved with it (ON UPDATE CASCADE)')
    // The EAN back the other way: the old owner listed first this time.
    const L2 = { xw1: await lastOf('wine', id('xw1')), xw2: await lastOf('wine', id('xw2')) }
    const d3 = await deliver([[
      { op: 'upsert', type: 'wine', id: id('xw2'), seen: L2.xw2, eans: [E[2]] },
      { op: 'upsert', type: 'wine', id: id('xw1'), seen: L2.xw1, eans: [E[0], E[1]] },
    ]])
    ok(d3.acks[0].json.outcome === 'applied' && (await q(`SELECT product_id FROM product_eans WHERE ean = $1`, [E[1]]))[0].product_id === id('xw1'), 'and back (old owner first)')
    const eanFeed = await q(`SELECT entity_id, origin_pos FROM catalog_feed WHERE origin_session = $1 ORDER BY entity_id`, [d3.sid])
    ok(eanFeed.length === 2 && eanFeed.every(f => JSON.stringify(f.origin_pos) === (f.entity_id === id('xw2') ? '[0]' : '[1]')), 'both owners journalled, each with its own row\'s position (posBy)')

    // abv null → value → null in one batch: the open report settles (derived close, pos []).
    const [rep2] = await tx(() => q<{ id: number }>(`INSERT INTO catalog_review_items (entity_type, entity_id, reason, abv) VALUES ('vintage', $1, 'user-abv', 12.5) RETURNING id`, [id('xy2')]))
    const ly2 = await lastOf('year', id('xy2'))
    const d4 = await deliver([[
      { op: 'upsert', type: 'year', id: id('xy2'), seen: ly2, abv: 13 },
      { op: 'upsert', type: 'year', id: id('xy2'), seen: ly2, abv: null },
    ]])
    const r2 = (await q(`SELECT resolved_at, resolution FROM catalog_review_items WHERE id = $1`, [rep2.id]))[0]
    const y2 = (await q(`SELECT abv FROM wine_vintages WHERE id = $1`, [id('xy2')]))[0]
    const closeEntry = (await q(`SELECT op, origin_kind, origin_session, origin_pos FROM catalog_feed WHERE entity_type = 'report' AND entity_id = $1 AND op = 'close'`, [String(rep2.id)]))[0]
    ok(d4.acks[0].json.outcome === 'applied' && y2.abv === null && r2.resolved_at !== null && r2.resolution === 'value-set',
      'abv null → 13 → null: the year ends null, its open report closed value-set')
    ok(closeEntry && closeEntry.origin_kind === 'import' && closeEntry.origin_session === d4.sid && JSON.stringify(closeEntry.origin_pos) === '[]', 'the derived close is journalled with the import origin and positions []', closeEntry)

    // An all-no-op batch: the ACK carries the seeds, the counter doesn't move.
    const lp = await lastOf('producer', id('xa1'))
    const c0 = await counter()
    const d5 = await deliver([[{ op: 'upsert', type: 'producer', id: id('xa1'), seen: lp, name: 'TI Exec Lead', country: 'FR' }]])
    ok(d5.acks[0].json.outcome === 'applied' && d5.acks[0].json.rows[0].lastChange === lp && await counter() === c0, `an all-no-op batch: applied, lastChange = the seed (${lp}), no journal entry`)

    // A refused batch changes nothing, lists every bad row, and blocks what depends on one.
    const c1 = await counter()
    const d6 = await deliver([[
      { op: 'upsert', type: 'producer', id: id('xr1'), seen: null, name: 'TI Fine' },
      { op: 'upsert', type: 'producer', id: id('xr2'), seen: null, name: '   ' },
      { op: 'upsert', type: 'wine', id: id('xr3'), seen: null, name: 'TI Blocked', producers: [{ id: id('xr2'), role: 'lead' }] },
      { op: 'upsert', type: 'year', id: id('xy3'), seen: null, wine: id('xw2'), year: 2019 },
      { op: 'upsert', type: 'year', id: id('xr4'), seen: null, wine: id('xw2'), year: 2018 },
      { op: 'upsert', type: 'wine', id: id('xr5'), seen: null, name: 'TI Thief', producers: [{ id: id('xa1'), role: 'lead' }], eans: [E[2]] },
    ]])
    const errs = d6.acks[0].json.errors as Json[]
    const sig = errs.map(e => `${e.pos}:${e.code}`).join(' ')
    ok(d6.acks[0].json.outcome === 'refused' && sig === '1:field_invalid 2:blocked 3:exists 4:duplicate_year 5:ean_conflict', `every bad row listed: ${sig}`, errs)
    ok(errs[1].blockedBy === 1 && errs[1].class === null, 'blocked names the position it depends on, class null')
    ok(errs[4].detail?.wines?.includes(id('xw2')) && errs[4].detail?.ean === E[2], 'ean_conflict names both wines', errs[4])
    ok(await counter() === c1 && (await q(`SELECT 1 FROM producers WHERE id = $1`, [id('xr1')])).length === 0, 'nothing applied, not even the good row')

    // The GTIN port agrees with the SQL function.
    const { gtinCheckDigitOk } = await import('../../lib/catalogImport/plan.ts')
    const codes = ['40000000', '40000001', '012345678905', '012345678906', ...Array.from({ length: 60 }, (_, i) => ean13(i)), ...Array.from({ length: 40 }, (_, i) => `${ean13(i).slice(0, 12)}${(i * 7) % 10}`), '12345678901231', '12345678901234']
    const sqlOk = await q(`SELECT c, gtin_check_digit_ok(c) AS ok FROM unnest($1::text[]) AS c`, [codes])
    ok(sqlOk.every(r => r.ok === gtinCheckDigitOk(r.c)), `gtinCheckDigitOk = gtin_check_digit_ok over ${codes.length} codes`)
    await q(`DELETE FROM wines WHERE id = $1`, [id('xb1')])
  }

  // ── § 13 ───────────────────────────────────────────────────────────────────────────
  console.log('§ 13 check_failed (the test hook)')
  {
    const HOOK = Symbol.for('verre.catalogImport.testHook')
    const G = globalThis as unknown as Record<symbol, unknown>
    for (const [stage, dryRun] of [['apply', false], ['search', false], ['apply', true]] as const) {
      G[HOOK] = async (s: string, t: { $executeRawUnsafe(q: string): Promise<unknown> }) => {
        if (s === stage) await t.$executeRawUnsafe(`DO $$ BEGIN RAISE EXCEPTION 'test hook' USING ERRCODE = 'check_violation'; END $$`)
      }
      const c0 = await counter()
      const pid = id(`cf${stage[0]}${dryRun ? 'd' : 'r'}`)
      const d = await deliver([[{ op: 'upsert', type: 'producer', id: pid, seen: null, name: 'TI Check Failed' }]], dryRun ? { dryRun: true, key: 'dry' } : {})
      G[HOOK] = undefined
      const a = d.acks[0].json
      ok(a.outcome === (dryRun ? 'dry-run-refused' : 'refused') && a.batchError?.code === 'check_failed' && !('errors' in a) && /23514/.test(a.batchError.message),
        `a database check failing in the ${stage} stage${dryRun ? ' (dry run)' : ''} → ${a.outcome} with batchError check_failed`, a)
      ok(await counter() === c0 && (await q(`SELECT 1 FROM producers WHERE id = $1`, [pid])).length === 0 && (await q(`SELECT 1 FROM catalog_search_producer_docs WHERE producer_id = $1`, [pid])).length === 0,
        '… nothing written, no doc, the slot sealed (finalize counts it)')
      ok(d.fin.status === 200 && d.fin.json.batches[dryRun ? 'dry-run-refused' : 'refused'][0] === 1, '… finalize counts the sealed refusal')
    }
    // Anything else (not a constraint class) is a 500 with no receipt: resend.
    G[HOOK] = async (s: string, t: { $executeRawUnsafe(q: string): Promise<unknown> }) => { if (s === 'apply') await t.$executeRawUnsafe('SELECT 1/0') }
    const s = sid('i')
    const rows = [{ op: 'upsert', type: 'producer', id: id('cfi'), seen: null, name: 'TI Internal' }]
    await open(openBody(s, expectedOf([rows])))
    const r = await put(s, 1, rows)
    G[HOOK] = undefined
    ok(r.status === 500 && r.json.error.code === 'internal' && (await getAck(s, 1)).status === 404, 'a non-constraint failure → 500 internal, nothing sealed')
    ok((await put(s, 1, rows)).json.outcome === 'applied', '… the same body resent applies')
    await fin(s, expectedOf([rows]))
  }

  // ── § 14 ───────────────────────────────────────────────────────────────────────────
  console.log('§ 14 search docs')
  {
    const L = { xa1: await lastOf('producer', id('xa1')), xw2: await lastOf('wine', id('xw2')) }
    const d = await deliver([[
      { op: 'upsert', type: 'producer', id: id('xa1'), seen: L.xa1, name: 'TI Exec Lead Renamed Zebrafish' },
      { op: 'upsert', type: 'wine', id: id('xw2'), seen: L.xw2, name: 'TI Exec Second Quokka', region: 'Anjou' },
    ]])
    ok(d.acks[0].json.outcome === 'applied', 'renames applied')
    const { catalogSearchDrift } = await import('../lib/catalogSearchRebuild.mjs')
    const mine = [id('xw1'), id('xw2'), id('xa1'), id('xp1')]
    const drift = await prisma.$transaction(async (t) => {
      await catalogSearchDrift(t)
      return t.$queryRawUnsafe<Json[]>(`
        SELECT s.product_id AS id, (d.product_id IS NULL) AS missing,
               (d.producer_words, d.survivor_words, d.name_words, d.region_words) IS DISTINCT FROM (s.producer_words, s.survivor_words, s.name_words, s.region_words) AS differs
          FROM catalog_search_stage s LEFT JOIN catalog_search_docs d ON d.product_id = s.product_id WHERE s.product_id = ANY($1)
        UNION ALL
        SELECT s.producer_id, (d.producer_id IS NULL), d.tsv IS DISTINCT FROM array_to_tsvector(s.words)
          FROM catalog_search_stage_producers s LEFT JOIN catalog_search_producer_docs d ON d.producer_id = s.producer_id WHERE s.producer_id = ANY($1)`, mine)
    }, { timeout: 60_000 })
    ok(drift.length === 4 && drift.every(r => !r.missing && !r.differs), `the docs the import wrote equal the rebuild's (${JSON.stringify(drift)})`)
    const doc = (await q(`SELECT producer_words, name_words, region_words FROM catalog_search_docs WHERE product_id = $1`, [id('xw2')]))[0]
    ok(doc.producer_words.includes('zebrafish') && doc.name_words.includes('quokka') && doc.region_words.includes('anjou'), 'the renamed lead\'s wine carries the new words', doc)
  }

  // ── § 15 ───────────────────────────────────────────────────────────────────────────
  console.log('§ 15 lifecycle, close, bottles and saves follow')
  const codeA = `T${RUN}A`.toUpperCase().slice(0, 8), codeB = `T${RUN}B`.toUpperCase().slice(0, 8)
  let user = 0
  {
    const P = (x: string) => id(`l${x}`)
    const d0 = await deliver([[
      { op: 'upsert', type: 'producer', id: P('p1'), seen: null, name: 'TI LC Lead' },
      { op: 'upsert', type: 'producer', id: P('p2'), seen: null, name: 'TI LC Other' },
      { op: 'upsert', type: 'producer', id: P('p3'), seen: null, name: 'TI LC Spare' },
      { op: 'upsert', type: 'wine', id: P('w1'), seen: null, name: 'TI LC One', colour: 'red', producers: [{ id: P('p1'), role: 'lead' }] },
      { op: 'upsert', type: 'wine', id: P('w2'), seen: null, name: 'TI LC Two', colour: 'white', producers: [{ id: P('p2'), role: 'lead' }] },
      { op: 'upsert', type: 'year', id: P('y1'), seen: null, wine: P('w1'), year: 2019 },
      { op: 'upsert', type: 'year', id: P('y2'), seen: null, wine: P('w2'), year: 2019 },
      { op: 'upsert', type: 'year', id: P('y3'), seen: null, wine: P('w2'), year: 2020 },
      { op: 'upsert', type: 'year', id: P('y4'), seen: null, wine: P('w1'), year: 2015 },
    ]])
    ok(d0.acks[0].json.outcome === 'applied', 'the fixtures delivered', d0.acks[0].json)
    // Two moments, a standalone bottle, a signed-in saver: bottles with stale copied details.
    user = (await q(`INSERT INTO users (email, name) VALUES ($1, 'TI LC') RETURNING id`, [`ti-${RUN}@verre.test`]))[0].id
    const sessions = await tx(() => q<{ id: number; code: string }>(`INSERT INTO sessions (code, name, created_at, lineup_revision) VALUES ($1, 'TI LC A', now(), 5), ($2, 'TI LC B', now(), 5) RETURNING id, code`, [codeA, codeB]))
    const sA = sessions.find(x => x.code === codeA)!.id, sB = sessions.find(x => x.code === codeB)!.id
    const bottle = (b: string, sess: number | null, w: string, y: string | null) => q(`INSERT INTO wines (id, session_id, origin, name, producer, vintage, style, product_id, vintage_id)
      VALUES ($1, $2, $3, 'stale', 'stale', 'xx', 'red', $4, $5)`, [P(b), sess, sess === null ? 'standalone' : 'session', P(w), y === null ? null : P(y)])
    await tx(async () => {
      await bottle('b1', sA, 'w1', 'y1'); await bottle('b2', sB, 'w2', null); await bottle('b3', null, 'w1', 'y1'); await bottle('b4', sA, 'w2', 'y3'); await bottle('b5', sB, 'w1', 'y4')
      await q(`INSERT INTO bookmarks (user_id, wine_id, product_id, vintage_id, name, producer, vintage) VALUES ($1, $2, $3, $4, 'stale', 'stale', 'xx'), ($1, $5, NULL, NULL, 'stale', 'stale', 'xx'), ($1, $6, $7, $8, 'stale', 'stale', 'xx')`,
        [user, P('b3'), P('w1'), P('y1'), P('b2'), P('b5'), P('w1'), P('y4')])
    })
    const rev = async () => Object.fromEntries((await q(`SELECT code, lineup_revision FROM sessions WHERE code = ANY($1)`, [[codeA, codeB]])).map(r => [r.code, r.lineup_revision]))
    const b = async (x: string) => (await q(`SELECT name, producer, vintage, colour, abv::text AS abv, product_id, vintage_id FROM wines WHERE id = $1`, [P(x)]))[0]
    const save = async (wine: string) => (await q(`SELECT name, producer, vintage, product_id, vintage_id FROM bookmarks WHERE user_id = $1 AND wine_id = $2`, [user, P(wine)]))[0]
    const L = async (t: string, x: string) => lastOf(t, P(x))

    // A wine merge and its year merged into the survivor's year.
    const d1 = await deliver([[
      { op: 'merge', type: 'wine', id: P('w1'), into: P('w2'), seen: await L('wine', 'w1') },
      { op: 'merge', type: 'year', id: P('y1'), into: P('y2'), seen: await L('year', 'y1') },
      { op: 'upsert', type: 'year', id: P('y4'), seen: await L('year', 'y4'), wine: P('w2') },
    ]])
    ok(d1.acks[0].json.outcome === 'applied', 'merge a wine, merge its year into the survivor\'s, move its other year', d1.acks[0].json)
    const w1 = (await q(`SELECT status, links_to FROM wine_products WHERE id = $1`, [P('w1')]))[0]
    const y1 = (await q(`SELECT status, links_to FROM wine_vintages WHERE id = $1`, [P('y1')]))[0]
    ok(w1.status === 'linked' && w1.links_to === P('w2') && y1.status === 'linked' && y1.links_to === P('y2'), 'the losers point at their survivors')
    const audit = await q(`SELECT entity_type, entity_id, target_id, action, prior_status, actor_kind, import_session, import_batch, import_pos FROM catalog_audit WHERE import_session = $1 ORDER BY import_pos`, [d1.sid])
    ok(audit.length === 2 && audit[0].entity_type === 'product' && audit[0].target_id === P('w2') && audit[0].action === 'merge' && audit[0].prior_status === 'confirmed'
      && audit[1].entity_type === 'vintage' && audit[1].target_id === P('y2') && audit.every(a => a.actor_kind === 'import' && a.import_batch === 1), 'one audit row per merge: actor import, its delivery row, the target, the prior status', audit)
    const mf = await q(`SELECT entity_type, op, origin_pos FROM catalog_feed WHERE origin_session = $1 ORDER BY n`, [d1.sid])
    ok(mf.some(f => f.entity_type === 'wine' && f.op === 'merge' && JSON.stringify(f.origin_pos) === '[0]') && mf.some(f => f.entity_type === 'year' && f.op === 'merge' && JSON.stringify(f.origin_pos) === '[1]'),
      `the merges are journalled as merge with their positions (${mf.map(f => `${f.entity_type}:${f.op}`).join(' ')})`)
    const b1 = await b('b1'), b3 = await b('b3'), b5 = await b('b5')
    ok(b1.name === 'TI LC Two' && b1.producer === 'TI LC Other' && b1.vintage === '2019' && b1.colour === 'white' && b1.product_id === P('w1') && b1.vintage_id === P('y1'),
      'a bottle of the loser reads through to the survivor: its copied details updated, its stored ids kept', b1)
    ok(b3.name === 'TI LC Two', 'a standalone bottle follows too')
    ok(b5.name === 'TI LC Two' && b5.product_id === P('w2') && b5.vintage_id === P('y4') && b5.vintage === '2015', 'a moved year\'s bottle: its pair moved by the key, its details refreshed', b5)
    const k1 = await save('b3'), k3 = await save('b5')
    ok(k1.name === 'TI LC Two' && k1.producer === 'TI LC Other' && k1.product_id === P('w1'), 'a save of the loser: its label follows, its link kept', k1)
    ok(k3.product_id === P('w2') && k3.vintage_id === P('y4') && k3.name === 'TI LC Two', 'a save of a moved year: its pair moved, its label refreshed', k3)
    let r = await rev()
    ok(r[codeA] === 6 && r[codeB] === 6, `both moments holding an affected bottle bumped (${JSON.stringify(r)})`)

    // Unmerge both: bottles linked to the loser read it again.
    const d2 = await deliver([[
      { op: 'unmerge', type: 'year', id: P('y1'), seen: await L('year', 'y1') },
      { op: 'unmerge', type: 'wine', id: P('w1'), seen: await L('wine', 'w1') },
    ]])
    ok(d2.acks[0].json.outcome === 'applied', 'unmerge the year and the wine', d2.acks[0].json)
    const ua = await q(`SELECT action, target_id, prior_status FROM catalog_audit WHERE import_session = $1 ORDER BY import_pos`, [d2.sid])
    ok(ua.length === 2 && ua.every(a => a.action === 'unmerge' && a.prior_status === 'linked') && ua[0].target_id === P('y2') && ua[1].target_id === P('w2'), 'unmerge audit rows name the survivor they left', ua)
    ok((await q(`SELECT status, links_to FROM wine_products WHERE id = $1`, [P('w1')]))[0].status === 'confirmed', 'the wine is back to the status it had when the merge began')
    ok((await b('b1')).name === 'TI LC One' && (await b('b1')).producer === 'TI LC Lead' && (await save('b3')).name === 'TI LC One', 'the loser\'s bottles and saves read it again')
    ok((await b('b5')).name === 'TI LC Two', 'the moved year stays where it was moved (only the named pointer is cleared)')
    // A name at the length limit made of characters outside the BMP: the bottle and the save copy
    // it whole (255 code points; a UTF-16 cut would split a pair). Then the name back.
    const long = `${'🍷'.repeat(254)}x`
    const d2b = await deliver([[{ op: 'upsert', type: 'wine', id: P('w1'), seen: await L('wine', 'w1'), name: long }]])
    ok(d2b.acks[0].json.outcome === 'applied' && (await b('b1')).name === long && (await save('b3')).name === long, 'a 255-character name of emoji: the bottle and the save copy it whole', d2b.acks[0].json)
    await deliver([[{ op: 'upsert', type: 'wine', id: P('w1'), seen: await L('wine', 'w1'), name: 'TI LC One' }]])

    // A producer rename: the wines it leads; a field change with identical copied text still bumps.
    r = await rev()
    const d3 = await deliver([[
      { op: 'upsert', type: 'producer', id: P('p2'), seen: await L('producer', 'p2'), name: 'TI LC Other Renamed' },
      { op: 'upsert', type: 'wine', id: P('w2'), seen: await L('wine', 'w2'), description: 'A description nothing copies' },
    ]])
    ok(d3.acks[0].json.outcome === 'applied', 'a producer rename and a wine description', d3.acks[0].json)
    ok((await b('b2')).producer === 'TI LC Other Renamed' && (await b('b4')).producer === 'TI LC Other Renamed', 'every bottle of a wine the renamed producer leads follows')
    ok((await save('b2')).producer === 'TI LC Other Renamed', 'a legacy save without its own link follows through its bottle')
    let r2 = await rev()
    ok(r2[codeA] === r[codeA] + 1 && r2[codeB] === r[codeB] + 1, `every moment holding one bumped (${JSON.stringify(r2)})`)
    r = r2
    await deliver([[{ op: 'upsert', type: 'wine', id: P('w2'), seen: await L('wine', 'w2'), description: 'Another description' }]])
    r2 = await rev()
    ok(r2[codeA] === r[codeA] + 1 && r2[codeB] === r[codeB] + 1 && (await b('b2')).name === 'TI LC Two', 'a change no bottle copies: the text is the same, every moment still bumped')

    // The two report-close orders, and a report closed by its year's alcohol.
    const [rep3] = await tx(() => q<{ id: number }>(`INSERT INTO catalog_review_items (entity_type, entity_id, reason, abv) VALUES ('vintage', $1, 'user-abv', 11.5) RETURNING id`, [P('y3')]))
    const [rep2] = await tx(() => q<{ id: number }>(`INSERT INTO catalog_review_items (entity_type, entity_id, reason, abv) VALUES ('vintage', $1, 'user-abv', 14) RETURNING id`, [P('y2')]))
    const dc1 = await deliver([[
      { op: 'close', type: 'report', id: rep2.id, reason: 'checked, not 14' },
      { op: 'upsert', type: 'year', id: P('y2'), seen: await L('year', 'y2'), abv: 13 },
    ]])
    const c2 = (await q(`SELECT resolution, note, resolved_at FROM catalog_review_items WHERE id = $1`, [rep2.id]))[0]
    const cf = await q(`SELECT op, origin_pos FROM catalog_feed WHERE entity_type = 'report' AND entity_id = $1 AND origin_session = $2`, [String(rep2.id), dc1.sid])
    ok(dc1.acks[0].json.outcome === 'applied' && c2.resolution === 'not-taken' && c2.note === 'checked, not 14' && c2.resolved_at !== null, 'close first: not taken, with the reason', c2)
    ok(cf.length === 1 && cf[0].op === 'close' && JSON.stringify(cf[0].origin_pos) === '[0]' && dc1.acks[0].json.rows[0].lastChange > 0, 'the close is journalled at its row and its lastChange answered', cf)
    const dc2 = await deliver([[
      { op: 'upsert', type: 'year', id: P('y3'), seen: await L('year', 'y3'), abv: 12 },
      { op: 'close', type: 'report', id: rep3.id, reason: 'late' },
    ]])
    const c3 = (await q(`SELECT resolution, note FROM catalog_review_items WHERE id = $1`, [rep3.id]))[0]
    ok(dc2.acks[0].json.outcome === 'applied' && c3.resolution === 'value-set' && c3.note === null, 'the year\'s alcohol first: the report settles, the close after it is a no-op', c3)
    ok((await b('b4')).abv === '12.00', 'the bottle shows the year\'s delivered alcohol')
    const dc3 = await deliver([[{ op: 'close', type: 'report', id: rep3.id, reason: 'again' }]])
    ok(dc3.acks[0].json.outcome === 'applied' && dc3.acks[0].json.rows[0].lastChange === await lastOf('report', String(rep3.id)), 'a close of a closed report: applied, a no-op, its lastChange answered')
    // Any change of a year's alcohol to a DIFFERENT value settles its open report (20261202090000,
    // any writer). Through the app a report opens only while its year has none, so one on a year
    // with a value is set up by hand (the named race of 20261128120000).
    const report = async (abv: number) => (await tx(() => q<{ id: number }>(`INSERT INTO catalog_review_items (entity_type, entity_id, reason, abv) VALUES ('vintage', $1, 'user-abv', $2) RETURNING id`, [P('y3'), abv])))[0].id
    const repState = async (n: number) => (await q(`SELECT resolution, resolved_by, note FROM catalog_review_items WHERE id = $1`, [n]))[0]
    const rep4 = await report(13)
    const dc4 = await deliver([[{ op: 'upsert', type: 'year', id: P('y3'), seen: await L('year', 'y3'), abv: 14 }]])
    const c4 = await repState(rep4)
    const f4 = await q(`SELECT op, origin_pos FROM catalog_feed WHERE entity_type = 'report' AND entity_id = $1 ORDER BY n`, [String(rep4)])
    ok(dc4.acks[0].json.outcome === 'applied' && c4.resolution === 'value-set' && c4.resolved_by === null && c4.note === null
      && f4.some(e => e.op === 'close' && JSON.stringify(e.origin_pos) === '[]'), 'a delivered 12 → 14 settles the open report: value-set, a derived close on the feed', { c4, f4 })
    ok((await b('b4')).abv === '14.00', '… and the bottle follows the new value')
    const rep5 = await report(13)
    const dc5 = await deliver([[
      { op: 'upsert', type: 'year', id: P('y3'), seen: await L('year', 'y3'), abv: 14 },
      { op: 'close', type: 'report', id: rep5, reason: 'checked, 14 stays' },
    ]])
    const c5 = await repState(rep5)
    ok(dc5.acks[0].json.outcome === 'applied' && c5.resolution === 'not-taken' && c5.note === 'checked, 14 stays',
      'the same 14 again (stored 14.00) settles nothing: the close in the same batch applies, not-taken', c5)
    await deliver([[{ op: 'upsert', type: 'year', id: P('y3'), seen: await L('year', 'y3'), abv: 12.5 }]])
    const rep6 = await report(13)
    const dc6 = await deliver([[
      { op: 'upsert', type: 'year', id: P('y3'), seen: await L('year', 'y3'), abv: 12.5 },
      { op: 'close', type: 'report', id: rep6, reason: 'checked, 12.5 stays' },
    ]])
    ok(dc6.acks[0].json.outcome === 'applied' && (await repState(rep6)).resolution === 'not-taken', '12.5 sent on a stored 12.50 is the same value: not-taken')
    const dc7 = await deliver([[{ op: 'upsert', type: 'year', id: P('y3'), seen: await L('year', 'y3'), abv: 12.25 }]])
    ok(dc7.acks[0].json.outcome === 'applied' && (await repState(rep6)).resolution === 'not-taken', 'a later change never reopens or re-settles a closed report')

    // Retire, unretire (audit both), a merge into a same-batch create, a late refusal.
    const dr = await deliver([[{ op: 'retire', type: 'producer', id: P('p3'), seen: await L('producer', 'p3') }]])
    const du = await deliver([[{ op: 'unretire', type: 'producer', id: P('p3'), seen: await L('producer', 'p3') }]])
    const ra = await q(`SELECT action, prior_status, target_id FROM catalog_audit WHERE import_session = ANY($1) ORDER BY id`, [[dr.sid, du.sid]])
    ok(dr.acks[0].json.outcome === 'applied' && du.acks[0].json.outcome === 'applied' && ra.length === 2 && ra[0].action === 'retire' && ra[0].prior_status === 'confirmed'
      && ra[1].action === 'unretire' && ra[1].prior_status === 'rejected' && ra.every(a => a.target_id === null), 'retire then unretire: audited, the status back', ra)
    const dm = await deliver([[
      { op: 'upsert', type: 'producer', id: P('p4'), seen: null, name: 'TI LC New' },
      { op: 'merge', type: 'producer', id: P('p3'), into: P('p4'), seen: await L('producer', 'p3') },
    ]])
    ok(dm.acks[0].json.outcome === 'applied' && (await q(`SELECT links_to FROM producers WHERE id = $1`, [P('p3')]))[0].links_to === P('p4'), 'a merge into a producer created in the same batch')
    const c0 = await counter()
    const dl = await deliver([[{ op: 'merge', type: 'producer', id: P('p2'), into: P('p1'), seen: await L('producer', 'p2') }]])
    const le = dl.acks[0].json.errors?.[0]
    ok(dl.acks[0].json.outcome === 'refused' && le?.code === 'loser_has_wines' && le.class === 'stale' && await counter() === c0, 'a producer merge whose loser still leads a wine: refused at the end, nothing applied', le)

    // check_failed in the follow stage rolls the whole batch back.
    const HOOK = Symbol.for('verre.catalogImport.testHook')
    const G = globalThis as unknown as Record<symbol, unknown>
    G[HOOK] = async (st: string, t: { $executeRawUnsafe(q: string): Promise<unknown> }) => {
      if (st === 'follow') await t.$executeRawUnsafe(`DO $$ BEGIN RAISE EXCEPTION 'test hook' USING ERRCODE = 'check_violation'; END $$`)
    }
    r = await rev()
    const df = await deliver([[{ op: 'upsert', type: 'wine', id: P('w2'), seen: await L('wine', 'w2'), name: 'TI LC Never' }]])
    G[HOOK] = undefined
    ok(df.acks[0].json.batchError?.code === 'check_failed' && (await b('b2')).name === 'TI LC Two' && JSON.stringify(await rev()) === JSON.stringify(r),
      'a check failing while bottles follow: check_failed, no catalogue row, no bottle, no revision changed', df.acks[0].json)
  }

  // ── § 16 ───────────────────────────────────────────────────────────────────────────
  console.log('§ 16 guest moments: always current')
  {
    const P = (x: string) => id(`l${x}`)
    const { buildWinesView } = await import('../../lib/sessionState.ts')
    const { prepareCachedLineup } = await import('../../lib/occurrences.ts')
    // A wine that will be purged after its year moves away.
    await deliver([[
      { op: 'upsert', type: 'wine', id: P('w5'), seen: null, name: 'TI LC Five', producers: [{ id: P('p1'), role: 'lead' }] },
      { op: 'upsert', type: 'year', id: P('y5'), seen: null, wine: P('w5'), year: 2011 },
    ]])
    await deliver([[{ op: 'upsert', type: 'year', id: P('y5'), seen: await lastOf('year', P('y5')), wine: P('w2') }]])
    await tx(async () => { await q(`DELETE FROM catalog_search_docs WHERE product_id = $1`, [P('w5')]); await q(`DELETE FROM wine_products WHERE id = $1`, [P('w5')]) }, '{"kind":"app","actor":"staff"}')
    const cached = (wid: string, pid: string | null, vid: string | null, extra: Record<string, unknown> = {}) =>
      ({ id: wid, name: 'Cached', producer: 'Cached P', vintage: '1999', grape: '', type: 'red', imageUrl: '', productId: pid, vintageId: vid, ...extra })
    const lineup = [
      cached('g1', P('w1'), P('y1')),       // linked: the entry as it is now
      cached('g2', P('w5'), P('y5')),       // its old wine purged, its year moved to w2
      cached('g3', P('w1'), P('y4')),       // its year moved to w2 (w1 still exists)
      cached('g4', null, null),             // not linked: as cached
    ]
    const meta = { blind: false, showProvenance: true } as Json
    const guest = { id: `a:ti-${RUN}`, kind: 'anon', grant: null } as Json
    const view = await buildWinesView(codeA, meta, guest, {}, lineup as Json, { mode: 'redis-only' })
    const by = Object.fromEntries(view.map((w: Json) => [w.id, w]))
    ok(by.g1.name === 'TI LC One' && by.g1.producer === 'TI LC Lead' && by.g1.vintage === '2019' && by.g1.colour === 'red', 'a guest bottle shows its entry as it is now', by.g1)
    ok(by.g2.name === 'TI LC Two' && by.g2.vintage === '2011', 'a year whose old wine was purged: the entry follows the year', by.g2)
    ok(by.g3.name === 'TI LC Two' && by.g3.vintage === '2015' && by.g3.colour === 'white', 'a moved year: the entry follows the year\'s current wine', by.g3)
    ok(by.g4.name === 'Cached', 'an unlinked bottle as cached')
    const unknown = await buildWinesView(codeA, meta, guest, {}, lineup as Json, { mode: 'unknown' })
    ok(unknown.find((w: Json) => w.id === 'g1').name === 'Cached', 'authority unavailable: no overlay, the cached snapshot')
    const blind = await buildWinesView(codeA, { blind: true, showProvenance: true } as Json, guest, {}, [cached('g3', P('w1'), P('y4'), { type: 'red' })] as Json, { mode: 'redis-only' })
    ok(blind[0].name !== 'TI LC Two' && blind[0].entry === null && blind[0].colour === 'white' && blind[0].sparkling === false, 'a blind guest bottle: only colour and sparkling follow (the allow-list)', blind[0])
    // Promotion / reconciliation: the pair from the stored year's current raw parent.
    const prep = await prisma.$transaction(async (t) => {
      await t.$executeRawUnsafe('SELECT pg_advisory_xact_lock_shared(1986224500, 1)')
      return prepareCachedLineup(t, -1, JSON.stringify([
        cached(id('gp1'), P('w1'), P('y4')), cached(id('gp2'), P('w5'), P('y5')), cached(id('gp3'), P('w5'), null), cached(id('gp4'), P('w1'), id('nope')),
      ]))
    })
    const pr = Object.fromEntries((prep?.clean ?? []).map(w => [w.id, [w.productId, w.vintageId]]))
    ok(JSON.stringify(pr[id('gp1')]) === JSON.stringify([P('w2'), P('y4')]) && JSON.stringify(pr[id('gp2')]) === JSON.stringify([P('w2'), P('y5')]),
      'promotion: a moved year keeps its id under its current wine', pr)
    ok(JSON.stringify(pr[id('gp3')]) === JSON.stringify([null, null]) && JSON.stringify(pr[id('gp4')]) === JSON.stringify([P('w1'), null]),
      'a purged wine with no year unlinks; a missing year drops to its wine', pr)
  }

  // ── § 17 ───────────────────────────────────────────────────────────────────────────
  console.log('§ 17 the grouped executor equals the row-by-row one (differential)')
  {
    // Two isomorphic fixtures (side A, side B: same names and shapes, their own ids and EANs);
    // the same mixed batch applied to A with runs grouped (the default) and to B row by row
    // (the test switch); every outcome compared with the side's ids mapped onto each other.
    const X = (side: string, s: string) => id(`d${side}${s}`)
    const eanBy = { A: [ean13(5), ean13(6)], B: [ean13(7), ean13(8)] } as Record<string, string[]>
    const fixture = (sd: string) => [
      ...['p1', 'p2', 'p3', 'p4'].map(k => ({ op: 'upsert', type: 'producer', id: X(sd, k), seen: null, name: `TI Diff ${k}` })),
      { op: 'upsert', type: 'wine', id: X(sd, 'w1'), seen: null, name: 'TI Diff W1', producers: [{ id: X(sd, 'p1'), role: 'lead' }], eans: [eanBy[sd][0]] },
      { op: 'upsert', type: 'wine', id: X(sd, 'w2'), seen: null, name: 'TI Diff W2', producers: [{ id: X(sd, 'p2'), role: 'lead' }] },
      { op: 'upsert', type: 'wine', id: X(sd, 'w3'), seen: null, name: 'TI Diff W3', producers: [{ id: X(sd, 'p1'), role: 'lead' }] },
      { op: 'upsert', type: 'wine', id: X(sd, 'w4'), seen: null, name: 'TI Diff W4', producers: [{ id: X(sd, 'p2'), role: 'lead' }] },
      { op: 'upsert', type: 'year', id: X(sd, 'y1'), seen: null, wine: X(sd, 'w1'), year: 2001 },
      { op: 'upsert', type: 'year', id: X(sd, 'y2'), seen: null, wine: X(sd, 'w1'), year: 2002 },
      { op: 'upsert', type: 'year', id: X(sd, 'y3'), seen: null, wine: X(sd, 'w2'), year: 2001 },
      { op: 'upsert', type: 'year', id: X(sd, 'y4'), seen: null, wine: X(sd, 'w2'), year: 2002 },
      { op: 'upsert', type: 'year', id: X(sd, 'y5'), seen: null, wine: X(sd, 'w2'), year: 2003 },
      { op: 'upsert', type: 'year', id: X(sd, 'y6'), seen: null, wine: X(sd, 'w4'), year: 2001 },
    ]
    for (const sd of ['A', 'B']) {
      const f = await deliver([fixture(sd)])
      if (f.acks[0].json.outcome !== 'applied') throw new Error(`fixture ${sd}: ${JSON.stringify(f.acks[0].json).slice(0, 400)}`)
      // An open alcohol report on y2 (the batch's abv settles it).
      await tx(() => q(`INSERT INTO catalog_review_items (entity_type, entity_id, reason, abv, reported_by) VALUES ('vintage', $1, 'user-abv', 12.5, $2)`, [X(sd, 'y2'), user]))
    }
    const batch = async (sd: string) => {
      const L = async (t: string, k: string) => lastOf(t, X(sd, k))
      return [
        ...['n1', 'n2', 'n3'].map(k => ({ op: 'upsert', type: 'producer', id: X(sd, k), seen: null, name: `TI Diff ${k}`, country: 'FR' })),
        { op: 'upsert', type: 'wine', id: X(sd, 'nw1'), seen: null, name: 'TI Diff NW1', producers: [{ id: X(sd, 'n1'), role: 'lead' }], eans: [eanBy[sd][1]], grapes: ['Gamay'], abv: '@num:12.50' },
        { op: 'upsert', type: 'wine', id: X(sd, 'nw2'), seen: null, name: 'TI Diff NW2', producers: [{ id: X(sd, 'n2'), role: 'lead' }, { id: X(sd, 'p1'), role: 'collaborator' }], sparkling: true },
        { op: 'upsert', type: 'wine', id: X(sd, 'nw3'), seen: null, name: 'TI Diff NW3', producers: [{ id: X(sd, 'n3'), role: 'lead' }], colour: 'rose' },
        { op: 'upsert', type: 'year', id: X(sd, 'ny1'), seen: null, wine: X(sd, 'nw1'), year: 2010, abv: '@num:13' },
        { op: 'upsert', type: 'year', id: X(sd, 'ny2'), seen: null, wine: X(sd, 'nw1'), year: 2011 },
        { op: 'upsert', type: 'year', id: X(sd, 'ny3'), seen: null, wine: X(sd, 'nw2'), year: null, grapes: ['Pinot'], grapesOverride: true },
        { op: 'upsert', type: 'producer', id: X(sd, 'p1'), seen: await L('producer', 'p1'), name: 'TI Diff P1 Renamed Okapi' },
        { op: 'upsert', type: 'producer', id: X(sd, 'p2'), seen: await L('producer', 'p2'), name: 'TI Diff P2 Renamed Tapir' },
        { op: 'upsert', type: 'producer', id: X(sd, 'p1'), seen: await L('producer', 'p1'), region: 'Jura' },
        { op: 'upsert', type: 'wine', id: X(sd, 'w2'), seen: await L('wine', 'w2'), name: 'TI Diff W2 Renamed' },
        { op: 'upsert', type: 'wine', id: X(sd, 'w3'), seen: await L('wine', 'w3'), description: 'Diff' },
        { op: 'upsert', type: 'wine', id: X(sd, 'w1'), seen: await L('wine', 'w1'), producers: [{ id: X(sd, 'p2'), role: 'lead' }, { id: X(sd, 'p1'), role: 'collaborator' }] },
        { op: 'upsert', type: 'year', id: X(sd, 'y1'), seen: await L('year', 'y1'), abv: '@num:13.0', grapes: [] },
        { op: 'upsert', type: 'year', id: X(sd, 'y2'), seen: await L('year', 'y2'), abv: '@num:12.00', grapes: [] },
        { op: 'upsert', type: 'year', id: X(sd, 'y1'), seen: await L('year', 'y1'), wine: X(sd, 'w3') },
        { op: 'upsert', type: 'year', id: X(sd, 'y3'), seen: await L('year', 'y3'), wine: X(sd, 'nw3') },
        // Takes w2's 2001, which the row before frees: it may not join that row's statement.
        { op: 'upsert', type: 'year', id: X(sd, 'y6'), seen: await L('year', 'y6'), wine: X(sd, 'w2') },
        { op: 'retire', type: 'producer', id: X(sd, 'p3'), seen: await L('producer', 'p3') },
        { op: 'retire', type: 'producer', id: X(sd, 'p4'), seen: await L('producer', 'p4') },
        { op: 'merge', type: 'year', id: X(sd, 'ny2'), seen: null, into: X(sd, 'ny1') },
        { op: 'merge', type: 'year', id: X(sd, 'y4'), seen: await L('year', 'y4'), into: X(sd, 'y5') },
      ]
    }
    const RUNS = Symbol.for('verre.catalogImport.ungrouped')
    const g = globalThis as unknown as Record<symbol, boolean | undefined>
    const LAST = Symbol.for('verre.catalogImport.lastRuns')
    // Each run as its rows' positions.
    const runsSeen = () => (globalThis as unknown as Record<symbol, number[][] | undefined>)[LAST] ?? []
    const before = await counter()
    const a = await deliver([await batch('A')])
    const runsA = runsSeen()
    const mid = await counter()
    g[RUNS] = true
    const b = await deliver([await batch('B')])
    const runsB = runsSeen()
    g[RUNS] = undefined
    ok(runsA.some(r => r.length > 1) && runsB.every(r => r.length === 1) && runsB.length === 24, `side A wrote runs ${JSON.stringify(runsA)}; side B 24 single rows`)
    // The two alcohol updates (positions 15 and 16, the same fields) went out as ONE statement,
    // the second settling y2's report; the move of y1 that follows (the same entity) did not join.
    ok(runsA.some(r => r.includes(15) && r.includes(16) && !r.includes(17)), 'the two alcohol updates were one grouped statement (the next row, on y1 again, split the run)', runsA)
    // The two moves 17 and 18 run together; 19 takes the slot 18 frees, so it starts a new run.
    ok(runsA.some(r => r.includes(17) && r.includes(18) && !r.includes(19)), 'two independent year moves ran together; a move into a slot the run frees split it', runsA)
    ok(a.acks[0].json.outcome === 'applied' && b.acks[0].json.outcome === 'applied', `both sides applied (${a.acks[0].json.outcome}, ${b.acks[0].json.outcome})`, [a.acks[0].json.errors, b.acks[0].json.errors])
    const norm = (v: unknown) => JSON.stringify(v).replaceAll(id('dA').replace(/_+$/, ''), 'X').replaceAll(id('dB').replace(/_+$/, ''), 'X')
      .replaceAll(eanBy.A[0], 'E0').replaceAll(eanBy.B[0], 'E0').replaceAll(eanBy.A[1], 'E1').replaceAll(eanBy.B[1], 'E1')
    const side = (sd: string) => `${id(`d${sd}`).replace(/_+$/, '')}%`
    const read = async (sd: string, n0: number, n1: number) => ({
      producers: await q(`SELECT id, name, country, region, website, status, links_to FROM producers WHERE id LIKE $1 ORDER BY id`, [side(sd)]),
      wines: await q(`SELECT id, name, category, style, colour, sparkling, abv::text, grapes, region, country, description, vinification, scope, status, links_to
                        FROM wine_products WHERE id LIKE $1 ORDER BY id`, [side(sd)]),
      years: await q(`SELECT id, product_id, year, abv::text, grapes, grapes_override, status, links_to FROM wine_vintages WHERE id LIKE $1 ORDER BY id`, [side(sd)]),
      links: await q(`SELECT product_id, producer_id, role FROM product_producers WHERE product_id LIKE $1 ORDER BY 1, 2`, [side(sd)]),
      eans: await q(`SELECT ean, product_id FROM product_eans WHERE product_id LIKE $1 ORDER BY product_id, ean`, [side(sd)]),
      audit: await q(`SELECT entity_type, entity_id, target_id, action, prior_status, actor_kind, import_batch, import_pos FROM catalog_audit WHERE entity_id LIKE $1 ORDER BY id`, [side(sd)]),
      reports: await q(`SELECT entity_id, resolution, resolved_at IS NOT NULL AS closed, note FROM catalog_review_items WHERE entity_id LIKE $1 ORDER BY id`, [side(sd)]),
      // The journal per entity, in order: op and positions (the numbers themselves differ).
      feed: await q(`SELECT entity_type, entity_id, op, origin_kind, origin_pos FROM catalog_feed WHERE n > $1 AND n <= $2 AND (entity_id LIKE $3 OR entity_type = 'report')
                       ORDER BY entity_type, entity_id, n`, [n0, n1, side(sd)]),
      last: await q(`SELECT l.entity_type, l.entity_id, l.n = (SELECT max(f.n) FROM catalog_feed f WHERE f.entity_type = l.entity_type AND f.entity_id = l.entity_id) AS latest
                       FROM catalog_entity_last l WHERE l.entity_id LIKE $1 ORDER BY 1, 2`, [side(sd)]),
      docs: await q(`SELECT product_id, producer_words, survivor_words, name_words, region_words FROM catalog_search_docs WHERE product_id LIKE $1 ORDER BY 1`, [side(sd)]),
    })
    const ra = await read('A', before, mid), rb = await read('B', mid, await counter())
    // Report entries on the feed carry the report's NUMBER (different per side): compare their ops only.
    for (const r of [ra, rb]) r.feed = r.feed.map((e: Json) => e.entity_type === 'report' ? { ...e, entity_id: 'R' } : e)
    const diffs = Object.keys(ra).filter(k => norm((ra as Json)[k]) !== norm((rb as Json)[k]))
    ok(diffs.length === 0, `rows, sets, EANs, audit, reports, journal per entity, latest numbers and search docs equal (${diffs.join(', ') || 'none differ'})`,
      diffs.map(k => [k, norm((ra as Json)[k]).slice(0, 600), norm((rb as Json)[k]).slice(0, 600)]))
    const ackRows = (x: { acks: Res[] }) => norm(x.acks[0].json.rows.map((r: Json) => ({ pos: r.pos, type: r.type, id: r.id })))
    ok(ackRows(a) === ackRows(b), 'the two ACKs name the same rows')
    for (const [label, d, n0] of [['grouped', a, before], ['row by row', b, mid]] as const) {
      const wrong: Json[] = []
      for (const r of d.acks[0].json.rows) if (r.lastChange !== await lastOf(r.type, String(r.id)) || r.lastChange <= n0) wrong.push(r)
      ok(wrong.length === 0, `${label}: every ACK row's lastChange is its entity's latest number from this batch`, wrong.slice(0, 3))
    }
    ok(ra.reports.length === 1 && ra.reports[0].resolution === 'value-set' && ra.feed.some((e: Json) => e.entity_type === 'report' && e.op === 'close' && JSON.stringify(e.origin_pos) === '[]'),
      'the settled report closed in the grouped statement too (a derived close, positions {})', ra.reports)
  }

  // ── § 18 ───────────────────────────────────────────────────────────────────────────
  console.log('§ 18 the contract\'s guarantees (the conformance pass)')
  {
    const prod = (x: string, name = `TI Eighteen ${x}`) => ({ op: 'upsert', type: 'producer', id: id(`e${x}`), seen: null, name })
    const slot = async (s: string, n: number) => (await q(`SELECT sealed_at, ack_expires_at, ack IS NULL AS cleared FROM catalog_import_batches WHERE session_id = $1 AND n = $2`, [s, n]))[0]
    const lastSealed = async (s: string) => (await q(`SELECT last_sealed_at FROM catalog_import_sessions WHERE id = $1`, [s]))[0].last_sealed_at as Date | null

    // § 4.1 "Batches may arrive in any order; each stands on its own."
    {
      const b1 = [prod('o1')], b2 = [prod('o2')]
      const expected = expectedOf([b1, b2])
      const s = sid('ord')
      ok((await open(openBody(s, expected))).status === 200, 'open')
      const two = await put(s, 2, b2), one = await put(s, 1, b1)
      const f = await fin(s, expected)
      ok(two.json.outcome === 'applied' && one.json.outcome === 'applied' && f.status === 200 && JSON.stringify(f.json.batches.applied) === '[1,2]',
        'batch 2 sealed before batch 1: both applied, the session finalizes', f.json)
    }
    // § 4.2 per operation: a row of an operation the session declared none of is over_declared,
    // with total headroom left; nothing sealed.
    {
      const b = [prod('p1')]
      const expected = expectedOf([b, b])
      const s = sid('perop')
      await open(openBody(s, expected))
      const over = await put(s, 1, [{ op: 'retire', type: 'producer', id: id('ep1'), seen: 0 }])
      ok(over.status === 409 && over.json.error.code === 'over_declared' && (await getAck(s, 1)).status === 404, 'a retire in a session that declared none (one row of two used) → 409 over_declared, nothing sealed')
      await abandon(s)
    }
    // § 4.4 "fall short": every slot sealed, a row short → incomplete, no batch missing, the deficit named.
    {
      const b = [prod('q1')]
      const declared = { batches: 2, rows: 3, ops: { upsert: 3, merge: 0, unmerge: 0, retire: 0, unretire: 0, close: 0 } }
      const s = sid('short')
      await open(openBody(s, declared))
      await put(s, 1, b)
      await put(s, 2, [prod('q2')])
      const inc = await fin(s, declared)
      ok(inc.status === 409 && inc.json.error.code === 'incomplete' && JSON.stringify(inc.json.error.missingBatches) === '[]' && inc.json.error.missingBatchesTruncated === false
        && inc.json.error.rows.expected === 3 && inc.json.error.rows.sealed === 2 && inc.json.error.ops.upsert?.expected === 3 && inc.json.error.ops.upsert?.sealed === 2,
        'every slot sealed but a row short → 409 incomplete, no batch missing, the rows and the upserts short by one', inc.json)
      ok((await abandon(s)).json.state === 'abandoned', '… the session abandoned')
    }
    // § 4.4 an exact finalize replayed after the missing seal succeeds; expiry extension (§ 4.1:
    // 7 days after the last SEALED batch): a refused seal extends it, a replay or an unsealed
    // refusal does not.
    {
      const b1 = [prod('r1')], b2 = [prod('r2', ' ')]
      const expected = expectedOf([b1, b2])
      const s = sid('rep')
      await open(openBody(s, expected))
      ok((await put(s, 1, b1)).json.outcome === 'applied', 'batch 1 applied')
      const inc = await fin(s, expected)
      ok(inc.status === 409 && inc.json.error.code === 'incomplete' && JSON.stringify(inc.json.error.missingBatches) === '[2]', 'finalize before batch 2 → incomplete, batch 2 missing')
      await q(`UPDATE catalog_import_sessions SET last_sealed_at = now() - interval '1 day' WHERE id = $1`, [s])
      const t0 = await lastSealed(s)
      const refused = await put(s, 2, b2)
      const t1 = await lastSealed(s)
      ok(refused.json.outcome === 'refused' && t1 !== null && t0 !== null && t1.getTime() > t0.getTime() + 23 * 3600_000, 'a REFUSED seal moves the last seal (the expiry runs from it)', { t0, t1 })
      await put(s, 2, b2)
      const conflict = await put(s, 2, [prod('r2', 'Other')])
      ok(conflict.json.error?.code === 'batch_conflict' && (await lastSealed(s))!.getTime() === t1!.getTime(), 'an exact replay and an unsealed refusal leave it unchanged')
      const done = await fin(s, expected)
      ok(done.status === 200 && JSON.stringify(done.json.batches.refused) === '[2]', 'the SAME finalize body, sent again after the missing seal → closed', done.json)
    }
    // § 4.2 retention: a real ACK is kept 180 days; just before expiry it answers, at expiry 410;
    // the maintenance job clears only the body (the slot, its count and its conflict stay).
    {
      const b = [prod('t1')]
      const expected = expectedOf([b])
      const s = sid('ret')
      await open(openBody(s, expected))
      const a = await put(s, 1, b)
      const sl = await slot(s, 1)
      ok((sl.ack_expires_at.getTime() - sl.sealed_at.getTime()) === 180 * 86_400_000, 'a real ACK is kept exactly 180 days from its seal')
      await q(`UPDATE catalog_import_batches SET ack_expires_at = now() + interval '1 minute' WHERE session_id = $1 AND n = 1`, [s])
      ok(JSON.stringify((await getAck(s, 1)).json) === JSON.stringify(a.json) && JSON.stringify((await put(s, 1, b)).json) === JSON.stringify(a.json), 'a minute before expiry: GET and a replay → the ACK')
      await q(`UPDATE catalog_import_batches SET ack_expires_at = now() WHERE session_id = $1 AND n = 1`, [s])
      ok((await getAck(s, 1)).status === 410 && (await put(s, 1, b)).status === 410, 'at expiry: GET and a replay → 410 ack_expired')
      await A.query(readFileSync(new URL('../../prisma/maintenance/catalog-import-retention.sql', import.meta.url), 'utf8'))
      const after = await slot(s, 1)
      ok(after.cleared === true, 'the retention job cleared the body')
      ok((await put(s, 1, [prod('t1', 'Other')])).json.error?.code === 'batch_conflict' && (await put(s, 1, b)).status === 410, '… the slot stays final: another body → batch_conflict, the same → 410')
      const f = await fin(s, expected)
      ok(f.status === 200 && JSON.stringify(f.json.batches.applied) === '[1]', '… and finalize still counts it', f.json)
    }
    // § 4.5 "two dry batches can both pass and still conflict for real", and a dry run changes
    // no bottle, save or moment revision.
    {
      const P = (x: string) => id(`ed${x}`)
      const d0 = await deliver([[
        { op: 'upsert', type: 'producer', id: P('p'), seen: null, name: 'TI Eighteen Dry' },
        { op: 'upsert', type: 'wine', id: P('w'), seen: null, name: 'TI Eighteen Dry Wine', producers: [{ id: P('p'), role: 'lead' }] },
      ]])
      ok(d0.acks[0].json.outcome === 'applied', 'fixtures')
      const code = `E${RUN}`.toUpperCase().slice(0, 8)
      const sess = (await q<{ id: number }>(`INSERT INTO sessions (code, name, created_at, lineup_revision) VALUES ($1, 'TI Eighteen', now(), 3) RETURNING id`, [code]))[0].id
      const u = (await q(`INSERT INTO users (email, name) VALUES ($1, 'TI E') RETURNING id`, [`ti2-${RUN}@verre.test`]))[0].id
      await tx(async () => {
        await q(`INSERT INTO wines (id, session_id, origin, name, producer, style, product_id) VALUES ($1, $2, 'session', 'kept', 'kept', 'red', $3)`, [P('b'), sess, P('w')])
        await q(`INSERT INTO bookmarks (user_id, wine_id, product_id, name, producer) VALUES ($1, $2, $3, 'kept', 'kept')`, [u, P('b'), P('w')])
      })
      const mint = [{ op: 'upsert', type: 'producer', id: P('new'), seen: null, name: 'TI Eighteen Same New' }]
      const rename = [{ op: 'upsert', type: 'wine', id: P('w'), seen: await lastOf('wine', P('w')), name: 'TI Eighteen Dry Renamed' }]
      const dA = await deliver([[...mint, ...rename]], { dryRun: true, key: 'dry' }), dB = await deliver([mint], { dryRun: true, key: 'dry' })
      ok(dA.acks[0].json.outcome === 'dry-run-ok' && dB.acks[0].json.outcome === 'dry-run-ok', 'two dry runs creating the same new id: both pass')
      const kept = (await q(`SELECT (SELECT name FROM wines WHERE id = $1) AS b, (SELECT name FROM bookmarks WHERE wine_id = $1) AS s, (SELECT lineup_revision FROM sessions WHERE id = $2) AS r`, [P('b'), sess]))[0]
      ok(kept.b === 'kept' && kept.s === 'kept' && kept.r === 3, 'the dry rename touched no bottle, save or moment revision', kept)
      const rA = await deliver([mint]), rB = await deliver([mint])
      ok(rA.acks[0].json.outcome === 'applied' && rB.acks[0].json.outcome === 'refused' && rB.acks[0].json.errors[0].code === 'exists', 'for real: the first applies, the second is refused (exists)')
    }
    // § 5.4 / § 7.3 retire and unretire through the API: gone from picks and search, a bottle
    // already linked keeps working; back after the unretire.
    {
      const P = (x: string) => id(`er${x}`)
      const name = `TI Eighteen Retire ${RUN}`
      await deliver([[
        { op: 'upsert', type: 'producer', id: P('p'), seen: null, name: `TI Eighteen Retirer ${RUN}` },
        { op: 'upsert', type: 'wine', id: P('w'), seen: null, name, producers: [{ id: P('p'), role: 'lead' }] },
        { op: 'upsert', type: 'year', id: P('y'), seen: null, wine: P('w'), year: 2018 },
      ]])
      await tx(() => q(`INSERT INTO wines (id, origin, name, producer, style, product_id, vintage_id) VALUES ($1, 'standalone', $2, 'TI', 'red', $3, $4)`, [P('b'), name, P('w'), P('y')]))
      const { resolveCatalogLink } = await import('../../lib/catalogWrite.ts')
      const { searchBottles } = await import('../../lib/catalogSearch.ts')
      const { loadEntries } = await import('../../lib/catalogEntries.ts')
      const picks = async () => { try { await resolveCatalogLink(P('w'), P('y')); return true } catch { return false } }
      const found = async () => (await searchBottles(name)).results.some(r => r.id === P('w'))
      ok(await picks() && await found(), 'live: pickable and found')
      const ret = await deliver([[
        { op: 'retire', type: 'year', id: P('y'), seen: await lastOf('year', P('y')) },
        { op: 'retire', type: 'wine', id: P('w'), seen: await lastOf('wine', P('w')) },
      ]])
      const entry = (await loadEntries([{ productId: P('w'), vintageId: P('y') }])).size
      ok(ret.acks[0].json.outcome === 'applied' && !await picks() && !await found() && entry === 1, 'retired: not pickable, not found; the linked bottle still reads its entry')
      const un = await deliver([[
        { op: 'unretire', type: 'wine', id: P('w'), seen: await lastOf('wine', P('w')) },
        { op: 'unretire', type: 'year', id: P('y'), seen: await lastOf('year', P('y')) },
      ]])
      ok(un.acks[0].json.outcome === 'applied' && await picks() && await found(), 'unretired: pickable and found again')
      // `unknown` (§ 7.3): the release's backfill run verbatim against the table as it was (a
      // temp table shadows it), then such a report on the pull.
      const fill = readFileSync(new URL('../../prisma/migrations/20261201090000_catalog_report_resolution/migration.sql', import.meta.url), 'utf8')
        .split('\n').find(l => l.startsWith(`UPDATE "catalog_review_items" SET "resolution" = 'unknown'`))!
      await A.query('BEGIN')
      await A.query(`CREATE TEMP TABLE catalog_review_items (id int, resolved_at timestamptz, resolution varchar(16)) ON COMMIT DROP`)
      await A.query(`INSERT INTO catalog_review_items VALUES (1, now(), NULL), (2, NULL, NULL)`)
      await A.query(fill)
      const bf = (await A.query(`SELECT id, resolution FROM catalog_review_items ORDER BY id`)).rows
      await A.query('ROLLBACK')
      ok(bf[0].resolution === 'unknown' && bf[1].resolution === null, 'the backfill: a report closed before the release → unknown, an open one untouched', bf)
      const rid = (await tx(async () => {
        const r = await q(`INSERT INTO catalog_review_items (entity_type, entity_id, reason, abv) VALUES ('vintage', $1, 'user-abv', 12) RETURNING id`, [P('y')])
        await q(`UPDATE catalog_review_items SET resolved_at = now(), resolution = 'unknown' WHERE id = $1`, [r[0].id])
        return r[0].id as number
      }))
      const pulled = (await call('entities', `/api/catalog/v1/entities?type=report&ids=${rid}`)).json.entities[0]
      ok(pulled?.resolution === 'unknown' && pulled.note === null, 'on the pull: resolution unknown, note null', pulled)
    }
    // § 7.2 a purge from before the feed: seeded at n = 0 (the documented seed), listed on
    // /purged, not after 0, and a create of that id is refused `purged`.
    {
      const seeded = id('eseed')
      await q(`INSERT INTO catalog_purged (entity_type, entity_id, n) VALUES ('producer', $1, 0) ON CONFLICT DO NOTHING`, [seeded])
      const all = (await call('purged', '/api/catalog/v1/purged')).json.purged
      const after0 = (await call('purged', '/api/catalog/v1/purged?after=0')).json.purged
      ok(all.some((p: Json) => p.id === seeded && p.n === 0) && !after0.some((p: Json) => p.id === seeded), 'a seeded pre-feed purge: on /purged at n 0, not after 0')
      const d = await deliver([[{ op: 'upsert', type: 'producer', id: seeded, seen: null, name: 'TI Eighteen Seed' }]])
      ok(d.acks[0].json.outcome === 'refused' && d.acks[0].json.errors[0].code === 'purged', 'a create of the seeded id → refused purged', d.acks[0].json)
    }
  }

  // ── § 19 ───────────────────────────────────────────────────────────────────────────
  // The purge guard (the data side's review § 6, ruled 2026-12-02): a purge never takes a merge
  // pointer with it. Each refusal leaves the links, the entries, the feed and the purge list as
  // they were, and a later unmerge still restores everything.
  console.log('§ 19 the purge guard')
  {
    const { gatedTx } = await import('./lib/gatedTx.mts')
    const { purgeProduct, purgeVintage, PurgeRefused } = await import('../../lib/catalogWrite.ts')
    type T = Parameters<typeof purgeProduct>[0]
    const G = (x: string) => id(`g${x}`)
    const L = (t: string, x: string) => lastOf(t, G(x))
    const d0 = await deliver([[
      { op: 'upsert', type: 'producer', id: G('p1'), seen: null, name: 'TI PG Lead' },
      { op: 'upsert', type: 'producer', id: G('p2'), seen: null, name: 'TI PG Other' },
      { op: 'upsert', type: 'wine', id: G('w1'), seen: null, name: 'TI PG One', producers: [{ id: G('p1'), role: 'lead' }] },
      { op: 'upsert', type: 'wine', id: G('w2'), seen: null, name: 'TI PG Two', producers: [{ id: G('p2'), role: 'lead' }] },
      { op: 'upsert', type: 'wine', id: G('w3'), seen: null, name: 'TI PG Three', producers: [{ id: G('p2'), role: 'lead' }] },
      { op: 'upsert', type: 'year', id: G('y1'), seen: null, wine: G('w1'), year: 2019 },
      { op: 'upsert', type: 'year', id: G('y2'), seen: null, wine: G('w2'), year: 2019 },
      { op: 'upsert', type: 'year', id: G('y5'), seen: null, wine: G('w3'), year: 2019 },
      { op: 'upsert', type: 'year', id: G('y6'), seen: null, wine: G('w3'), year: 2018 },
    ]])
    ok(d0.acks[0].json.outcome === 'applied', 'the fixtures delivered', d0.acks[0].json)
    await tx(async () => {
      await q(`INSERT INTO wines (id, session_id, origin, name, producer, vintage, style, product_id, vintage_id) VALUES ($1, NULL, 'standalone', 'stale', 'stale', 'xx', 'red', $2, $3)`,
        [G('b1'), G('w1'), G('y1')])
      await q(`INSERT INTO bookmarks (user_id, wine_id, product_id, vintage_id, name, producer, vintage) VALUES ($1, $2, $3, $4, 'stale', 'stale', 'xx')`, [user, G('b1'), G('w1'), G('y1')])
    })
    const d1 = await deliver([[
      { op: 'merge', type: 'wine', id: G('w1'), into: G('w2'), seen: await L('wine', 'w1') },
      { op: 'merge', type: 'year', id: G('y1'), into: G('y2'), seen: await L('year', 'y1') },
      { op: 'merge', type: 'year', id: G('y6'), into: G('y5'), seen: await L('year', 'y6') },
    ]])
    ok(d1.acks[0].json.outcome === 'applied', 'merged: a wine with its year into another wine\'s, and a year into another year of its own wine', d1.acks[0].json)
    const snap = async () => JSON.stringify({
      bottle: (await q(`SELECT product_id, vintage_id, name FROM wines WHERE id = $1`, [G('b1')]))[0],
      save: (await q(`SELECT product_id, vintage_id, name FROM bookmarks WHERE user_id = $1 AND wine_id = $2`, [user, G('b1')]))[0],
      entries: await q(`SELECT id, status, links_to FROM wine_products WHERE id = ANY($1) UNION ALL SELECT id, status, links_to FROM wine_vintages WHERE id = ANY($2) ORDER BY id`,
        [[G('w1'), G('w2'), G('w3')], [G('y1'), G('y2'), G('y5'), G('y6')]]),
      feed: await counter(),
      purged: (await q(`SELECT count(*)::int AS n FROM catalog_purged`))[0].n,
    })
    const before = await snap()
    for (const [label, fn, why] of [
      ['the merged-away wine', (t: T) => purgeProduct(t, G('w1')), /the wine is merged away/],
      ['the merged-away year', (t: T) => purgeVintage(t, G('y1')), /a year is merged away/],
      ['a wine whose year is merged away', (t: T) => purgeProduct(t, G('w3')), /a year is merged away/],
      ['the survivor wine', (t: T) => purgeProduct(t, G('w2')), /a merge points at the wine/],
      ['the survivor year', (t: T) => purgeVintage(t, G('y2')), /a merge points at a year/],
      ['the year another year of its wine merged into', (t: T) => purgeVintage(t, G('y5')), /a merge points at a year/],
    ] as const) {
      let err: unknown = null
      try { await gatedTx(prisma, fn, { timeout: 30_000 }) } catch (e) { err = e }
      ok(err instanceof PurgeRefused && why.test((err as Error).message), `a purge of ${label} → refused (${(err as Error | null)?.message})`)
    }
    ok(await snap() === before, 'every refused purge left the links, the entries, the feed and the purge list as they were')
    const d2 = await deliver([[
      { op: 'unmerge', type: 'year', id: G('y1'), seen: await L('year', 'y1') },
      { op: 'unmerge', type: 'wine', id: G('w1'), seen: await L('wine', 'w1') },
      { op: 'unmerge', type: 'year', id: G('y6'), seen: await L('year', 'y6') },
    ]])
    ok(d2.acks[0].json.outcome === 'applied', 'a later unmerge of all three', d2.acks[0].json)
    const b = (await q(`SELECT product_id, vintage_id, name FROM wines WHERE id = $1`, [G('b1')]))[0]
    const k = (await q(`SELECT product_id, vintage_id, name FROM bookmarks WHERE user_id = $1 AND wine_id = $2`, [user, G('b1')]))[0]
    ok(b.product_id === G('w1') && b.vintage_id === G('y1') && b.name === 'TI PG One' && k.product_id === G('w1') && k.vintage_id === G('y1') && k.name === 'TI PG One',
      'the unmerge restores everything: the bottle and the save read the loser again, their links as they were', { b, k })
    // The guard refuses pointers only: once nothing points at it, the year is purged.
    await gatedTx(prisma, t => purgeVintage(t, G('y6')), { timeout: 30_000 })
    ok((await q(`SELECT count(*)::int AS n FROM wine_vintages WHERE id = $1`, [G('y6')]))[0].n === 0
      && (await q(`SELECT count(*)::int AS n FROM catalog_purged WHERE entity_type = 'year' AND entity_id = $1`, [G('y6')]))[0].n === 1,
      'an unmerged year nothing points at: purged, on the purge list')
  }

  // ── § 20 ───────────────────────────────────────────────────────────────────────────
  // Merge chains (the data side keeps them, 2026-12-02): A into B, later B into C, later C into
  // D, each a delivery of its own, and nobody re-points A. Reads, picks, bottles, saves and
  // search resolve through the whole chain; an unmerge in the middle (B) puts A and B back
  // under B by itself, while C stays under D.
  console.log('§ 20 merge chains')
  {
    const { loadEntries } = await import('../../lib/catalogEntries.ts')
    const { resolveCatalogLink } = await import('../../lib/catalogWrite.ts')
    const { searchBottles } = await import('../../lib/catalogSearch.ts')
    const C = (x: string) => id(`c${x}`)
    const L = (t: string, x: string) => lastOf(t, C(x))
    const word = (x: string) => `chain${x}${RUN}`
    const W = ['a', 'b', 'c', 'd'] as const
    const d0 = await deliver([[
      { op: 'upsert', type: 'producer', id: C('p'), seen: null, name: 'TI Chain Producer' },
      ...W.map(x => ({ op: 'upsert', type: 'wine', id: C(`w${x}`), seen: null, name: `TI Chain ${word(x)}`, producers: [{ id: C('p'), role: 'lead' }] })),
      ...W.map(x => ({ op: 'upsert', type: 'year', id: C(`y${x}`), seen: null, wine: C(`w${x}`), year: 2019 })),
    ]])
    ok(d0.acks[0].json.outcome === 'applied', 'four wines, a year each', d0.acks[0].json)
    await tx(async () => {
      for (const x of ['a', 'b', 'c']) {
        await q(`INSERT INTO wines (id, session_id, origin, name, producer, vintage, style, product_id, vintage_id) VALUES ($1, NULL, 'standalone', 'stale', 'stale', 'xx', 'red', $2, $3)`,
          [C(`b${x}`), C(`w${x}`), C(`y${x}`)])
      }
      await q(`INSERT INTO bookmarks (user_id, wine_id, product_id, vintage_id, name, producer, vintage) VALUES ($1, $2, $3, $4, 'stale', 'stale', 'xx')`, [user, C('ba'), C('wa'), C('ya')])
    })
    const step = async (loser: string, into: string) => {
      const d = await deliver([[
        { op: 'merge', type: 'wine', id: C(`w${loser}`), into: C(`w${into}`), seen: await L('wine', `w${loser}`) },
        { op: 'merge', type: 'year', id: C(`y${loser}`), into: C(`y${into}`), seen: await L('year', `y${loser}`) },
      ]])
      ok(d.acks[0].json.outcome === 'applied', `merge ${loser.toUpperCase()} into ${into.toUpperCase()} (its year with it)`, d.acks[0].json)
    }
    await step('a', 'b'); await step('b', 'c'); await step('c', 'd')
    const pointers = async () => {
      const r = await call('entities', `/api/catalog/v1/entities?type=wine&ids=${W.map(x => C(`w${x}`)).join(',')}`)
      return Object.fromEntries(r.json.entities.map((e: Json) => [e.id, e.linksTo]))
    }
    const label = async (x: string) => (await q(`SELECT name FROM wines WHERE id = $1`, [C(`b${x}`)]))[0].name
    const saved = async () => (await q(`SELECT name, product_id, vintage_id FROM bookmarks WHERE user_id = $1 AND wine_id = $2`, [user, C('ba')]))[0]
    const entry = async () => (await loadEntries([{ productId: C('wa'), vintageId: C('ya') }])).get(`${C('wa')}|${C('ya')}`)
    const found = async () => (await searchBottles(word('a'))).results.map(r => r.id)
    let p = await pointers()
    ok(p[C('wa')] === C('wb') && p[C('wb')] === C('wc') && p[C('wc')] === C('wd') && p[C('wd')] === null, 'the pull shows the chain as stored: A → B → C → D, A never re-pointed', p)
    ok(await label('a') === `TI Chain ${word('d')}` && await label('b') === `TI Chain ${word('d')}` && await label('c') === `TI Chain ${word('d')}`,
      'bottles of A, B and C read D (three, two and one steps)')
    let k = await saved()
    ok(k.name === `TI Chain ${word('d')}` && k.product_id === C('wa') && k.vintage_id === C('ya'), 'a save of A reads D, its stored link kept', k)
    let e = await entry()
    ok(e?.productId === C('wd') && e?.vintageId === C('yd') && e?.name === `TI Chain ${word('d')}`, 'the entry read of A resolves to D and its year', e)
    let pick = await resolveCatalogLink(C('wa'), C('ya'))
    ok(pick.productId === C('wd') && pick.vintageId === C('yd'), 'a pick of A follows the chain to D', pick)
    let hits = await found()
    ok(hits[0] === C('wd') && !hits.some(h => [C('wa'), C('wb'), C('wc')].includes(h)), `searching A's own word finds D, never a merged-away id (${hits.join(',')})`)

    // The unmerge in the middle: B (and its year) back. A still points at B and is under B again.
    const d4 = await deliver([[
      { op: 'unmerge', type: 'year', id: C('yb'), seen: await L('year', 'yb') },
      { op: 'unmerge', type: 'wine', id: C('wb'), seen: await L('wine', 'wb') },
    ]])
    ok(d4.acks[0].json.outcome === 'applied', 'unmerge B (and its year), the middle of the chain', d4.acks[0].json)
    p = await pointers()
    ok(p[C('wa')] === C('wb') && p[C('wb')] === null && p[C('wc')] === C('wd'), 'the pull: A → B, B live, C → D', p)
    ok(await label('a') === `TI Chain ${word('b')}` && await label('b') === `TI Chain ${word('b')}` && await label('c') === `TI Chain ${word('d')}`,
      'bottles of A and B read B again; C\'s still read D')
    k = await saved()
    ok(k.name === `TI Chain ${word('b')}` && k.product_id === C('wa'), 'the save of A reads B', k)
    e = await entry()
    ok(e?.productId === C('wb') && e?.vintageId === C('yb'), 'the entry read of A resolves to B', e)
    pick = await resolveCatalogLink(C('wa'), C('ya'))
    ok(pick.productId === C('wb') && pick.vintageId === C('yb'), 'a pick of A lands on B', pick)
    hits = await found()
    // A's word matches A exactly (now resolving to B, first); a short answer is widened by the
    // typo pass, so D (one letter off: "chaind…") may follow it, ranked below.
    ok(hits[0] === C('wb') && !hits.some(h => [C('wa'), C('wc')].includes(h)), `searching A's word finds B first (${hits.join(',')})`)
  }

  // ── cleanup: this run's import fixtures (journalled purges, like § 7) ──────────────────
  await tx(async () => {
    const like = `ti${RUN}%`
    await q(`DELETE FROM users WHERE email = ANY($1)`, [[`ti-${RUN}@verre.test`, `ti2-${RUN}@verre.test`]])
    await q(`DELETE FROM wines WHERE id LIKE $1`, [like])
    await q(`DELETE FROM catalog_review_items WHERE entity_id LIKE $1`, [like])
    await q(`DELETE FROM product_eans WHERE product_id LIKE $1`, [like])
    await q(`UPDATE wine_vintages SET links_to = NULL, status = 'confirmed' WHERE id LIKE $1 AND links_to IS NOT NULL`, [like])
    await q(`DELETE FROM wine_vintages WHERE id LIKE $1`, [like])
    await q(`DELETE FROM catalog_search_docs WHERE product_id LIKE $1`, [like])
    await q(`DELETE FROM wine_products WHERE id LIKE $1`, [like])
    await q(`DELETE FROM catalog_search_producer_docs WHERE producer_id LIKE $1`, [like])
    await q(`DELETE FROM producers WHERE id LIKE $1`, [like])
  }, '{"kind":"app","actor":"staff"}')
} finally {
  await A.end()
  await prisma.$disconnect()
}

console.log(`\n${pass} passed, ${failures.length} failed`)
if (failures.length) { for (const f of failures) console.log(`  - ${f}`); process.exit(1) }
process.exit(0)
