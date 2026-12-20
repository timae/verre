// The catalogue API against the BUILT standalone server, started the way the image starts
// it (`node --require lib-node/raw-target.cjs server.js`, Dockerfile CMD), over raw HTTP
// (node:http sends the request target byte for byte). Build plan § 3, § 10.
//   § 1  the image: the Dockerfile copies the preload and starts with it
//   § 2  every target spelling verifies ONLY against its own bytes (a bare `?` and none,
//        escape case, duplicate keys, query order, the host's case and port)
//   § 3  what a client sends can't stand in for the request line: the old capture header
//        names are ignored, zero or two Host headers and an absolute-form target never verify
//   § 4  the proxy doesn't touch the machine routes (the native version gate's header)
//   § 5  the same build launched WITHOUT the preload answers 401 to a valid signature
//   § 6  the import routes' bodies on the built server: POST open, PUT a batch (a fixed
//        length and a chunked body), GET it, POST finalize and abandon (an empty body), the
//        body hash bound by the signature, the 5 MiB cap, no query on an import route
//   § 7  the simulated sender (a client written from contract v1 alone, as the data side's):
//        the catch-up's first pages from 0, a real delivery with the `import` key, the ACK's
//        numbers equal to the feed's echo (origin session / batch / positions), the next `seen`
//        from the ACK, merge then unmerge, an exact replay, a retry after a dropped answer
//   § 8  every refusal code end to end: each row code in its own dry-run batch with its class
//        (contract § 6's table, written out here, not imported), `blocked` with its position;
//        every batch and session code that a request can provoke (`internal` is not: a
//        production build has no fault hook)
//   § 9  a resync after a forced `pruned_below`: 410 cursor_expired, a fresh fence from the
//        digest, a partition paged, `purged`, the feed followed from the fence
//   § 10 the pull limit from the setting (CATALOG_PULL_LIMIT_PER_MINUTE=120 here, read by the built
//        server at run time): 120 a minute per key, then 429 busy with Retry-After, per key
//
//   npm run build && DATABASE_URL=<throwaway> REDIS_URL=<throwaway> npx tsx scripts/tests/catalog-import-sender.mts
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { canonicalString, sha256Hex, signCanonical } from '../../lib/catalogApi/signing.ts'

const DB = process.env.DATABASE_URL ?? ''
if (!DB || /\/verre(\?|$)/.test(DB)) throw new Error('refusing to run: DATABASE_URL must point at a THROWAWAY database (never the dev db `verre`)')
if (!process.env.REDIS_URL) throw new Error('refusing to run: REDIS_URL must be set explicitly to a THROWAWAY Redis')
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const STANDALONE = join(ROOT, '.next', 'standalone', 'server.js')
const PRELOAD = join(ROOT, 'lib-node', 'raw-target.cjs')
if (!existsSync(STANDALONE)) throw new Error('no .next/standalone/server.js: run `npm run build` first')

let pass = 0
const failures: string[] = []
function ok(cond: unknown, label: string, detail: unknown = '') {
  if (cond) { pass++; console.log(`  ok   ${label}`) }
  else { failures.push(label); console.log(`  FAIL ${label}${detail === '' ? '' : ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`) }
}
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const freePort = () => new Promise<number>((resolve, reject) => {
  const s = createServer(); s.once('error', reject)
  s.listen(0, '127.0.0.1', () => { const { port } = s.address() as { port: number }; s.close(() => resolve(port)) })
})

const RUN = Math.random().toString(36).slice(2, 7)
const KEY = { id: `t-send-${RUN}`, scope: 'pull', secret: sha256Hex(`sender ${RUN}`) }
const DRY = { id: `t-send-dry-${RUN}`, scope: 'import-dry', secret: sha256Hex(`sender dry ${RUN}`) }
const IMP = { id: `t-send-imp-${RUN}`, scope: 'import', secret: sha256Hex(`sender import ${RUN}`) }
const PULL2 = { id: `t-send-limit-${RUN}`, scope: 'pull', secret: sha256Hex(`sender limit ${RUN}`) }

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- loose JSON in a test harness
type Json = any
type Res = { status: number; text: string; json: Json; headers: Record<string, string | string[] | undefined> }
// One raw request: `headers` is the RAW list (name, value, …) so a test can send zero or
// two Host headers; nothing is normalised on the way out.
function raw(port: number, method: string, target: string, headers: string[], body: string | Buffer | Buffer[] = ''): Promise<Res> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path: target, headers, setHost: false }, (res) => {
      let text = ''
      res.setEncoding('utf8').on('data', d => { text += d }).on('end', () => {
        let json: Json = null
        try { json = JSON.parse(text) } catch {}
        resolve({ status: res.statusCode ?? 0, text, json, headers: res.headers })
      })
    })
    req.on('error', reject)
    // An array is sent as separate writes without a Content-Length: chunked.
    if (Array.isArray(body)) { for (const c of body) req.write(c); req.end() } else req.end(body)
  })
}
// The four headers for (method, host, target), signed with KEY.
function sign(method: string, host: string, target: string, body: string | Buffer = '', key = KEY, at = Date.now()): string[] {
  const timestamp = String(Math.floor(at / 1000))
  const contentSha256 = sha256Hex(typeof body === 'string' ? body : new Uint8Array(body))
  const signature = signCanonical(Buffer.from(key.secret, 'hex'), canonicalString({ method, host, target, keyId: key.id, timestamp, contentSha256 }))
  return ['X-Catalog-Key-Id', key.id, 'X-Catalog-Timestamp', timestamp, 'X-Catalog-Content-SHA256', contentSha256, 'X-Catalog-Signature', signature]
}

