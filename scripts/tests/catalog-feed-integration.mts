// The catalogue change journal (migration 20261201090300; catalogue import build plan § 2.4;
// contract v1 § 7.1) against a REAL Postgres: what every trigger kind writes, bookkeeping
// that writes nothing, the sets (producers, EANs) as wine updates, a year move, reports
// (open, close, a derived close, delete), coalescing and causal order inside a transaction,
// origins, the latest number per entity, purges, an import's receipt, and the numbering at
// COMMIT under concurrency (commit order, a reader between commits, a held counter, a
// rollback after allocation leaves no gap, refusal above READ COMMITTED, savepoints).
// The guards and TRUNCATE refusals themselves: catalog-schema-integration.mjs § 24; here,
// that a refusal journals nothing.
//
// Plain `pg` clients (not Prisma): the concurrency cases need several connections whose
// COMMITs the test orders by hand. Fixture ids are unique per run (`tf<run>…`) and every
// fixture is purged at the end (purges are journalled and recorded, by design).
//
//   DATABASE_URL=postgres://… npx tsx scripts/tests/catalog-feed-integration.mts
import pg from 'pg'

const url = process.env.DATABASE_URL
if (!url) { console.error('DATABASE_URL is required'); process.exit(2) }

const RUN = Math.random().toString(36).slice(2, 7)
const P = `tf${RUN}`
const id = (s: string) => `${P}${s}`

let pass = 0
const failures: string[] = []
function ok(cond: unknown, label: string) {
  if (cond) { pass++; console.log(`  ok   ${label}`) } else { failures.push(label); console.log(`  FAIL ${label}`) }
}

type Entry = { n: number; entity_type: string; entity_id: string; op: string; origin_kind: string; origin_actor: string | null; origin_session: string | null; origin_batch: number | null; origin_pos: number[] | null }

async function conn() {
  const c = new pg.Client({ connectionString: url })
  await c.connect()
  await c.query(`SET TimeZone = 'UTC'`)
  return c
}
const counter = async (c: pg.Client) => Number((await c.query(`SELECT n FROM catalog_feed_counter`)).rows[0].n)
const since = async (c: pg.Client, n0: number): Promise<Entry[]> =>
  (await c.query(`SELECT n::int AS n, entity_type, entity_id, op, origin_kind, origin_actor, origin_session, origin_batch, origin_pos
                    FROM catalog_feed WHERE n > $1 ORDER BY n`, [n0])).rows
// "wine:w1:create producer:p1:update …", the run prefix stripped
const fmt = (es: Entry[]) => es.map(e => `${e.entity_type}:${e.entity_id.startsWith(P) ? e.entity_id.slice(P.length) : 'R'}:${e.op}`).join(' ')

// One transaction on `c`; returns the entries it committed.
async function tx(c: pg.Client, fn: (c: pg.Client) => Promise<unknown>, opts: { origin?: unknown } = {}): Promise<Entry[]> {
  const n0 = await counter(c)
  await c.query('BEGIN')
  try {
    if (opts.origin !== undefined) await c.query(`SELECT set_config('verre.catalog_origin', $1, true)`, [typeof opts.origin === 'string' ? opts.origin : JSON.stringify(opts.origin)])
    await fn(c)
    await c.query('COMMIT')
  } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e }
  return since(c, n0)
}
const sql = (c: pg.Client, text: string, params: unknown[] = []) => c.query(text, params)

// A wine always commits with its lead producer (the deferred lead check).
const wineSql = (wid: string, lead: string, scope = 'shared') => async (c: pg.Client) => {
  await sql(c, `INSERT INTO wine_products (id,name,scope,status) VALUES ($1,$2,$3,'confirmed')`, [wid, `${wid} name`, scope])
  await sql(c, `INSERT INTO product_producers (product_id,producer_id,role) VALUES ($1,$2,'lead')`, [wid, lead])
}
// A valid GTIN-13 (the CHECK verifies the check digit), unique per run.
function ean13(seed: number): string {
  const body = `29${String(Date.now() % 1e7).padStart(7, '0')}${String(seed).padStart(3, '0')}`.slice(0, 12)
  const sum = [...body].reduce((s, d, i) => s + Number(d) * (i % 2 === 0 ? 1 : 3), 0)
  return body + String((10 - (sum % 10)) % 10)
}

async function refusal(c: pg.Client, label: string, fn: (c: pg.Client) => Promise<unknown>, expect: string) {
  const n0 = await counter(c)
  let msg = 'accepted'
  await c.query('BEGIN')
  try { await fn(c); await c.query('COMMIT') } catch (e) { msg = String((e as Error).message); await c.query('ROLLBACK').catch(() => {}) }
  ok(msg.includes(expect) && await counter(c) === n0 && (await since(c, n0)).length === 0, `${label}: refused, nothing journalled (${msg.split('\n')[0]})`)
}