async function withServer(preload: boolean, run: (port: number) => Promise<void>) {
  const port = await freePort()
  const env: NodeJS.ProcessEnv = { ...process.env, PORT: String(port), HOSTNAME: '127.0.0.1', NODE_ENV: 'production', CATALOG_API_KEYS: JSON.stringify([KEY, DRY, IMP, PULL2]), CATALOG_PULL_LIMIT_PER_MINUTE: '120' }
  delete env.CATALOG_IMPORT_HOLD
  const args = preload ? ['--require', PRELOAD, STANDALONE] : [STANDALONE]
  let server: ChildProcess | null = null
  let log = ''
  try {
    server = spawn('node', args, { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] })
    server.stdout?.on('data', d => { log += String(d) })
    server.stderr?.on('data', d => { log += String(d) })
    let up = false
    for (let i = 0; i < 120 && !up; i++) {
      if (server.exitCode !== null) throw new Error(`the server exited (${server.exitCode}):\n${log.slice(-2000)}`)
      up = await raw(port, 'GET', '/api/catalog/v1/handshake', ['Host', `127.0.0.1:${port}`]).then(r => r.status === 401, () => false)
      if (!up) await sleep(500)
    }
    if (!up) throw new Error(`the server did not come up:\n${log.slice(-2000)}`)
    console.log(`\nserver: node ${preload ? '--require lib-node/raw-target.cjs ' : ''}.next/standalone/server.js on 127.0.0.1:${port}`)
    await run(port)
  } finally {
    if (server && server.exitCode === null) {
      const exited = new Promise<void>(r => server!.once('exit', () => r()))
      server.kill('SIGTERM')
      await Promise.race([exited, sleep(5000)])
      if (server.exitCode === null) { server.kill('SIGKILL'); await Promise.race([exited, sleep(2000)]) }
    }
  }
}