async function main() {
  const A = await conn()
  const users = await sql(A, `INSERT INTO users (id,name,email,updated_at,created_at) VALUES
    ((SELECT COALESCE(max(id),900000)+1 FROM users WHERE id >= 900000 AND id < 901000), 'Feed', $1, now(), now()) RETURNING id`, [`feed-${RUN}@example.invalid`])
  const U = users.rows[0].id as number

  console.log('\n1. Producers: create, bookkeeping, update, the lifecycle, delete')
  let es = await tx(A, c => sql(c, `INSERT INTO producers (id,name,status) VALUES ($1,'P One','confirmed'),($2,'P Two','confirmed'),($3,'P Three','confirmed')`, [id('p1'), id('p2'), id('p3')]))
  ok(fmt(es) === 'producer:p1:create producer:p2:create producer:p3:create', `one INSERT of three: three creates, in id order (${fmt(es)})`)
  ok(es.every(e => e.origin_kind === 'other' && e.origin_actor === null && e.origin_session === null && e.origin_pos === null), 'no origin set: other, no actor, no positions')
  const up0 = (await sql(A, `SELECT updated_at::text AS u FROM producers WHERE id=$1`, [id('p1')])).rows[0].u
  es = await tx(A, c => sql(c, `UPDATE producers SET added_by=$2, curated_by=$2 WHERE id=$1`, [id('p1'), U]))
  const up1 = (await sql(A, `SELECT updated_at::text AS u FROM producers WHERE id=$1`, [id('p1')])).rows[0].u
  ok(es.length === 0 && up1 === up0, `bookkeeping only (added_by, curated_by): no entry, updated_at kept (${fmt(es)})`)
  es = await tx(A, c => sql(c, `UPDATE producers SET name = name WHERE id=$1`, [id('p1')]))
  ok(es.length === 0, 'an UPDATE that changes nothing: no entry')
  es = await tx(A, c => sql(c, `UPDATE producers SET region='Wachau' WHERE id=$1`, [id('p1')]))
  ok(fmt(es) === 'producer:p1:update', `an exported field: update (${fmt(es)})`)
  es = await tx(A, c => sql(c, `UPDATE producers SET status='linked', links_to=$2 WHERE id=$1`, [id('p1'), id('p2')]))
  ok(fmt(es) === 'producer:p1:merge', `into linked: merge (${fmt(es)})`)
  es = await tx(A, c => sql(c, `UPDATE producers SET links_to=$2 WHERE id=$1`, [id('p1'), id('p3')]))
  ok(fmt(es) === 'producer:p1:merge', `a re-point (linked, new pointer): merge (${fmt(es)})`)
  es = await tx(A, c => sql(c, `UPDATE producers SET status='confirmed', links_to=NULL WHERE id=$1`, [id('p1')]))
  ok(fmt(es) === 'producer:p1:unmerge', `out of linked: unmerge (${fmt(es)})`)
  es = await tx(A, c => sql(c, `UPDATE producers SET status='rejected' WHERE id=$1`, [id('p1')]))
  ok(fmt(es) === 'producer:p1:retire', `into rejected: retire (${fmt(es)})`)
  es = await tx(A, c => sql(c, `UPDATE producers SET status='provisional' WHERE id=$1`, [id('p1')]))
  ok(fmt(es) === 'producer:p1:unretire', `out of rejected: unretire (${fmt(es)})`)
  es = await tx(A, c => sql(c, `UPDATE producers SET status='archived' WHERE id=$1`, [id('p1')]))
  ok(fmt(es) === 'producer:p1:update', `another status change: update (${fmt(es)})`)
  es = await tx(A, c => sql(c, `UPDATE producers SET status='linked', links_to=$2 WHERE id=$1`, [id('p3'), id('p2')]))
  es = await tx(A, c => sql(c, `UPDATE producers SET status='rejected', links_to=NULL WHERE id=$1`, [id('p3')]))
  ok(fmt(es) === 'producer:p3:unmerge', `linked straight to rejected: unmerge (the order merge > unmerge > retire) (${fmt(es)})`)

  console.log('\n2. Wines: shared journalled, owned never; a wine with its lead is one create')
  es = await tx(A, wineSql(id('w1'), id('p2')))
  ok(fmt(es) === 'wine:w1:create', `a wine and its lead row in one transaction: one create (the set's update coalesced) (${fmt(es)})`)
  es = await tx(A, wineSql(id('w2'), id('p2')))
  es = await tx(A, wineSql(id('wo'), id('p2'), 'owned'))
  ok(es.length === 0, `an owned wine: nothing (${fmt(es)})`)
  es = await tx(A, async c => {
    await sql(c, `UPDATE wine_products SET name='Owned renamed' WHERE id=$1`, [id('wo')])
    await sql(c, `INSERT INTO wine_vintages (id,product_id,year,status) VALUES ($1,$2,2010,'provisional')`, [id('yo'), id('wo')])
    await sql(c, `INSERT INTO product_producers (product_id,producer_id,role) VALUES ($1,$2,'collaborator')`, [id('wo'), id('p1')])
  })
  ok(es.length === 0, `an owned wine's update, year and producer set: nothing (${fmt(es)})`)
  es = await tx(A, c => sql(c, `UPDATE wine_products SET added_by=$2 WHERE id=$1`, [id('w1'), U]))
  ok(es.length === 0, 'a shared wine, bookkeeping only: nothing')
  for (const [col, val] of [['name', 'W renamed'], ['style', 'dessert'], ['colour', 'white'], ['sparkling', 'true'], ['abv', '12.50'], ['grapes', '{Riesling}'],
    ['region', 'Kamptal'], ['country', 'AT'], ['description', 'Dry'], ['vinification', 'Steel'], ['category', 'wine']] as const) {
    const before = await counter(A)
    await tx(A, c => sql(c, `UPDATE wine_products SET ${col} = $2 WHERE id=$1`, [id('w1'), val]))
    const got = await since(A, before)
    if (col === 'category') ok(got.length === 0, 'category set to its own value: nothing')
    else ok(fmt(got) === 'wine:w1:update', `wine ${col}: update (${fmt(got)})`)
  }

  console.log('\n3. Years: create, update, a move (a year update, not a wine one), the lifecycle')
  es = await tx(A, c => sql(c, `INSERT INTO wine_vintages (id,product_id,year,status) VALUES ($1,$3,2019,'confirmed'),($2,$3,2020,'confirmed')`, [id('y1'), id('y2'), id('w1')]))
  ok(fmt(es) === 'year:y1:create year:y2:create', `two years: two creates (${fmt(es)})`)
  for (const [col, val] of [['year', '2018'], ['abv', '13.00']] as const) {
    const got = await tx(A, c => sql(c, `UPDATE wine_vintages SET ${col} = $2 WHERE id=$1`, [id('y1'), val]))
    ok(fmt(got) === 'year:y1:update', `year ${col}: update (${fmt(got)})`)
  }
  es = await tx(A, c => sql(c, `UPDATE wine_vintages SET grapes_override = true WHERE id=$1`, [id('y1')]))
  ok(fmt(es) === 'year:y1:update', `year grapesOverride: update (${fmt(es)})`)
  es = await tx(A, c => sql(c, `UPDATE wine_vintages SET grapes = '{Riesling}' WHERE id=$1`, [id('y1')]))
  ok(fmt(es) === 'year:y1:update', `year grapes: update (${fmt(es)})`)
  es = await tx(A, c => sql(c, `UPDATE wine_vintages SET product_id=$2 WHERE id=$1`, [id('y2'), id('w2')]))
  ok(fmt(es) === 'year:y2:update', `a move: the year's update only (${fmt(es)})`)
  es = await tx(A, c => sql(c, `UPDATE wine_vintages SET status='linked', links_to=$2 WHERE id=$1`, [id('y1'), id('y2')]))
  ok(fmt(es) === 'year:y1:merge', `a year merge (${fmt(es)})`)
  es = await tx(A, c => sql(c, `UPDATE wine_vintages SET status='confirmed', links_to=NULL WHERE id=$1`, [id('y1')]))
  ok(fmt(es) === 'year:y1:unmerge', `a year unmerge (${fmt(es)})`)
  es = await tx(A, c => sql(c, `UPDATE wine_products SET status='rejected' WHERE id=$1`, [id('w2')]))
  ok(fmt(es) === 'wine:w2:retire', `a wine retire (${fmt(es)})`)

  console.log('\n4. The sets: a producer link or an EAN is an update of each shared wine it names')
  es = await tx(A, c => sql(c, `INSERT INTO product_producers (product_id,producer_id,role) VALUES ($1,$2,'collaborator')`, [id('w1'), id('p1')]))
  ok(fmt(es) === 'wine:w1:update', `a collaborator added: the wine's update, not the producer's (${fmt(es)})`)
  es = await tx(A, async c => {
    await sql(c, `UPDATE product_producers SET role='collaborator' WHERE product_id=$1 AND producer_id=$2`, [id('w1'), id('p2')])
    await sql(c, `UPDATE product_producers SET role='lead' WHERE product_id=$1 AND producer_id=$2`, [id('w1'), id('p1')])
  })
  ok(fmt(es) === 'wine:w1:update', `a lead swap (demote, then promote): one update (${fmt(es)})`)
  es = await tx(A, c => sql(c, `DELETE FROM product_producers WHERE product_id=$1 AND producer_id=$2`, [id('w1'), id('p2')]))
  ok(fmt(es) === 'wine:w1:update', `a collaborator removed: update (${fmt(es)})`)
  const E1 = ean13(1), E2 = ean13(2)
  es = await tx(A, c => sql(c, `INSERT INTO product_eans (ean,product_id) VALUES ($1,$3),($2,$3)`, [E1, E2, id('w1')]))
  ok(fmt(es) === 'wine:w1:update', `two EANs added in one statement: one update (${fmt(es)})`)
  es = await tx(A, c => sql(c, `UPDATE product_eans SET last_seen = now() + interval '1 day' WHERE ean=$1`, [E1]))
  ok(es.length === 0, 'an EAN seen again (last_seen): nothing')
  es = await tx(A, c => sql(c, `UPDATE product_eans SET product_id=$2 WHERE ean=$1`, [E1, id('w2')]))
  ok(fmt(es) === 'wine:w1:update wine:w2:update', `an EAN moved: both owners (${fmt(es)})`)
  es = await tx(A, c => sql(c, `UPDATE product_eans SET product_id=$2 WHERE ean=$1`, [E2, id('wo')]))
  ok(fmt(es) === 'wine:w1:update', `an EAN moved to an owned wine: the shared owner only (${fmt(es)})`)
  es = await tx(A, c => sql(c, `DELETE FROM product_eans WHERE ean = ANY($1)`, [[E1, E2]]))
  ok(fmt(es) === 'wine:w2:update', `EANs deleted: the shared owner's update (${fmt(es)})`)

  console.log('\n5. Alcohol reports: open, close, a derived close, delete; other reasons never')
  es = await tx(A, c => sql(c, `INSERT INTO catalog_review_items (entity_type,entity_id,reason) VALUES ('vintage',$1,'user-mint')`, [id('y2')]))
  ok(es.length === 0, 'a user-mint item: nothing')
  es = await tx(A, c => sql(c, `INSERT INTO catalog_review_items (entity_type,entity_id,reason,abv,reported_by) VALUES ('vintage',$1,'user-abv',12,$2)`, [id('y2'), U]))
  const rep1 = es[0]?.entity_id
  ok(es.length === 1 && es[0].entity_type === 'report' && es[0].op === 'open' && /^\d+$/.test(rep1), `a report: open, its id as text (${JSON.stringify(es.map(e => [e.entity_type, e.entity_id, e.op]))})`)
  es = await tx(A, c => sql(c, `UPDATE catalog_review_items SET reported_by = NULL WHERE id = $1::int`, [rep1]))
  ok(es.length === 0, 'the reporter cleared (SET NULL): nothing')
  es = await tx(A, c => sql(c, `UPDATE wine_vintages SET abv = 11.5 WHERE id=$1`, [id('y2')]),
    { origin: { kind: 'import', session: 'sx', batch: 4, pos: [7] } })
  // The settle runs as an AFTER ROW trigger, so the report's entry may come before the year's
  // (one transaction: a reader sees both or neither, each with its current state).
  const yr = es.find(x => x.entity_type === 'year'), cl = es.find(x => x.entity_type === 'report')
  ok(es.length === 2 && yr?.op === 'update' && yr.entity_id === id('y2') && JSON.stringify(yr.origin_pos) === '[7]' && cl?.op === 'close' && cl.entity_id === rep1
     && JSON.stringify(cl.origin_pos) === '[]' && es.every(x => x.origin_kind === 'import' && x.origin_session === 'sx' && x.origin_batch === 4),
    `a delivered alcohol settles the report: the year's update at its position, the report's close DERIVED (positions []) (${fmt(es)} ${JSON.stringify(es.map(x => x.origin_pos))})`)
  es = await tx(A, async c => {
    await sql(c, `INSERT INTO catalog_review_items (entity_type,entity_id,reason,abv) VALUES ('vintage',$1,'user-abv',9)`, [id('y1')])
    await sql(c, `UPDATE catalog_review_items SET resolved_at = now(), resolution = 'not-taken', note = 'no' WHERE entity_id=$1 AND reason='user-abv' AND resolved_at IS NULL`, [id('y1')])
  })
  ok(fmt(es) === 'report:R:open report:R:close' && es[0].entity_id === es[1].entity_id, `open then close in one transaction: both, in order (${fmt(es)})`)
  const rep2 = es[0]?.entity_id
  es = await tx(A, c => sql(c, `DELETE FROM catalog_review_items WHERE id = $1::int`, [rep2]))
  const pr = (await sql(A, `SELECT n::int AS n FROM catalog_purged WHERE entity_type='report' AND entity_id=$1`, [rep2])).rows[0]
  ok(fmt(es) === 'report:R:delete' && pr?.n === es[0].n, `a report deleted: delete, and purged with its number (${fmt(es)} ${JSON.stringify(pr)})`)

  console.log('\n6. Coalescing and causal order inside one transaction')
  es = await tx(A, async c => {
    await sql(c, `SELECT set_config('verre.catalog_origin', $1, true)`, [JSON.stringify({ kind: 'import', session: 'sx', batch: 5, pos: [1] })])
    await sql(c, `INSERT INTO producers (id,name,status) VALUES ($1,'P Four','provisional')`, [id('p4')])
    await sql(c, `SELECT set_config('verre.catalog_origin', $1, true)`, [JSON.stringify({ kind: 'import', session: 'sx', batch: 5, pos: [3] })])
    await sql(c, `UPDATE producers SET region='Mosel' WHERE id=$1`, [id('p4')])
    await sql(c, `SELECT set_config('verre.catalog_origin', $1, true)`, [JSON.stringify({ kind: 'import', session: 'sx', batch: 5, pos: [2, 3] })])
    await sql(c, `UPDATE producers SET website='https://p4.example' WHERE id=$1`, [id('p4')])
  })
  ok(fmt(es) === 'producer:p4:create' && JSON.stringify(es[0].origin_pos) === '[1,2,3]', `create, update, update: one create, the positions joined (${fmt(es)} ${JSON.stringify(es[0]?.origin_pos)})`)
  es = await tx(A, async c => {
    await sql(c, `UPDATE producers SET region='Saar' WHERE id=$1`, [id('p4')])
    await sql(c, `UPDATE producers SET status='linked', links_to=$2 WHERE id=$1`, [id('p4'), id('p2')])
    await sql(c, `UPDATE producers SET name='P Four b' WHERE id=$1`, [id('p4')])
    await sql(c, `UPDATE producers SET status='confirmed', links_to=NULL WHERE id=$1`, [id('p4')])
    await sql(c, `UPDATE producers SET region='Ruwer' WHERE id=$1`, [id('p4')])
    await sql(c, `UPDATE producers SET region='Nahe' WHERE id=$1`, [id('p4')])
  })
  ok(fmt(es) === 'producer:p4:update producer:p4:merge producer:p4:update producer:p4:unmerge producer:p4:update', `update, merge, update, unmerge, update, update: every transition kept in order, only the repeat coalesced (${fmt(es)})`)
  const ns = es.map(e => e.n)
  ok(ns.every((n, i) => i === 0 || n === ns[i - 1] + 1), `numbers contiguous inside the transaction (${ns.join(',')})`)
  const last = (await sql(A, `SELECT n::int AS n FROM catalog_entity_last WHERE entity_type='producer' AND entity_id=$1`, [id('p4')])).rows[0]
  ok(last?.n === ns[ns.length - 1], `catalog_entity_last holds the entity's highest number (${JSON.stringify(last)})`)

  console.log('\n7. Origins')
  const originOf = async (origin: unknown, name: string) => (await tx(A, c => sql(c, `UPDATE producers SET name=$2 WHERE id=$1`, [id('p2'), name]), { origin }))[0]
  let e = await originOf({ kind: 'app', actor: 'user' }, 'o1')
  ok(e?.origin_kind === 'app' && e.origin_actor === 'user' && e.origin_pos === null && e.origin_session === null, `app user (${JSON.stringify(e)})`)
  e = await originOf({ kind: 'app', actor: 'staff' }, 'o2')
  ok(e?.origin_kind === 'app' && e.origin_actor === 'staff', 'app staff')
  e = await originOf('', 'o3')
  ok(e?.origin_kind === 'other' && e.origin_actor === null, 'an empty setting: other')
  e = await originOf({ kind: 'mystery' }, 'o4')
  ok(e?.origin_kind === 'other', 'an unknown kind: other')
  es = await tx(A, c => sql(c, `UPDATE producers SET country='AT' WHERE id = ANY($1)`, [[id('p2'), id('p4')]]),
    { origin: { kind: 'import', session: 'sy', batch: 1, pos: [9], posBy: { [`producer:${id('p4')}`]: [4, 5] } } })
  ok(JSON.stringify(es.map(x => [x.entity_id.slice(P.length), x.origin_pos])) === '[["p2",[9]],["p4",[4,5]]]', `an import: posBy names one entity's positions, pos the rest (${JSON.stringify(es.map(x => x.origin_pos))})`)
  // markOrigin's JSON (lib/catalogLock.ts) is what the triggers read.
  es = await tx(A, async c => {
    await sql(c, `SELECT set_config('verre.catalog_origin', '{"kind":"app","actor":"user"}', true)`)
    await sql(c, `SAVEPOINT s1`)
    await sql(c, `SELECT set_config('verre.catalog_origin', '{"kind":"app","actor":"staff"}', true)`)
    await sql(c, `ROLLBACK TO SAVEPOINT s1`)
    await sql(c, `UPDATE producers SET name='o5' WHERE id=$1`, [id('p2')])
  })
  ok(es[0]?.origin_actor === 'user', 'an origin set in a rolled-back savepoint is gone')

  console.log('\n8. Deletes: journalled, purged with the number of the delete')
  // The years ALONE (a hand fix in SQL): the year DELETE takes its alcohol report with it,
  // journalled after the year, purged, and gone from the table (so from the pull).
  const esYears = es = await tx(A, c => sql(c, `DELETE FROM wine_vintages WHERE id = ANY($1)`, [[id('y1'), id('y2'), id('yo')]]), { origin: { kind: 'app', actor: 'staff' } })
  const repPurged = (await sql(A, `SELECT n::int AS n FROM catalog_purged WHERE entity_type='report' AND entity_id=$1`, [rep1])).rows[0]
  const repLeft = (await sql(A, `SELECT count(*)::int AS n FROM catalog_review_items WHERE id = $1::int`, [rep1])).rows[0].n
  ok(fmt(es) === 'year:y1:delete year:y2:delete report:R:delete' && es[2].entity_id === rep1 && repPurged?.n === es[2].n && repLeft === 0,
    `a year deleted by itself: its alcohol report deleted with it, journalled after it, purged (${fmt(es)} ${JSON.stringify(repPurged)})`)
  es = await tx(A, async c => {
    await sql(c, `DELETE FROM catalog_review_items WHERE entity_id = ANY($1)`, [[id('y1'), id('y2')]])
    await sql(c, `DELETE FROM wine_products WHERE id = ANY($1)`, [[id('w1'), id('w2'), id('wo')]])
  }, { origin: { kind: 'app', actor: 'staff' } })
  ok(fmt(es) === 'wine:w1:delete wine:w2:delete', `then the other review items (never journalled) and the shared wines; the owned ones and their cascaded links nothing (${fmt(es)})`)
  const purged = (await sql(A, `SELECT entity_type, entity_id, n::int AS n FROM catalog_purged WHERE entity_id LIKE $1 ORDER BY n`, [`${P}%`])).rows
  ok(['y1', 'y2', 'w1', 'w2'].every(k => purged.some(p => p.entity_id === id(k) && [...esYears, ...es].some(x => x.entity_id === id(k) && x.op === 'delete' && x.n === p.n)))
     && !purged.some(p => p.entity_id === id('wo') || p.entity_id === id('yo')),
    `catalog_purged: each shared id with its delete's number, no owned id (${purged.map(p => `${p.entity_id.slice(P.length)}=${p.n}`).join(' ')})`)
  es = await tx(A, c => sql(c, `INSERT INTO producers (id,name,status) VALUES ($1,'P Five','confirmed')`, [id('p5')]))
  es = await tx(A, c => sql(c, `DELETE FROM producers WHERE id=$1`, [id('p5')]))
  const n5a = es[0]?.n
  es = await tx(A, c => sql(c, `INSERT INTO producers (id,name,status) VALUES ($1,'P Five','confirmed')`, [id('p5')]))
  es = await tx(A, c => sql(c, `DELETE FROM producers WHERE id=$1`, [id('p5')]))
  const p5 = (await sql(A, `SELECT n::int AS n FROM catalog_purged WHERE entity_type='producer' AND entity_id=$1`, [id('p5')])).rows[0]
  ok(p5?.n === es[0]?.n && es[0].n > n5a, `an id purged twice: its record holds the latest delete (${n5a} → ${p5?.n})`)

  console.log('\n9. The receipt: an import batch\'s ACK rows get each numbered entity\'s final number')
  const sid = `feed.${RUN}`
  await sql(A, `INSERT INTO catalog_import_sessions (id,dry_run,large,expected,open_sha,key_id,pin_contract,pin_fold,pin_fingerprint,pin_generation)
    VALUES ($1,true,false,'{}',repeat('a',64),'k1','v1','fold1:x','sf1:x','gen1:x'),($2,true,false,'{}',repeat('a',64),'k1','v1','fold1:x','sf1:x','gen1:x')`, [sid, `${sid}.other`])
  const ack = (rows: unknown[]) => JSON.stringify({ session: sid, batch: 1, outcome: 'applied', rows })
  es = await tx(A, async c => {
    await sql(c, `SELECT set_config('verre.catalog_origin', $1, true)`, [JSON.stringify({ kind: 'import', session: sid, batch: 1, pos: [0] })])
    await sql(c, `UPDATE producers SET region='Rheingau' WHERE id=$1`, [id('p2')])
    await sql(c, `SELECT set_config('verre.catalog_origin', $1, true)`, [JSON.stringify({ kind: 'import', session: sid, batch: 1, pos: [2] })])
    await sql(c, `UPDATE producers SET region='Rheinhessen' WHERE id=$1`, [id('p2')])
    await sql(c, `INSERT INTO catalog_import_batches (session_id,n,body_sha,outcome,rows_total,op_counts,ack,ack_expires_at) VALUES
      ($1,1,repeat('c',64),'applied',3,'{}',$2::jsonb,now() + interval '180 days'), ($3,1,repeat('c',64),'applied',1,'{}',$4::jsonb,now() + interval '180 days')`,
      [sid, ack([{ pos: 0, type: 'producer', id: id('p2'), lastChange: 11 }, { pos: 1, type: 'producer', id: id('p4'), lastChange: 22 }, { pos: 2, type: 'producer', id: id('p2'), lastChange: 11 }]),
        `${sid}.other`, JSON.stringify({ rows: [{ pos: 0, type: 'producer', id: id('p2'), lastChange: 11 }] })])
  })
  const rows = (await sql(A, `SELECT ack -> 'rows' AS r FROM catalog_import_batches WHERE session_id=$1 AND n=1`, [sid])).rows[0]?.r
  const other = (await sql(A, `SELECT ack -> 'rows' AS r FROM catalog_import_batches WHERE session_id=$1 AND n=1`, [`${sid}.other`])).rows[0]?.r
  ok(fmt(es) === 'producer:p2:update' && Array.isArray(rows) && rows[0].lastChange === es[0].n && rows[2].lastChange === es[0].n && rows[1].lastChange === 22 && rows.map((r: { pos: number }) => r.pos).join() === '0,1,2',
    `both positions naming the numbered entity get its number; a no-op row keeps its seeded number; order kept (${JSON.stringify(rows)})`)
  ok(other?.[0]?.lastChange === 11, 'another session\'s batch is untouched')
  for (const s of [sid, `${sid}.other`]) await sql(A, `UPDATE catalog_import_sessions SET state='abandoned', close_action='expiry', closed_at=now(), result='{}' WHERE id=$1`, [s])

  console.log('\n10. Numbering at COMMIT: order, a reader between commits, a held counter, no gap')
  const B = await conn(), C = await conn(), D = await conn()
  const n0 = await counter(A)
  await sql(B, 'BEGIN'); await sql(B, `UPDATE producers SET name='B first' WHERE id=$1`, [id('p2')])
  await sql(C, 'BEGIN'); await sql(C, `UPDATE producers SET name='C second' WHERE id=$1`, [id('p4')])
  await sql(C, 'COMMIT')
  const mid = await since(A, n0)
  ok(fmt(mid) === 'producer:p4:update' && mid[0].n === n0 + 1 && await counter(A) === n0 + 1, `the transaction that COMMITs first gets the next number, whoever wrote first (${fmt(mid)})`)
  ok((await sql(A, `SELECT count(*)::int AS k FROM catalog_feed WHERE n > $1`, [n0])).rows[0].k === 1, 'a reader between the two commits sees no hole and nothing of the open transaction')
  await sql(D, 'BEGIN'); await sql(D, `SELECT n FROM catalog_feed_counter FOR UPDATE`)
  let bDone = false
  const bCommit = sql(B, 'COMMIT').then(() => { bDone = true })
  const plain = await conn()
  await sql(plain, 'BEGIN'); await sql(plain, `UPDATE users SET updated_at = now() WHERE id=$1`, [U]); await sql(plain, 'COMMIT')
  await new Promise(r => setTimeout(r, 400))
  ok(!bDone, 'a catalogue COMMIT waits while the counter row is held; a commit with no catalogue change does not')
  await sql(D, 'COMMIT')
  await bCommit
  const after = await since(A, n0)
  ok(fmt(after) === 'producer:p4:update producer:p2:update' && after[1].n === n0 + 2, `…and numbers next once it is free (${fmt(after)})`)

  const n1 = await counter(A)
  await sql(B, 'BEGIN')
  await sql(B, `UPDATE producers SET name='B rolled back' WHERE id=$1`, [id('p2')])
  await sql(B, `SET CONSTRAINTS public.catalog_feed_number IMMEDIATE`)
  const seen = (await sql(B, `SELECT n::int AS n FROM catalog_feed WHERE n > $1`, [n1])).rows
  await sql(B, 'ROLLBACK')
  es = await tx(C, c => sql(c, `UPDATE producers SET name='C after' WHERE id=$1`, [id('p2')]))
  ok(seen.length === 1 && seen[0].n === n1 + 1 && es[0]?.n === n1 + 1 && await counter(A) === n1 + 1, `a number allocated then rolled back is given again: no gap (${JSON.stringify(seen)} then ${es[0]?.n})`)

  es = await tx(A, async c => {
    await sql(c, `UPDATE producers SET name='x1' WHERE id=$1`, [id('p2')])
    await sql(c, 'SET CONSTRAINTS ALL IMMEDIATE')
    await sql(c, `UPDATE producers SET name='x2' WHERE id=$1`, [id('p4')])
    await sql(c, `SAVEPOINT s`)
    await sql(c, `UPDATE producers SET region='gone' WHERE id=$1`, [id('p4')])
    await sql(c, `ROLLBACK TO SAVEPOINT s`)
  })
  ok(fmt(es) === 'producer:p2:update producer:p4:update' && es[1].n === es[0].n + 1, `ALL IMMEDIATE (fixtures) numbers twice in one transaction, contiguously; a rolled-back savepoint's change leaves nothing (${fmt(es)})`)

  let rr = 'accepted'
  const n2 = await counter(B)
  await sql(B, 'BEGIN ISOLATION LEVEL REPEATABLE READ')
  await sql(B, `UPDATE producers SET name='RR' WHERE id=$1`, [id('p2')])
  try { await sql(B, 'COMMIT') } catch (err) { rr = `${(err as { code?: string }).code} ${(err as Error).message}`; await sql(B, 'ROLLBACK').catch(() => {}) }
  const name = (await sql(A, `SELECT name FROM producers WHERE id=$1`, [id('p2')])).rows[0].name
  ok(rr.startsWith('0A000') && name === 'x1' && await counter(A) === n2, `a catalogue change at REPEATABLE READ is refused at COMMIT and rolled back (${rr.split('\n')[0]})`)
  await sql(B, 'BEGIN ISOLATION LEVEL REPEATABLE READ'); await sql(B, `SELECT 1 FROM producers LIMIT 1`); await sql(B, 'COMMIT')
  ok(true, 'a REPEATABLE READ transaction that changes nothing in the catalogue commits')

  console.log('\n11. A guard refusal journals nothing')
  await refusal(A, 'a producer id change', c => sql(c, `UPDATE producers SET id=$2 WHERE id=$1`, [id('p4'), id('p4b')]), 'a catalogue id never changes')
  await tx(A, wineSql(id('w3'), id('p2')))
  await tx(A, wineSql(id('wo2'), id('p2'), 'owned'))
  await tx(A, c => sql(c, `INSERT INTO wine_vintages (id,product_id,year,status) VALUES ($1,$2,2001,'confirmed')`, [id('y3'), id('w3')]))
  await refusal(A, 'a scope change', c => sql(c, `UPDATE wine_products SET scope='owned' WHERE id=$1`, [id('w3')]), "a wine's scope never changes")
  await refusal(A, 'a year moved to an owned wine', c => sql(c, `UPDATE wine_vintages SET product_id=$2 WHERE id=$1`, [id('y3'), id('wo2')]), 'a year moves only between shared wines')
  await refusal(A, 'TRUNCATE (cascade)', c => sql(c, `TRUNCATE product_eans`), 'would bypass the catalogue change journal')
  await tx(A, c => sql(c, `INSERT INTO catalog_review_items (entity_type,entity_id,reason,abv) VALUES ('vintage',$1,'user-abv',10)`, [id('y3')]))
  await tx(A, c => sql(c, `UPDATE catalog_review_items SET resolved_at=now(), resolution='staff' WHERE entity_id=$1 AND reason='user-abv'`, [id('y3')]))
  await refusal(A, 'a closed report reopened', c => sql(c, `UPDATE catalog_review_items SET resolved_at=NULL, resolution=NULL WHERE entity_id=$1 AND reason='user-abv'`, [id('y3')]), 'never changes and never reopens')

  console.log('\n12. Shape: deferred numbering, pinned search paths')
  const num = (await sql(A, `SELECT tgdeferrable, tginitdeferred FROM pg_trigger WHERE tgname='catalog_feed_number'`)).rows[0]
  ok(num?.tgdeferrable === true && num.tginitdeferred === true, 'catalog_feed_number is DEFERRABLE INITIALLY DEFERRED')
  const unpinned = (await sql(A, `SELECT proname FROM pg_proc WHERE proname IN ('catalog_feed_op','catalog_feed_add','catalog_feed_producers','catalog_feed_products','catalog_feed_vintages',
      'catalog_feed_product_producers','catalog_feed_product_eans','catalog_feed_reports','catalog_feed_no_truncate','catalog_producers_before_update',
      'catalog_products_before_update','catalog_vintages_before_update','catalog_feed_number','catalog_report_guard')
      AND NOT COALESCE('search_path=pg_catalog, public' = ANY(proconfig), false)`)).rows
  const count = (await sql(A, `SELECT count(*)::int AS k FROM pg_proc WHERE proname LIKE 'catalog_feed%' OR proname LIKE 'catalog_%_before_update' OR proname = 'catalog_report_guard'`)).rows[0].k
  ok(unpinned.length === 0 && count === 14, `the 14 functions pin search_path (${JSON.stringify(unpinned)}, ${count})`)

  console.log('\n13. The numbering is linear in the transaction\'s entries')
  {
    // Every pending row fires the deferred trigger; the first firing numbers them all and the
    // later ones must return in O(1). A probe by txid made each later firing walk the dead
    // index entries of the rows already numbered: a commit of N entries cost O(N²) (measured
    // 2026-12-01, throwaway chain DB: 4,000 rows 0.77 s, 8,000 rows 2.76 s). Fired here by
    // SET CONSTRAINTS … IMMEDIATE, then rolled back: nothing persists.
    const timed = async (n: number) => {
      await sql(A, 'BEGIN')
      try {
        await sql(A, `INSERT INTO producers (id, name, status) SELECT $1 || lpad(g::text, 6, '0'), 'Linear ' || g, 'confirmed' FROM generate_series(1, $2::int) g`, [id(`L${n}_`), n])
        const t0 = process.hrtime.bigint()
        await sql(A, 'SET CONSTRAINTS public.catalog_feed_number IMMEDIATE')
        const ms = Number(process.hrtime.bigint() - t0) / 1e6
        const left = Number((await sql(A, `SELECT count(*) AS k FROM catalog_feed_pending WHERE txid = pg_current_xact_id()`)).rows[0].k)
        if (left !== 0) throw new Error(`${left} pending rows left`)
        // The skip mark names this transaction (else every later firing would scan).
        const mark = (await sql(A, `SELECT split_part(current_setting('verre.catalog_feed_upto', true), ':', 1) = pg_current_xact_id()::text AS mine`)).rows[0].mine
        if (!mark) throw new Error('the numbering left no mark for this transaction')
        return ms
      } finally { await sql(A, 'ROLLBACK') }
    }
    // The skip mark of a numbering fired inside a savepoint that rolls back goes with it: the
    // same rows are numbered again at COMMIT, none left pending.
    const n0 = await counter(A)
    await sql(A, 'BEGIN')
    await sql(A, `INSERT INTO producers (id, name, status) VALUES ($1, 'Savepoint', 'confirmed')`, [id('sp1')])
    await sql(A, 'SAVEPOINT s')
    await sql(A, 'SET CONSTRAINTS public.catalog_feed_number IMMEDIATE')
    await sql(A, 'ROLLBACK TO SAVEPOINT s')
    await sql(A, `INSERT INTO producers (id, name, status) VALUES ($1, 'Savepoint 2', 'confirmed')`, [id('sp2')])
    await sql(A, 'COMMIT')
    const sp = await since(A, n0)
    const stuck = Number((await sql(A, `SELECT count(*) AS k FROM catalog_feed_pending`)).rows[0].k)
    ok(fmt(sp) === 'producer:sp1:create producer:sp2:create' && sp[0].n === n0 + 1 && stuck === 0,
      `a numbering rolled back with its savepoint is redone at COMMIT, nothing left pending (${fmt(sp)}, ${stuck})`)
    await timed(1000)
    const small = await timed(4000)
    const big = await timed(16000)
    ok(big / small < 8, `16,000 entries cost ${(big / small).toFixed(1)}× 4,000 (${small.toFixed(0)} ms → ${big.toFixed(0)} ms; linear ≈ 4×, quadratic ≈ 16×)`)
    // The numbering's PLAN can't go quadratic either. Autovacuum analyses the pending table
    // while it is empty (every commit deletes its rows), so the planner expects ONE row there;
    // the first version's anchor ⋈ positions join then ran a nested loop over a correlated
    // subquery: 1,000 import entries took 34 s at COMMIT (perf gate, dev catalogue copy,
    // 2026-12-01). Here: those statistics, import positions on every entry, a 20 s statement
    // limit (the old plan fails it instead of hanging the suite).
    await sql(A, 'ANALYZE catalog_feed_pending')
    // And the history's statistics predate it (analysed before each run's load, as after any large
    // delivery): a JOIN against catalog_entity_last was then planned as a nested loop over a
    // materialised scan (4,000 receipt rows: 91 s, 2026-12-02).
    await sql(A, 'ANALYZE catalog_entity_last')
    await sql(A, 'ANALYZE catalog_purged')
    const est = (await sql(A, `SELECT reltuples::bigint AS r FROM pg_class WHERE oid = 'catalog_feed_pending'::regclass`)).rows[0].r
    // Each run also carries a REAL receipt (an ACK row per entity, patched by the numbering) and
    // a populated history (200,000 earlier entities in catalog_entity_last, 50,000 purges), so
    // the receipt and watermark steps are timed against the tables they read in production.
    const timedImport = async (n: number) => {
      await sql(A, 'BEGIN')
      try {
        await sql(A, `SET LOCAL statement_timeout = '20s'`)
        const sess = `t13.${RUN}.${n}`
        await sql(A, `SELECT set_config('verre.catalog_origin', json_build_object('kind','import','session',$1::text,'batch',1,'pos',json_build_array(0,1))::text, true)`, [sess])
        await sql(A, `INSERT INTO catalog_entity_last (entity_type, entity_id, n) SELECT 'producer', $1 || g, g FROM generate_series(1, 200000) g`, [id('H')])
        await sql(A, `INSERT INTO catalog_purged (entity_type, entity_id, n) SELECT 'wine', $1 || g, g FROM generate_series(1, 50000) g`, [id('G')])
        await sql(A, `INSERT INTO producers (id, name, status) SELECT $1 || lpad(g::text, 6, '0'), 'Plan ' || g, 'confirmed' FROM generate_series(1, $2::int) g`, [id(`Q${n}_`), n])
        await sql(A, `UPDATE producers SET region = 'Plan' WHERE id LIKE $1`, [`${id(`Q${n}_`)}%`])
        await sql(A, `INSERT INTO catalog_import_sessions (id, dry_run, large, expected, open_sha, key_id, pin_contract, pin_fold, pin_fingerprint, pin_generation)
          VALUES ($1, false, false, '{}', repeat('a', 64), 'k', 'v1', 'f', 's', 'g')`, [sess])
        await sql(A, `INSERT INTO catalog_import_batches (session_id, n, body_sha, outcome, rows_total, op_counts, ack, ack_expires_at)
          SELECT $1, 1, repeat('b', 64), 'applied', $3::int, '{}', jsonb_build_object('rows', jsonb_agg(jsonb_build_object('pos', g - 1, 'type', 'producer', 'id', $2 || lpad(g::text, 6, '0'), 'lastChange', 0) ORDER BY g)), now()
            FROM generate_series(1, $3::int) g`, [sess, id(`Q${n}_`), n])
        const t0 = process.hrtime.bigint()
        await sql(A, 'SET CONSTRAINTS public.catalog_feed_number IMMEDIATE')
        const ms = Number(process.hrtime.bigint() - t0) / 1e6
        const made = (await sql(A, `SELECT count(*)::int AS k, bool_and(origin_pos = '{0,1}') AS pos FROM catalog_feed WHERE entity_id LIKE $1`, [`${id(`Q${n}_`)}%`])).rows[0]
        if (made.k !== n || !made.pos) throw new Error(`${made.k} entries, positions ${made.pos}`)
        const patched = (await sql(A, `SELECT count(*)::int AS k FROM catalog_import_batches b, jsonb_array_elements(b.ack -> 'rows') r
          JOIN catalog_entity_last l ON l.entity_type = 'producer' AND l.entity_id = r ->> 'id'
          WHERE b.session_id = $1 AND (r ->> 'lastChange')::bigint = l.n AND l.n > 0`, [sess])).rows[0].k
        if (patched !== n) throw new Error(`${patched} of ${n} receipt rows patched`)
        return ms
      } catch (e) { return `${(e as Error).message}` } finally { await sql(A, 'ROLLBACK') }
    }
    const p1 = await timedImport(1000)
    const p4 = await timedImport(4000)
    ok(Number(est) === 0 && typeof p1 === 'number' && typeof p4 === 'number' && p4 < 5000 && p4 / p1 < 8,
      `analysed while empty (reltuples ${est}), import positions, a create + an update coalesced per entity, the receipt patched, 200,000 entities of history: 1,000 entries ${typeof p1 === 'number' ? `${p1.toFixed(0)} ms` : p1}, 4,000 ${typeof p4 === 'number' ? `${p4.toFixed(0)} ms` : p4}`)
  }

  console.log('\nCleanup (journalled purges)')
  await tx(A, async c => {
    await sql(c, `DELETE FROM catalog_review_items WHERE entity_id LIKE $1`, [`${P}%`])
    await sql(c, `DELETE FROM wine_vintages WHERE id LIKE $1`, [`${P}%`])
    await sql(c, `DELETE FROM wine_products WHERE id LIKE $1`, [`${P}%`])
    await sql(c, `DELETE FROM producers WHERE id LIKE $1`, [`${P}%`])
    await sql(c, `DELETE FROM users WHERE id=$1`, [U])
  }, { origin: { kind: 'app', actor: 'staff' } })
  for (const c of [A, B, C, D, plain]) await c.end()

  console.log(`\n${pass} passed, ${failures.length} failed`)
  if (failures.length) { console.log('\nFailures:'); for (const f of failures) console.log(`  - ${f}`); process.exitCode = 1 }
}

main().catch(e => { console.error(e); process.exitCode = 1 })