// ── § 7–§ 10: the simulated sender ───────────────────────────────────────────────────
// A client written from contract v1 alone: it signs, keeps the newest `lastChange` it has seen
// per entity (from the ACKs and the pull), resends a 429 after Retry-After and recovers a
// dropped answer by GET, then by resending the same body.
async function simulatedSender(port: number, H: string) {
  const db = new pg.Client({ connectionString: DB })
  await db.connect()
  const q = async (text: string, params: unknown[] = []) => (await db.query(text, params)).rows as Json[]
  type Key = typeof KEY
  const call = (method: string, target: string, body = '', key: Key = IMP, at?: number) =>
    raw(port, method, target, ['Host', H, 'Content-Type', 'application/json',
      ...(method === 'GET' ? [] : ['Content-Length', String(Buffer.byteLength(body))]), ...sign(method, H, target, body, key, at)], method === 'GET' ? '' : body)
  const pull = (target: string) => call('GET', target, '', KEY)
  const S = '/api/catalog/v1/import/sessions'
  const seen = new Map<string, number>()
  const learn = (ack: Json) => { for (const r of ack?.rows ?? []) seen.set(`${r.type}:${r.id}`, Math.max(seen.get(`${r.type}:${r.id}`) ?? 0, r.lastChange)) }
  const sv = (type: string, id: string) => seen.get(`${type}:${id}`) ?? 0
  async function put(sid: string, n: number, rows: unknown[], key: Key = IMP): Promise<Res> {
    for (let i = 0; ; i++) {
      const r = await call('PUT', `${S}/${sid}/batches/${n}`, JSON.stringify({ rows }), key)
      if (r.status !== 429 || i === 10) return r
      await sleep(1000 * Number(r.headers['retry-after'] ?? 2))
    }
  }
  const eid = (s: string) => `s${RUN}${s}`.padEnd(21, '_')
  const ean13 = (k: number) => {
    const d = `2${String(Date.now()).slice(-8)}${String(k).padStart(2, '0')}0`.slice(0, 12)
    const sum = [...d].reduce((a, c, i) => a + Number(c) * (i % 2 ? 3 : 1), 0)
    return `${d}${(10 - (sum % 10)) % 10}`
  }
  const hs = (await pull('/api/catalog/v1/handshake')).json
  ok(/^gen1:[0-9a-f]{32}$/.test(hs.generation), `the built server's handshake carries the generation (${hs.generation})`)
  const openBody = (sid: string, expected: Json, dryRun: boolean, extra: Json = {}) =>
    JSON.stringify({ session: sid, contract: 'v1', foldIdentity: hs.foldIdentity, schemaFingerprint: hs.schemaFingerprint, generation: hs.generation, dryRun, large: false, expected, ...extra })
  const countOps = (batches: unknown[][]) => {
    const ops: Record<string, number> = { upsert: 0, merge: 0, unmerge: 0, retire: 0, unretire: 0, close: 0 }
    for (const b of batches) for (const r of b as { op: string }[]) ops[r.op]++
    return { batches: batches.length, rows: batches.reduce((a, b) => a + b.length, 0), ops }
  }
  const feedSince = async (after: number) => {
    const out: Json[] = []
    for (;;) {
      const f = await pull(`/api/catalog/v1/feed?after=${after}&limit=1000`)
      if (f.status !== 200) throw new Error(`feed ${f.status} ${f.text.slice(0, 200)}`)
      out.push(...f.json.entries)
      if (!f.json.entries.length || f.json.next === after) return { entries: out, upTo: f.json.upTo }
      after = f.json.next
    }
  }

  try {
    // ── § 7 ─────────────────────────────────────────────────────────────────────────
    console.log('§ 7 the simulated sender: a real delivery')
    {
      // The catch-up's first pages from 0 (a full follow is this loop to the end; prod's feed
      // starts empty at the release, a test database's is long).
      // On a fresh database (as on prod at the release) the feed is empty: one empty page whose
      // `next` is `upTo` (interpretation 7).
      let after = 0, last = 0, rising = true, pages = 0, empty = false
      for (; pages < 3; pages++) {
        const f = await pull(`/api/catalog/v1/feed?after=${after}&limit=1000`)
        if (f.status !== 200) break
        for (const e of f.json.entries) { if (e.n <= last) rising = false; last = e.n }
        if (!f.json.entries.length) { if (pages === 0) empty = f.json.next === f.json.upTo; break }
        after = f.json.next
      }
      ok(empty || (pages >= 1 && rising && after === last),
        `catch-up from after=0: ${empty ? 'an empty feed, next = upTo' : `${pages} pages, numbers rising, next = the last n (${after})`}`)
    }
    const fence0 = (await pull('/api/catalog/v1/digest')).json.upTo as number
    const P = eid('pa'), WA = eid('wa'), WB = eid('wb'), YA = eid('ya'), YB = eid('yb')
    const E1 = ean13(1)
    const b1 = [
      { op: 'upsert', type: 'producer', id: P, seen: null, name: `Sender House ${RUN}`, country: 'AT' },
      { op: 'upsert', type: 'wine', id: WA, seen: null, name: `Sender Wine A ${RUN}`, colour: 'white', producers: [{ id: P, role: 'lead' }], eans: [E1] },
      { op: 'upsert', type: 'wine', id: WB, seen: null, name: `Sender Wine B ${RUN}`, producers: [{ id: P, role: 'lead' }] },
      { op: 'upsert', type: 'year', id: YA, seen: null, wine: WA, year: 2019, abv: 12.5 },
      { op: 'upsert', type: 'year', id: YB, seen: null, wine: WB, year: 2020 },
    ]
    const expected = { batches: 4, rows: 11, ops: { upsert: 9, merge: 1, unmerge: 1, retire: 0, unretire: 0, close: 0 } }
    const sid = `snd-real.${RUN}`
    const o = await call('POST', S, openBody(sid, expected, false))
    ok(o.status === 200 && o.json.dryRun === false, `open a real session with the import key → 200 (${o.status})`, o.text.slice(0, 200))
    const a1 = await put(sid, 1, b1)
    learn(a1.json)
    ok(a1.status === 200 && a1.json.outcome === 'applied' && a1.json.rows.length === 5 && a1.json.rows.every((r: Json) => r.lastChange > fence0),
      `batch 1 (creates) → applied, every row's lastChange above the fence ${fence0}`, a1.text.slice(0, 300))
    {
      const { entries } = await feedSince(fence0)
      const mine = entries.filter((e: Json) => e.origin?.session === sid)
      const byId = new Map(mine.map((e: Json) => [`${e.type}:${e.id}`, e]))
      const posOf = (t: string, id: string) => JSON.stringify((byId.get(`${t}:${id}`) as Json)?.origin?.pos)
      ok(mine.length === 5 && mine.every((e: Json) => e.op === 'create' && e.origin.kind === 'import' && e.origin.batch === 1 && e.state.lastChange === sv(e.type, e.id)),
        `the echo: 5 create entries with origin import / ${sid} / batch 1, each state's lastChange = the ACK's`, mine.map((e: Json) => `${e.type}:${e.op}:${e.origin?.batch}`))
      ok(posOf('producer', P) === '[0]' && posOf('wine', WA) === '[1]' && posOf('year', YB) === '[4]', `positions name the delivery rows (producer [0], wine A [1], year B [4])`)
    }
    // Batch 2: an update with the ACK's numbers as `seen`; wine B merged into A, its year moved first.
    const b2 = [
      { op: 'upsert', type: 'producer', id: P, seen: sv('producer', P), region: 'Wachau' },
      { op: 'upsert', type: 'year', id: YB, seen: sv('year', YB), wine: WA },
      { op: 'merge', type: 'wine', id: WB, seen: sv('wine', WB), into: WA },
    ]
    const fence1 = (await pull('/api/catalog/v1/digest')).json.upTo as number
    const a2 = await put(sid, 2, b2)
    learn(a2.json)
    ok(a2.json?.outcome === 'applied', `batch 2 (update with seen from the ACK, a year moved, a wine merged) → applied`, a2.text.slice(0, 400))
    const ent = async (type: string, ids: string[]) => (await pull(`/api/catalog/v1/entities?type=${type}&ids=${ids.join(',')}`)).json
    {
      const w = (await ent('wine', [WB])).entities[0]
      const y = (await ent('year', [YB])).entities[0]
      const merges = (await feedSince(fence1)).entries.filter((e: Json) => e.origin?.session === sid && e.origin.batch === 2)
      ok(w?.status === 'merged' && w.linksTo === WA && y?.wine === WA, `the pull shows wine B merged into A (linksTo) and year B under A (${w?.status}, ${y?.wine === WA})`)
      ok(merges.some((e: Json) => e.type === 'wine' && e.id === WB && e.op === 'merge' && JSON.stringify(e.origin.pos) === '[2]'), 'the feed echoes the merge with its position')
    }
    // Batch 3: unmerge B, then move its year back (a reference set to a merged wine is refused).
    const b3 = [
      { op: 'unmerge', type: 'wine', id: WB, seen: sv('wine', WB) },
      { op: 'upsert', type: 'year', id: YB, seen: sv('year', YB), wine: WB },
    ]
    const a3 = await put(sid, 3, b3)
    learn(a3.json)
    {
      const w = (await ent('wine', [WB])).entities[0]
      const y = (await ent('year', [YB])).entities[0]
      ok(a3.json?.outcome === 'applied' && w?.status === 'confirmed' && w.linksTo === null && y?.wine === WB,
        `batch 3 (unmerge, the year moved back) → applied; wine B confirmed again, its year home (${w?.status})`, a3.text.slice(0, 300))
    }
    // An exact replay answers the stored ACK; another body under the number conflicts.
    const r1 = await put(sid, 1, b1)
    ok(r1.status === 200 && r1.text === a1.text, 'an exact replay of batch 1 → the same ACK, byte for byte')
    const c1 = await put(sid, 1, [{ ...b1[0], name: 'Another' }, ...b1.slice(1)])
    ok(c1.status === 409 && c1.json?.error?.code === 'batch_conflict', `batch 1 with another body → 409 batch_conflict (${c1.status})`)
    // Batch 4: the answer is dropped on the way back. The sender reads the ACK by GET (or, if
    // nothing was sealed, resends the same body), and a resend never applies twice.
    const b4 = [{ op: 'upsert', type: 'producer', id: P, seen: sv('producer', P), website: 'https://example.org/sender' }]
    const body4 = JSON.stringify({ rows: b4 })
    const t4 = `${S}/${sid}/batches/4`
    const fence2 = (await pull('/api/catalog/v1/digest')).json.upTo as number
    await new Promise<void>((resolve) => {
      const req = request({ host: '127.0.0.1', port, method: 'PUT', path: t4, setHost: false,
        headers: ['Host', H, 'Content-Type', 'application/json', 'Content-Length', String(Buffer.byteLength(body4)), ...sign('PUT', H, t4, body4, IMP)] })
      req.on('error', () => resolve())
      req.on('response', (res) => { res.destroy(); resolve() })
      req.end(body4, () => setTimeout(() => { req.destroy(); resolve() }, 30))
    })
    let got: Res | null = null
    for (let i = 0; i < 40 && !got; i++) {
      const g = await call('GET', t4)
      if (g.status === 200) got = g
      else if (g.status === 404 && g.json?.error?.code === 'batch_unrecorded' && i >= 10) got = await put(sid, 4, b4)
      else await sleep(250)
    }
    const again = await put(sid, 4, b4)
    const echo = (await feedSince(fence2)).entries.filter((e: Json) => e.origin?.session === sid && e.origin.batch === 4)
    ok(got?.json?.outcome === 'applied' && again.text === got.text && echo.length === 1,
      `a dropped answer: the ACK read back (${got?.status}), a resend answers the same ACK, one echo on the feed (${echo.length})`)
    const fin = await call('POST', `${S}/${sid}/finalize`, JSON.stringify({ expected }))
    ok(fin.status === 200 && fin.json.state === 'closed' && JSON.stringify(fin.json.batches.applied) === '[1,2,3,4]', `finalize → closed, batches 1–4 applied (${fin.status})`, fin.text.slice(0, 300))
    const late = await put(sid, 1, b1)
    ok(late.status === 200 && late.text === a1.text, 'after the close, an exact replay still answers the stored ACK')

    // ── § 8 ─────────────────────────────────────────────────────────────────────────
    console.log('§ 8 every refusal code end to end')
    // Fixture through the import itself, then one dry-run batch per row code.
    const F = (s: string) => eid(`f${s}`)
    const Q = (k: number) => eid(`q${k}`)
    const E2 = ean13(2)
    const fx1 = [
      ...['a', 'b', 'r', 'c', 'd', 'e', 'x'].map(s => ({ op: 'upsert', type: 'producer', id: F(s), seen: null, name: `Fixture ${s} ${RUN}` })),
      ...Array.from({ length: 12 }, (_, k) => ({ op: 'upsert', type: 'producer', id: Q(k), seen: null, name: `Chain ${k} ${RUN}` })),
      { op: 'upsert', type: 'wine', id: F('wa'), seen: null, name: `Fixture WA ${RUN}`, producers: [{ id: F('a'), role: 'lead' }], eans: [E2] },
      { op: 'upsert', type: 'wine', id: F('wb'), seen: null, name: `Fixture WB ${RUN}`, producers: [{ id: F('a'), role: 'lead' }] },
      { op: 'upsert', type: 'wine', id: F('wc'), seen: null, name: `Fixture WC ${RUN}`, producers: [{ id: F('a'), role: 'lead' }] },
      { op: 'upsert', type: 'year', id: F('ya1'), seen: null, wine: F('wa'), year: 2001 },
      { op: 'upsert', type: 'year', id: F('ya2'), seen: null, wine: F('wa'), year: 2002 },
      { op: 'upsert', type: 'year', id: F('yb1'), seen: null, wine: F('wb'), year: 2001 },
    ]
    const fsid = `snd-fix.${RUN}`
    const fexp = { batches: 2, rows: fx1.length + 2, ops: { upsert: fx1.length, merge: 1, unmerge: 0, retire: 1, unretire: 0, close: 0 } }
    await call('POST', S, openBody(fsid, fexp, false))
    const f1 = await put(fsid, 1, fx1)
    learn(f1.json)
    const f2 = await put(fsid, 2, [
      { op: 'merge', type: 'producer', id: F('b'), seen: sv('producer', F('b')), into: F('a') },
      { op: 'retire', type: 'producer', id: F('r'), seen: sv('producer', F('r')) },
    ])
    learn(f2.json)
    await call('POST', `${S}/${fsid}/finalize`, JSON.stringify({ expected: fexp }))
    // A purged producer: removed by hand under the catalogue gate (the journal records the delete).
    await q('BEGIN')
    await q('SELECT pg_advisory_xact_lock_shared(1986224500, 1)')
    await q('DELETE FROM producers WHERE id = $1', [F('x')])
    await q('COMMIT')
    ok(f1.json?.outcome === 'applied' && f2.json?.outcome === 'applied', 'the fixture: applied through the import (a merged, a retired and a purged producer, wines, years, an EAN)')

    const unknownWine = eid('nowine'), fresh = (s: string) => eid(`n${s}`)
    // Contract § 6's table, written out here: code → class.
    const CLASS: Record<string, string | null> = {
      stale: 'stale', exists: 'stale', gone: 'stale', loser_has_wines: 'stale', loser_has_years: 'stale', loser_has_eans: 'stale',
      retire_has_wines: 'stale', ref_merged: 'stale', ref_retired: 'stale', ean_conflict: 'stale', report_unknown: 'stale',
      field_invalid: 'invalid', field_unknown: 'invalid', field_missing: 'invalid', lead_count: 'invalid', unknown_ref: 'invalid',
      duplicate_year: 'invalid', type_op: 'invalid',
      merge_self: 'impossible', merge_cycle: 'impossible', merge_cross_wine: 'impossible', merge_chain: 'impossible',
      unmerge_not_merged: 'impossible', retire_not_live: 'impossible', unretire_not_retired: 'impossible', purged: 'impossible',
      blocked: null,
    }
    const pc = sv('producer', F('c'))
    const cases: { code: string; rows: unknown[]; at: number }[] = [
      { code: 'stale', at: 0, rows: [{ op: 'upsert', type: 'producer', id: F('c'), seen: pc - 1, name: 'x' }] },
      { code: 'exists', at: 0, rows: [{ op: 'upsert', type: 'producer', id: F('c'), seen: null, name: 'x' }] },
      { code: 'gone', at: 0, rows: [{ op: 'upsert', type: 'producer', id: fresh('gone'), seen: 7, name: 'x' }] },
      { code: 'loser_has_wines', at: 0, rows: [{ op: 'merge', type: 'producer', id: F('a'), seen: sv('producer', F('a')), into: F('c') }] },
      { code: 'loser_has_years', at: 0, rows: [{ op: 'merge', type: 'wine', id: F('wa'), seen: sv('wine', F('wa')), into: F('wc') }] },
      { code: 'loser_has_eans', at: 0, rows: [{ op: 'merge', type: 'wine', id: F('wa'), seen: sv('wine', F('wa')), into: F('wc') }] },
      { code: 'retire_has_wines', at: 0, rows: [{ op: 'retire', type: 'producer', id: F('a'), seen: sv('producer', F('a')) }] },
      { code: 'ref_merged', at: 0, rows: [{ op: 'upsert', type: 'wine', id: F('wc'), seen: sv('wine', F('wc')), producers: [{ id: F('b'), role: 'lead' }] }] },
      { code: 'ref_retired', at: 0, rows: [{ op: 'upsert', type: 'wine', id: F('wc'), seen: sv('wine', F('wc')), producers: [{ id: F('r'), role: 'lead' }] }] },
      { code: 'ean_conflict', at: 0, rows: [{ op: 'upsert', type: 'wine', id: F('wc'), seen: sv('wine', F('wc')), eans: [E2] }] },
      { code: 'report_unknown', at: 0, rows: [{ op: 'close', type: 'report', id: 2147483000, reason: 'not ours' }] },
      { code: 'field_invalid', at: 0, rows: [{ op: 'upsert', type: 'producer', id: F('c'), seen: pc, country: 'XX' }] },
      { code: 'field_unknown', at: 0, rows: [{ op: 'upsert', type: 'producer', id: F('c'), seen: pc, colour: 'red' }] },
      { code: 'field_missing', at: 0, rows: [{ op: 'upsert', type: 'producer', id: fresh('nm'), seen: null }] },
      { code: 'lead_count', at: 0, rows: [{ op: 'upsert', type: 'wine', id: fresh('w2'), seen: null, name: 'x', producers: [{ id: F('a'), role: 'lead' }, { id: F('c'), role: 'lead' }] }] },
      { code: 'unknown_ref', at: 0, rows: [{ op: 'upsert', type: 'year', id: fresh('y1'), seen: null, wine: unknownWine, year: 2001 }] },
      { code: 'duplicate_year', at: 0, rows: [{ op: 'upsert', type: 'year', id: fresh('y2'), seen: null, wine: F('wa'), year: 2001 }] },
      { code: 'type_op', at: 0, rows: [{ op: 'close', type: 'producer', id: F('c'), reason: 'x' }] },
      { code: 'merge_self', at: 0, rows: [{ op: 'merge', type: 'producer', id: F('c'), seen: pc, into: F('c') }] },
      { code: 'merge_cycle', at: 0, rows: [{ op: 'merge', type: 'producer', id: F('a'), seen: sv('producer', F('a')), into: F('b') }] },
      { code: 'merge_cross_wine', at: 0, rows: [{ op: 'merge', type: 'year', id: F('ya1'), seen: sv('year', F('ya1')), into: F('yb1') }] },
      { code: 'merge_chain', at: 10, rows: Array.from({ length: 11 }, (_, k) => ({ op: 'merge', type: 'producer', id: Q(k), seen: sv('producer', Q(k)), into: Q(k + 1) })) },
      { code: 'unmerge_not_merged', at: 0, rows: [{ op: 'unmerge', type: 'producer', id: F('c'), seen: pc }] },
      { code: 'retire_not_live', at: 0, rows: [{ op: 'retire', type: 'producer', id: F('b'), seen: sv('producer', F('b')) }] },
      { code: 'unretire_not_retired', at: 0, rows: [{ op: 'unretire', type: 'producer', id: F('c'), seen: pc }] },
      { code: 'purged', at: 0, rows: [{ op: 'upsert', type: 'producer', id: F('x'), seen: null, name: 'x' }] },
      { code: 'blocked', at: 1, rows: [
        { op: 'upsert', type: 'producer', id: fresh('p3'), seen: null, name: 'x', country: 'XX' },
        { op: 'upsert', type: 'wine', id: fresh('w3'), seen: null, name: 'x', producers: [{ id: fresh('p3'), role: 'lead' }] }] },
    ]
    ok(Object.keys(CLASS).every(c => cases.some(k => k.code === c)) && cases.length === Object.keys(CLASS).length, `a case for each of the ${Object.keys(CLASS).length} row codes`)
    const dsid = `snd-dry.${RUN}`
    const dexp = countOps(cases.map(c => c.rows))
    const d = await call('POST', S, openBody(dsid, dexp, true), DRY)
    ok(d.status === 200, `open a dry-run session with the import-dry key (${d.status})`)
    const wrong: string[] = []
    for (let i = 0; i < cases.length; i++) {
      const c = cases[i]
      const r = await put(dsid, i + 1, c.rows, DRY)
      const e = (r.json?.errors ?? []).filter((x: Json) => x.pos === c.at && x.code === c.code)
      const good = r.json?.outcome === 'dry-run-refused' && e.length === 1 && e[0].class === CLASS[c.code]
        && (c.code !== 'blocked' || e[0].blockedBy === 0)
      if (!good) wrong.push(`${c.code}: ${r.status} ${JSON.stringify(r.json?.errors ?? r.json).slice(0, 240)}`)
    }
    ok(wrong.length === 0, `every row code comes back on its row with its class (${cases.length} dry-run batches)`, wrong)
    const df = await call('POST', `${S}/${dsid}/finalize`, JSON.stringify({ expected: dexp }), DRY)
    ok(df.status === 200 && df.json.batches['dry-run-refused'].length === cases.length, `the dry session closes: ${cases.length} batches dry-run-refused`)
    const after = await q(`SELECT count(*)::int AS k FROM producers WHERE id = ANY($1)`, [[fresh('gone'), fresh('nm'), fresh('p3')]])
    ok(after[0].k === 0, 'a dry run wrote nothing')

    // Batch and session codes, each provoked by a request.
    const http: { code: string; status: number; r: () => Promise<Res> }[] = []
    const one = [{ op: 'upsert', type: 'producer', id: F('c'), seen: pc, region: 'x' }]
    const e1 = { batches: 1, rows: 1, ops: { upsert: 1, merge: 0, unmerge: 0, retire: 0, unretire: 0, close: 0 } }
    const s1 = `snd-codes.${RUN}`
    http.push({ code: 'malformed', status: 400, r: () => call('POST', S, '{"session":', IMP) })
    http.push({ code: 'auth_invalid', status: 401, r: () => raw(port, 'GET', '/api/catalog/v1/handshake', ['Host', H, ...sign('GET', H, '/api/catalog/v1/handshake', '', { ...KEY, secret: sha256Hex('wrong') })]) })
    http.push({ code: 'auth_clock', status: 401, r: () => call('GET', '/api/catalog/v1/handshake', '', KEY, Date.now() - 400_000) })
    http.push({ code: 'key_scope', status: 403, r: () => call('POST', S, openBody(`${s1}.k`, e1, false), KEY) })
    http.push({ code: 'handshake_mismatch', status: 409, r: () => call('POST', S, openBody(`${s1}.h`, e1, false, { schemaFingerprint: '0'.repeat(64) })) })
    http.push({ code: 'large_undeclared', status: 409, r: () => call('POST', S, openBody(`${s1}.l`, { batches: 11, rows: 10_001, ops: { upsert: 10_001, merge: 0, unmerge: 0, retire: 0, unretire: 0, close: 0 } }, false)) })
    http.push({ code: 'session_unknown', status: 404, r: () => put(`${s1}.none`, 1, one) })
    for (const h of http) {
      const r = await h.r()
      ok(r.status === h.status && r.json?.error?.code === h.code, `${h.code} → ${h.status} (${r.status} ${r.json?.error?.code})`)
    }
    // One real session walks through the rest.
    const e2 = { batches: 2, rows: 2, ops: { upsert: 2, merge: 0, unmerge: 0, retire: 0, unretire: 0, close: 0 } }
    ok((await call('POST', S, openBody(s1, e2, false))).status === 200, 'open a real session for the session codes')
    const expect = async (code: string, status: number, r: Res) => ok(r.status === status && r.json?.error?.code === code, `${code} → ${status} (${r.status} ${r.json?.error?.code})`, r.text.slice(0, 200))
    await expect('session_conflict', 409, await call('POST', S, openBody(s1, e1, false)))
    await expect('session_busy', 409, await call('POST', S, openBody(`${s1}.second`, e1, false)))
    await expect('batch_number', 400, await put(s1, 3, one))
    await expect('batch_too_large', 413, await put(s1, 1, Array.from({ length: 1001 }, () => one[0])))
    await expect('batch_unrecorded', 404, await call('GET', `${S}/${s1}/batches/1`))
    await expect('over_declared', 409, await put(s1, 1, [one[0], one[0], one[0]]))
    // `busy`: the admission lock held from outside (a batch applying on another instance).
    await q('SELECT pg_advisory_lock(1986224500, 2)')
    const busy = await call('PUT', `${S}/${s1}/batches/1`, JSON.stringify({ rows: one }))
    await q('SELECT pg_advisory_unlock(1986224500, 2)')
    ok(busy.status === 429 && busy.json?.error?.code === 'busy' && Number(busy.headers['retry-after']) >= 1, `busy → 429 with Retry-After ${busy.headers['retry-after']} while another batch holds admission`)
    const ok1 = await put(s1, 1, one)
    learn(ok1.json)
    ok(ok1.json?.outcome === 'applied', 'the same body resent after the busy answer → applied')
    await expect('incomplete', 409, await call('POST', `${S}/${s1}/finalize`, JSON.stringify({ expected: e2 })))
    await expect('session_shape', 400, await call('POST', `${S}/${s1}/finalize`, JSON.stringify({ expected: e1 })))
    // `ack_expired`: the slot's retention passed (the retention job clears the body later).
    await q(`UPDATE catalog_import_batches SET ack_expires_at = now() - interval '1 second' WHERE session_id = $1 AND n = 1`, [s1])
    await expect('ack_expired', 410, await call('GET', `${S}/${s1}/batches/1`))
    ok((await call('POST', `${S}/${s1}/abandon`, '')).json?.state === 'abandoned', 'abandon the short session')
    await expect('session_closed', 409, await put(s1, 2, [{ ...one[0], seen: sv('producer', F('c')), region: 'y' }]))

    // ── § 9 ─────────────────────────────────────────────────────────────────────────
    console.log('§ 9 a resync after cursor_expired')
    {
      const before = (await q('SELECT n, pruned_below FROM catalog_feed_counter'))[0]
      await q('UPDATE catalog_feed_counter SET pruned_below = n WHERE one')
      try {
        const x = await pull('/api/catalog/v1/feed?after=0&limit=10')
        ok(x.status === 410 && x.json?.error?.code === 'cursor_expired', `a cursor below pruned_below → 410 cursor_expired (${x.status})`)
        const H1 = (await pull('/api/catalog/v1/digest')).json.upTo as number
        const part = F('c')[0]
        let page = '', found = 0, n = 0
        for (; n < 200; n++) {
          const p = await pull(`/api/catalog/v1/entities?type=producer&partition=${part}${page ? `&after=${page}` : ''}&limit=1000`)
          for (const e of p.json.entities) if (e.id.startsWith(`s${RUN}`)) { found++; if (e.lastChange > sv('producer', e.id)) seen.set(`producer:${e.id}`, e.lastChange) }
          if (!p.json.next) break
          page = p.json.next
        }
        const purged = (await pull('/api/catalog/v1/purged')).json.purged as Json[]
        const tail = await pull(`/api/catalog/v1/feed?after=${H1}&limit=1000`)
        ok(found === 19 && purged.some(p => p.type === 'producer' && p.id === F('x') && p.n > 0) && tail.status === 200,
          `resync: fence ${H1} from the digest, partition "${part}" paged (${n + 1} pages, ${found} of ours), the purge listed with its number, the feed followed from the fence (${tail.status})`)
      } finally {
        await q('UPDATE catalog_feed_counter SET pruned_below = $1 WHERE one', [before.pruned_below])
      }
    }

    // ── § 10 ────────────────────────────────────────────────────────────────────────
    console.log('§ 10 the pull limit')
    {
      const statuses: number[] = []
      let retry = ''
      for (let i = 0; i < 121; i++) {
        const r = await call('GET', '/api/catalog/v1/handshake', '', PULL2)
        statuses.push(r.status)
        if (r.status === 429) retry = String(r.headers['retry-after'])
      }
      const okN = statuses.filter(s => s === 200).length
      const other = await pull('/api/catalog/v1/handshake')
      ok(okN === 120 && statuses[120] === 429 && Number(retry) >= 1 && other.status === 200,
        `the setting at 120: 120 pulls a minute per key, the 121st → 429 busy, Retry-After ${retry}; another key unaffected (${okN}, ${statuses[120]}, ${other.status})`)
    }
  } finally {
    // Cleanup: this run's fixture, journalled purges, under the gate (the slots and the feed stay).
    await q('ROLLBACK').catch(() => {})
    await q('BEGIN')
    await q('SELECT pg_advisory_xact_lock_shared(1986224500, 1)')
    await q(`UPDATE wine_vintages SET links_to = NULL, status = 'confirmed' WHERE id LIKE $1 AND links_to IS NOT NULL`, [`s${RUN}%`])
    await q(`UPDATE wine_products SET links_to = NULL, status = 'confirmed' WHERE id LIKE $1 AND links_to IS NOT NULL`, [`s${RUN}%`])
    await q(`UPDATE producers SET links_to = NULL, status = 'confirmed' WHERE id LIKE $1 AND links_to IS NOT NULL`, [`s${RUN}%`])
    await q(`DELETE FROM wine_vintages WHERE id LIKE $1`, [`s${RUN}%`])
    await q(`DELETE FROM product_eans WHERE product_id LIKE $1`, [`s${RUN}%`])
    await q(`DELETE FROM catalog_search_docs WHERE product_id LIKE $1`, [`s${RUN}%`])
    await q(`DELETE FROM wine_products WHERE id LIKE $1`, [`s${RUN}%`])
    await q(`DELETE FROM catalog_search_producer_docs WHERE producer_id LIKE $1`, [`s${RUN}%`])
    await q(`DELETE FROM producers WHERE id LIKE $1`, [`s${RUN}%`])
    await q('COMMIT')
    await db.end()
  }
}

// ── § 1 ─────────────────────────────────────────────────────────────────────────────
console.log('§ 1 the image')
{
  const docker = readFileSync(join(ROOT, 'Dockerfile'), 'utf8')
  ok(/^COPY --from=builder \/app\/lib-node\/raw-target\.cjs \.\/lib-node\/raw-target\.cjs$/m.test(docker), 'the runner copies lib-node/raw-target.cjs by name')
  ok(/^CMD \["node", "--require", "\.\/lib-node\/raw-target\.cjs", "server\.js"\]$/m.test(docker), 'the image starts with the preload')
}

await withServer(true, async (port) => {
  const H = `verre.test:${port}`
  const get = (target: string, headers: string[]) => raw(port, 'GET', target, headers)
  const ids = ['V1StGXR8_Z5jdHi6B-myT', '4f90d13a42AbCdEfGhIjK']

  // ── § 2 ───────────────────────────────────────────────────────────────────────────
  console.log('§ 2 every spelling verifies only against its own bytes')
  const spellings: { name: string; target: string; expect: number }[] = [
    { name: 'no query', target: '/api/catalog/v1/purged', expect: 200 },
    { name: 'a bare ?', target: '/api/catalog/v1/purged?', expect: 200 },
    { name: 'ids with commas', target: `/api/catalog/v1/entities?type=producer&ids=${ids.join(',')}`, expect: 200 },
    { name: 'ids with %2C', target: `/api/catalog/v1/entities?type=producer&ids=${ids.join('%2C')}`, expect: 200 },
    { name: 'ids with %2c', target: `/api/catalog/v1/entities?type=producer&ids=${ids.join('%2c')}`, expect: 200 },
    { name: 'after then limit', target: '/api/catalog/v1/feed?after=0&limit=5', expect: 200 },
    { name: 'limit then after', target: '/api/catalog/v1/feed?limit=5&after=0', expect: 200 },
    { name: 'a duplicate key', target: '/api/catalog/v1/feed?after=1&after=2', expect: 400 },
    { name: 'a partition page', target: '/api/catalog/v1/entities?type=year&partition=A&after=A0000000000000000000z&limit=3', expect: 200 },
    { name: 'the handshake', target: '/api/catalog/v1/handshake', expect: 200 },
  ]
  for (const s of spellings) {
    const r = await get(s.target, ['Host', H, ...sign('GET', H, s.target)])
    ok(r.status === s.expect && (s.expect === 200 || r.json?.error?.code === 'malformed'), `${s.name}: signed as sent → ${s.expect} (${r.status})`, r.text.slice(0, 200))
  }
  let cross = 0, wrong = 0
  for (const a of spellings) for (const b of spellings) {
    if (a === b) continue
    const r = await get(b.target, ['Host', H, ...sign('GET', H, a.target)])
    cross++
    if (!(r.status === 401 && r.json?.error?.code === 'auth_invalid')) { wrong++; console.log(`    ${a.name} → ${b.name}: ${r.status}`) }
  }
  ok(cross === spellings.length * (spellings.length - 1) && wrong === 0, `no spelling's signature verifies another spelling (${cross} pairings, all 401 auth_invalid)`)
  {
    const t = '/api/catalog/v1/handshake'
    const upper = `VERRE.Test:${port}`
    ok((await get(t, ['Host', upper, ...sign('GET', H, t)])).status === 200, 'the Host header is compared lower-cased (VERRE.Test:<port> verifies a verre.test:<port> signature)')
    ok((await get(t, ['Host', H, ...sign('GET', `verre.test:${port + 1}`, t)])).status === 401, 'the port is part of the host: a signature for another port → 401')
    ok((await get(t, ['Host', 'verre.test', ...sign('GET', H, t)])).status === 401, 'a Host without the port the signature names → 401')
    const esc = '/api/catalog/v1/handshak%65'
    const own = await get(esc, ['Host', H, ...sign('GET', H, esc)])
    const plain = await get(esc, ['Host', H, ...sign('GET', H, t)])
    ok(own.status !== 200 && own.status !== 500 && plain.status !== 200, `an escaped path letter is another target: signed as sent ${own.status}, the plain path's signature ${plain.status}, never 200`)
  }

  // ── § 3 ───────────────────────────────────────────────────────────────────────────
  console.log('§ 3 the request line comes from the connection, never from a header')
  {
    const t = '/api/catalog/v1/purged'
    const other = '/api/catalog/v1/purged?'
    const fake = ['X-Verre-Raw-Target', other, 'X-Verre-Raw-Host', H, 'X-Original-URL', other, 'X-Forwarded-Host', H]
    ok((await get(t, ['Host', H, ...fake, ...sign('GET', H, other)])).status === 401, 'old capture names claiming the signed target are ignored (401)')
    ok((await get(t, ['Host', H, ...fake, ...sign('GET', H, t)])).status === 200, 'and they do not disturb a correct request (200)')
    ok((await get(t, ['Host', H, 'Host', H, ...sign('GET', H, t)])).status !== 200, 'two Host headers never verify')
    ok((await get(t, sign('GET', H, t))).status !== 200, 'no Host header never verifies')
    ok((await get(`http://${H}${t}`, ['Host', H, ...sign('GET', H, t)])).status !== 200, 'an absolute-form target never verifies')
    // A GET with a body: Next hands the route none, so the preload reads it from the
    // connection and the signature covers what was actually received (contract § 2).
    const b = '{"x":1}'
    ok((await raw(port, 'GET', t, ['Host', H, 'Content-Length', String(b.length), ...sign('GET', H, t)], b)).status === 401, 'a GET with a body signed as empty → 401 (the received body is hashed)')
    ok((await raw(port, 'GET', t, ['Host', H, 'Content-Length', String(b.length), ...sign('GET', H, t, b)], b)).status === 200, 'a GET with a body signed over that body → 200')
    ok((await raw(port, 'GET', t, ['Host', H, 'Transfer-Encoding', 'chunked', ...sign('GET', H, t)], [Buffer.from('{"x"'), Buffer.from(':1}')])).status === 401, 'a chunked GET signed as empty → 401')
    ok((await raw(port, 'GET', t, ['Host', H, 'Transfer-Encoding', 'chunked', ...sign('GET', H, t, b)], [Buffer.from('{"x"'), Buffer.from(':1}')])).status === 200, 'a chunked GET signed over its decoded body → 200')
    ok((await raw(port, 'GET', t, ['Host', H, 'Transfer-Encoding', 'chunked', ...sign('GET', H, t)], [])).status === 200, 'a chunked GET with nothing in it, signed as empty → 200')
    const big = Buffer.alloc(5 * 1024 * 1024 + 1, 0x20) // the cap (5 MiB) + 1: the client has sent it all when the server decides
    ok((await raw(port, 'GET', t, ['Host', H, 'Transfer-Encoding', 'chunked', ...sign('GET', H, t, big)], [big.subarray(0, 1 << 20), big.subarray(1 << 20)])).status === 413, 'a chunked GET past the 5 MiB cap → 413')
    ok((await raw(port, 'GET', t, ['Host', H, 'Content-Length', '0', ...sign('GET', H, t)])).status === 200, 'a GET with Content-Length: 0 → 200')
  }

  // ── § 4 ───────────────────────────────────────────────────────────────────────────
  console.log('§ 4 the proxy leaves the machine routes alone')
  {
    const r = await get('/api/catalog/v1/handshake', ['Host', H, 'X-Verre-Client', 'ios/0.0.1'])
    ok(r.status === 401 && r.json?.error?.code === 'auth_invalid', `x-verre-client: ios/0.0.1 → the catalogue's own 401, not the version gate (${r.status})`)
    const app = await get('/api/build', ['Host', H, 'X-Verre-Client', 'ios/0.0.1'])
    ok(app.status === 426, `the version gate still answers an app route (${app.status})`)
    // The proxy's exclusion is for the machine routes only: an app route reached through dot
    // segments under catalog/v1 still meets the version gate (or is not routed at all).
    for (const t of ['/api/catalog/v1/../build', '/api/catalog/v1/%2e%2e/build', '/api/catalog/v1/./../build']) {
      const r = await get(t, ['Host', H, 'X-Verre-Client', 'ios/0.0.1'])
      ok(r.status !== 200, `${t} never reaches the app route past the proxy (${r.status})`)
    }
  }

  // ── § 6 ───────────────────────────────────────────────────────────────────────────
  console.log('§ 6 the import routes on the built server')
  {
    const hs = (await get('/api/catalog/v1/handshake', ['Host', H, ...sign('GET', H, '/api/catalog/v1/handshake')])).json
    const send = (method: string, target: string, body: string | Buffer[] = '', key = DRY, signedBody?: string) => {
      const b = Array.isArray(body) ? Buffer.concat(body) : body
      const len = Array.isArray(body) ? [] : ['Content-Length', String(Buffer.byteLength(b))]
      return raw(port, method, target, ['Host', H, 'Content-Type', 'application/json', ...len, ...sign(method, H, target, signedBody ?? b, key)], body)
    }
    const S = '/api/catalog/v1/import/sessions'
    const sid = `snd.${RUN}`
    const rows = [{ op: 'upsert', type: 'producer', id: `snd${RUN}`.padEnd(21, '_'), seen: null, name: 'Sender Producer', website: 'https://example.org/é' }]
    const expected = { batches: 2, rows: 2, ops: { upsert: 2, merge: 0, unmerge: 0, retire: 0, unretire: 0, close: 0 } }
    const openBody = JSON.stringify({ session: sid, contract: 'v1', foldIdentity: hs.foldIdentity, schemaFingerprint: hs.schemaFingerprint, generation: hs.generation, dryRun: true, large: false, expected })
    const o = await send('POST', S, openBody)
    ok(o.status === 200 && o.json.session === sid && o.json.dryRun === true, `POST open (import-dry, a dry run) → 200 (${o.status})`, o.text.slice(0, 300))
    ok((await send('POST', S, openBody, KEY)).json?.error?.code === 'key_scope', 'a pull key on the open → 403 key_scope')
    const b1 = JSON.stringify({ rows })
    const p1 = await send('PUT', `${S}/${sid}/batches/1`, b1)
    ok(p1.status === 200 && p1.json.outcome === 'dry-run-ok' && p1.json.bodySha256 === sha256Hex(b1), `PUT batch 1 with a Content-Length body → dry-run-ok (${p1.status})`, p1.text.slice(0, 300))
    const b2 = JSON.stringify({ rows: [{ ...rows[0], name: 'Sender Producer Two' }] })
    const p2 = await send('PUT', `${S}/${sid}/batches/2`, [Buffer.from(b2.slice(0, 10)), Buffer.from(b2.slice(10))])
    ok(p2.status === 200 && p2.json.outcome === 'dry-run-ok', `PUT batch 2 as a chunked body → dry-run-ok (${p2.status})`, p2.text.slice(0, 300))
    const g = await send('GET', `${S}/${sid}/batches/1`)
    ok(g.status === 200 && g.json.outcome === 'dry-run-ok' && g.json.bodySha256 === p1.json.bodySha256, 'GET batch 1 → the stored ACK')
    const other = await send('PUT', `${S}/${sid}/batches/2`, b1, DRY, b2)
    ok(other.status === 401 && other.json?.error?.code === 'auth_invalid', 'a body other than the one signed → 401 auth_invalid')
    const q = await send('GET', `${S}/${sid}/batches/1?x=1`)
    ok(q.status === 400 && q.json?.error?.code === 'malformed', 'a query on an import route → 400 malformed')
    const f = await send('POST', `${S}/${sid}/finalize`, JSON.stringify({ expected }))
    ok(f.status === 200 && f.json.state === 'closed' && JSON.stringify(f.json.batches['dry-run-ok']) === '[1,2]', `POST finalize → closed (${f.status})`, f.text.slice(0, 300))
    const sid2 = `${sid}.b`
    await send('POST', S, openBody.replace(sid, sid2))
    const a = await send('POST', `${S}/${sid2}/abandon`, '')
    ok(a.status === 200 && a.json.state === 'abandoned', `POST abandon with an empty body → abandoned (${a.status})`, a.text.slice(0, 300))
  }

  await simulatedSender(port, H)
})

// ── § 5 ─────────────────────────────────────────────────────────────────────────────
console.log('§ 5 without the preload')
await withServer(false, async (port) => {
  const H = `verre.test:${port}`
  const t = '/api/catalog/v1/handshake'
  const r = await raw(port, 'GET', t, ['Host', H, ...sign('GET', H, t)])
  ok(r.status === 401 && r.json?.error?.code === 'auth_invalid', `a valid signature on a server started without the preload → 401 auth_invalid (${r.status})`)
})

console.log(`\n${pass} passed, ${failures.length} failed`)
if (failures.length) { for (const f of failures) console.log(`  - ${f}`); process.exit(1) }
process.exit(0)
