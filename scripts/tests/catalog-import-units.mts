// Pure units for the catalogue import + pull API (build plan § 10, `catalog-import-units`):
// no database, no Redis, no server.
//   § 1  the three SQL texts pinned by sha256 (appendices A and B as signed; the fold
//        identity read live from its doc block)
//   § 2  the signing vectors both ways (the file equals a fresh generation; the verifier
//        accepts every vector and refuses every cross-pairing of a signature and a target)
//   § 3  the verifier's refusals, in their order (lib/catalogApi/auth.ts)
//   § 4  CATALOG_API_KEYS parsing
//   § 5  the pull's query parsing; CATALOG_PULL_LIMIT_PER_MINUTE; the limiter's deadline
//   § 6  the pull's wire mapping (allow-lists, statuses, numbers, sorted sets)
//   § 7  the import hold switch
//   § 8  exact JSON: numbers keep their source text, duplicate keys refused; abv, counts
//   § 9  the request bodies' shapes (open, finalize, abandon, batch) and the declared counts
//   § 10 the planner, upsert: every code it can give, `blocked`, the final EAN map, the
//        transitions it hands the executor, `truncated`
//
//   npx tsx scripts/tests/catalog-import-units.mts
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import '../../lib-node/raw-target.cjs'
import { APPENDIX_A_SF1, APPENDIX_B_WD1, FOLD_IDENTITY, splitAppendix } from '../../lib/catalogApi/sql'
import { BODY_CAP, authenticate, parseApiKeys, type KeyScope } from '../../lib/catalogApi/auth'
import { canonicalString, sha256Hex, signCanonical } from '../../lib/catalogApi/signing'
import { PULL_LIMIT_DEFAULT, QueryShape, beforeDeadline, countParam, parseQuery, pullLimitPerMinute } from '../../lib/catalogApi/pull'
import { importHoldActive } from '../../lib/catalogApi/handshake'
import { originWire, producerWire, reportWire, wineWire, wireStatus, yearWire } from '../../lib/catalogApi/wire'
import { VECTORS_PATH, generateVectors, vectorsText } from '../catalog-signing-vectors.mts'
import { diagnosticText } from '../../lib/catalogImport/ack'
import { JsonNumber, abvText, jsonInteger, parseDecimal, parseExactJson } from '../../lib/catalogImport/json'
import { BodyShape, parseAbandonBody, parseBatchBody, parseExpected, parseFinalizeBody, parseOpenBody } from '../../lib/catalogImport/body'
import { MAX_ERRORS, foldCandidates, plan, planFirst, untangle, type PlanResult, type RowError, type State } from '../../lib/catalogImport/plan'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
let pass = 0
const failures: string[] = []
function ok(cond: unknown, label: string) {
  if (cond) { pass++; console.log(`  ok   ${label}`) } else { failures.push(label); console.log(`  FAIL ${label}`) }
}
const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex')
function throws(fn: () => unknown, label: string) {
  try { fn(); ok(false, label) } catch { ok(true, label) }
}

// ── § 1 ──────────────────────────────────────────────────────────────────────────────
console.log('§ 1 the SQL texts')
// The contract v1 appendices exactly as signed (2026-11-30): a changed byte is a new version.
ok(sha(APPENDIX_A_SF1) === 'c06b1d9cdd0af2caee47594c32c02766cfa1d009027431734a18294319086d65', 'appendix A (sf1) is the signed text')
ok(sha(APPENDIX_B_WD1) === '789b7f72e5c3ab7c05557354da0eaaca6f82b24c09c344c57aac44f13f698090', 'appendix B (wd1) is the signed text')
ok(sha(FOLD_IDENTITY) === 'f5a2dba10e4ab965e8d5eedfe1d7edd97955811a72503fd75ee305506a6db43b', 'the fold identity query is pinned')
{
  const doc = readFileSync(join(ROOT, 'docs/dev/proposals/wine-catalog-implementation.md'), 'utf8')
  const m = doc.slice(doc.indexOf('ONE COMPOSITE IDENTITY')).match(/\n {3}```sql\n([\s\S]*?)\n {3}```\n/)
  const block = m ? `${m[1].split('\n').map(l => (l.startsWith('   ') ? l.slice(3) : l)).join('\n')}\n` : null
  ok(block === FOLD_IDENTITY, 'the fold identity query equals its doc block (wine-catalog-implementation.md § Phase 4)')
}
ok(splitAppendix(APPENDIX_A_SF1).query.startsWith('SELECT pg_catalog.encode('), 'A splits after its search_path line')
ok(splitAppendix(APPENDIX_B_WD1).query.trimStart().startsWith('WITH'), 'B splits after its comment header and search_path line')
ok(splitAppendix(APPENDIX_A_SF1).setup === `SET LOCAL search_path = ''`, 'the setup command is the search_path line alone')
throws(() => splitAppendix('SELECT 1'), 'a text without the search_path line is refused')
throws(() => splitAppendix(`SET LOCAL search_path = '';\nSET LOCAL search_path = '';\nSELECT 1`), 'a text with two is refused')

// ── shared: run the verifier as the preload would ──────────────────────────────────────
type Store = { method: string; target: string; host: string | null; bodied: boolean; readBody?: (cap: number) => Promise<{ sha256: Buffer } | 'too-large'> }
const ALS = (globalThis as unknown as Record<symbol, { run<T>(s: Store, f: () => T): T }>)[Symbol.for('verre.catalogApi.rawTarget')]
type Req = { method: string; host: string | null; target: string; headers: Record<string, string>; body?: string | ReadableStream<Uint8Array> }
async function verify(r: Req, scopes: readonly KeyScope[], nowS: number, opts: { noContext?: boolean; reqMethod?: string; bodied?: boolean; readBody?: (cap: number) => Promise<{ sha256: Buffer } | 'too-large'> } = {}) {
  const init: RequestInit & { duplex?: string } = { method: opts.reqMethod ?? r.method, headers: r.headers }
  if (r.body !== undefined && r.method !== 'GET') { init.body = r.body; init.duplex = 'half' }
  const req = new Request(`http://localhost${r.target.startsWith('/') ? r.target : '/x'}`, init)
  const run = () => authenticate(req, scopes, nowS * 1000)
  const res = opts.noContext ? await run() : await ALS.run({ method: r.method, target: r.target, host: r.host, bodied: opts.bodied ?? (r.body !== undefined && r.body !== ''), readBody: opts.readBody }, run)
  if (res.ok) return { status: 200, code: 'ok', body: res.auth.body.toString('utf8') }
  const j = await res.response.json() as { error: { code: string } }
  return { status: res.response.status, code: j.error.code, body: '' }
}
const signed = (v: { keyId: string; timestamp: string; contentSha256: string; signature: string }) => ({
  'x-catalog-key-id': v.keyId, 'x-catalog-timestamp': v.timestamp, 'x-catalog-content-sha256': v.contentSha256, 'x-catalog-signature': v.signature,
})

// ── § 2 ──────────────────────────────────────────────────────────────────────────────
console.log('§ 2 the signing vectors')
const file = JSON.parse(readFileSync(VECTORS_PATH, 'utf8')) as ReturnType<typeof generateVectors>
ok(readFileSync(VECTORS_PATH, 'utf8') === vectorsText(), 'the committed vectors equal a fresh generation')
ok(file.vectors.length >= 12, `at least 12 vectors (${file.vectors.length})`)
const vectorKeys = JSON.stringify(file.keys.map(k => ({ id: k.id, scope: k.id.includes('pull') ? 'pull' : 'import', secret: k.secretHex })))
process.env.CATALOG_API_KEYS = vectorKeys
for (const v of file.vectors) {
  const secret = Buffer.from(file.keys.find(k => k.id === v.keyId)!.secretHex, 'hex')
  const canonical = canonicalString({ method: v.method, host: v.host, target: v.target, keyId: v.keyId, timestamp: v.timestamp, contentSha256: v.contentSha256 })
  ok(sha256Hex(v.body) === v.contentSha256 && canonical === v.canonical && signCanonical(secret, canonical) === v.signature, `${v.name}: hash, canonical and signature recompute`)
  const scope: KeyScope = v.keyId.includes('pull') ? 'pull' : 'import'
  const r = await verify({ method: v.method, host: v.host, target: v.target, headers: signed(v), body: v.body }, [scope], Number(v.timestamp))
  ok(r.status === 200 && r.body === v.body, `${v.name}: the verifier accepts it (${r.code})`)
}
{
  // Every signature verifies ONLY its own bytes: each vector's headers against every other
  // vector's request line (same key and body where the line differs).
  let cross = 0, wrongly = 0
  for (const a of file.vectors) for (const b of file.vectors) {
    if (a === b || a.keyId !== b.keyId || a.body !== b.body || a.canonical === b.canonical) continue
    const r = await verify({ method: b.method, host: b.host, target: b.target, headers: signed(a), body: b.body }, ['pull', 'import'], Number(a.timestamp))
    cross++
    if (r.code !== 'auth_invalid') { wrongly++; console.log(`    ${a.name} verified ${b.name}`) }
  }
  ok(cross > 50 && wrongly === 0, `no signature verifies another vector's request line (${cross} pairings)`)
  const pairs: [string, string][] = [['purged-no-query', 'purged-bare-question-mark'], ['entities-ids', 'entities-ids-escaped-upper'],
    ['entities-ids-escaped-upper', 'entities-ids-escaped-lower'], ['feed', 'feed-query-order'], ['handshake', 'host-case-and-port']]
  for (const [x, y] of pairs) {
    const a = file.vectors.find(v => v.name === x)!, b = file.vectors.find(v => v.name === y)!
    const r = await verify({ method: b.method, host: b.host, target: b.target, headers: signed(a), body: '' }, ['pull'], Number(a.timestamp))
    ok(r.code === 'auth_invalid', `${x} does not verify ${y}`)
  }
  const h = file.vectors.find(v => v.name === 'host-case-and-port')!
  const r = await verify({ method: 'GET', host: 'verre.EXAMPLE:8443', target: h.target, headers: signed(h) }, ['pull'], Number(h.timestamp))
  ok(r.status === 200, 'the host is compared lower-cased (VERRE.example:8443 = Verre.Example:8443)')
}

// ── § 3 ──────────────────────────────────────────────────────────────────────────────
console.log('§ 3 the verifier refuses')
{
  const v = file.vectors.find(x => x.name === 'batch-utf8-body')!
  const T = Number(v.timestamp)
  const base: Req = { method: v.method, host: v.host, target: v.target, headers: signed(v), body: v.body }
  const r = (over: Partial<Req>, scopes: readonly KeyScope[] = ['import'], now = T, opts = {}) => verify({ ...base, ...over }, scopes, now, opts)
  ok((await r({})).status === 200, 'the untouched request passes')
  ok((await r({}, ['import'], T, { noContext: true })).code === 'auth_invalid', 'no preload context → auth_invalid')
  ok((await r({}, ['import'], T, { reqMethod: 'POST' })).code === 'auth_invalid', 'a method differing from the request line → auth_invalid')
  ok((await r({ host: null })).code === 'auth_invalid', 'zero or several Host headers (null) → auth_invalid')
  {
    // A GET / HEAD framed with a body: Next hands the handler none, so only the preload's reader can hash it.
    const g = file.vectors.find(x => x.method === 'GET')!
    const gr: Req = { method: 'GET', host: g.host, target: g.target, headers: signed(g) }
    ok((await verify(gr, ['pull'], Number(g.timestamp))).status === 200, 'a GET without a body passes')
    ok((await verify(gr, ['pull'], Number(g.timestamp), { bodied: true })).code === 'auth_invalid', 'a GET framed with a body and no raw reader (not the preload) → auth_invalid')
    const reader = (bytes: string) => async (cap: number) => (Buffer.byteLength(bytes) > cap ? 'too-large' as const : { sha256: createHash('sha256').update(bytes).digest() })
    ok((await verify(gr, ['pull'], Number(g.timestamp), { bodied: true, readBody: reader('') })).status === 200, 'a GET framed with an EMPTY body (chunked, nothing in it) read raw → passes')
    ok((await verify(gr, ['pull'], Number(g.timestamp), { bodied: true, readBody: reader('x') })).code === 'auth_invalid', 'a GET whose raw body is not the signed one → auth_invalid')
    ok((await verify(gr, ['pull'], Number(g.timestamp), { bodied: true, readBody: async () => 'too-large' as const })).code === 'batch_too_large', 'a raw body past the cap → 413')
  }
  {
    // The import routes admit a body only after the signature verified (an unsigned request
    // never takes a slot): `admitBody` false → 429 busy, and it is never asked for a bad MAC.
    const v = file.vectors.find(x => x.name === 'batch-utf8-body')!
    let asked = 0
    const run = (admit: boolean, headers = signed(v)) => ALS.run({ method: v.method, target: v.target, host: v.host, bodied: true },
      () => authenticate(new Request(`http://localhost${v.target}`, { method: v.method, headers, body: v.body, duplex: 'half' } as RequestInit), ['import'], Number(v.timestamp) * 1000, { admitBody: () => { asked++; return admit } }))
    const busy = await run(false)
    const passed = await run(true)
    const before = asked
    const badMac = await run(true, { ...signed(v), 'x-catalog-signature': '0'.repeat(64) })
    ok(!busy.ok && busy.response.status === 429 && passed.ok && !badMac.ok && asked === before, 'admitBody: refused → 429 busy; admitted → verifies; never asked for a request whose MAC fails')
  }
  ok((await r({ target: `http://verre.example${v.target}` })).code === 'auth_invalid', 'an absolute-form target → auth_invalid')
  ok((await r({ target: `${v.target}?x=é` })).code === 'auth_invalid', 'a non-ASCII target → auth_invalid')
  for (const h of ['x-catalog-key-id', 'x-catalog-timestamp', 'x-catalog-content-sha256', 'x-catalog-signature']) {
    const headers = { ...base.headers }; delete (headers as Record<string, string>)[h]
    ok((await r({ headers })).code === 'auth_invalid', `missing ${h} → auth_invalid`)
  }
  ok((await r({ headers: { ...base.headers, 'x-catalog-signature': v.signature.toUpperCase() } })).code === 'auth_invalid', 'an upper-case signature → auth_invalid')
  ok((await r({ headers: { ...base.headers, 'x-catalog-content-sha256': v.contentSha256.toUpperCase() } })).code === 'auth_invalid', 'an upper-case content hash → auth_invalid')
  ok((await r({ headers: { ...base.headers, 'x-catalog-timestamp': `+${v.timestamp}` } })).code === 'auth_invalid', 'a signed timestamp → auth_invalid')
  ok((await r({}, ['import'], T + 300)).status === 200 && (await r({}, ['import'], T - 300)).status === 200, '±300 s still pass')
  ok((await r({}, ['import'], T + 301)).code === 'auth_clock' && (await r({}, ['import'], T - 301)).code === 'auth_clock', '±301 s → auth_clock')
  ok((await r({ headers: { ...base.headers, 'x-catalog-key-id': 'nobody' } }, ['import'], T + 301)).code === 'auth_clock', 'the clock is checked before the key id (an unknown id says auth_clock too)')
  ok((await r({ headers: { ...base.headers, 'x-catalog-key-id': 'nobody' } })).code === 'auth_invalid', 'an unknown key id → auth_invalid')
  ok((await r({ body: `${v.body} ` })).code === 'auth_invalid', 'a body that differs from its signed hash → auth_invalid')
  ok((await r({ headers: { ...base.headers, 'content-length': String(BODY_CAP + 1) } })).code === 'batch_too_large', 'Content-Length over 5 MiB → 413 batch_too_large')
  {
    const big = Buffer.alloc(BODY_CAP + 1, 0x20)
    const s = sha256Hex(big)
    const canonical = canonicalString({ method: 'PUT', host: v.host, target: v.target, keyId: v.keyId, timestamp: v.timestamp, contentSha256: s })
    const sig = signCanonical(Buffer.from(file.keys.find(k => k.id === v.keyId)!.secretHex, 'hex'), canonical)
    const stream = new ReadableStream<Uint8Array>({ start(c) { for (let i = 0; i < big.length; i += 65536) c.enqueue(big.subarray(i, i + 65536)); c.close() } })
    ok((await r({ body: stream, headers: { ...base.headers, 'x-catalog-content-sha256': s, 'x-catalog-signature': sig } })).code === 'batch_too_large', 'a streamed (chunked) body over the cap → 413 batch_too_large')
    const exact = Buffer.alloc(BODY_CAP, 0x20), s2 = sha256Hex(exact)
    const c2 = canonicalString({ method: 'PUT', host: v.host, target: v.target, keyId: v.keyId, timestamp: v.timestamp, contentSha256: s2 })
    const sig2 = signCanonical(Buffer.from(file.keys.find(k => k.id === v.keyId)!.secretHex, 'hex'), c2)
    const res = await r({ body: new Blob([exact]).stream(), headers: { ...base.headers, 'x-catalog-content-sha256': s2, 'x-catalog-signature': sig2 } })
    ok(res.status === 200 && res.body.length === BODY_CAP, 'a body of exactly the cap passes')
  }
  ok((await r({}, ['pull'])).code === 'key_scope', 'an import key on a pull route → 403 key_scope')
  const saved = process.env.CATALOG_API_KEYS
  delete process.env.CATALOG_API_KEYS
  ok((await r({})).code === 'auth_invalid', 'CATALOG_API_KEYS unset → auth_invalid')
  process.env.CATALOG_API_KEYS = 'not json'
  ok((await r({})).code === 'auth_invalid', 'CATALOG_API_KEYS invalid → auth_invalid')
  process.env.CATALOG_API_KEYS = saved
}

// ── § 4 ──────────────────────────────────────────────────────────────────────────────
console.log('§ 4 CATALOG_API_KEYS')
{
  const s = 'ab'.repeat(32)
  const k = (o: object) => JSON.stringify([o])
  ok(parseApiKeys(undefined).keys.size === 0 && parseApiKeys(undefined).error === null, 'unset: no keys, no error')
  ok(parseApiKeys(' ').error === null && parseApiKeys(' ').keys.size === 0, 'empty: no keys, no error')
  const s2 = 'cd'.repeat(32), s3 = 'ef'.repeat(32)
  const good = parseApiKeys(JSON.stringify([{ id: 'p1', scope: 'pull', secret: s }, { id: 'i1', scope: 'import', secret: s2.toUpperCase() }, { id: 'd1', scope: 'import-dry', secret: s3 }]))
  ok(good.error === null && good.keys.size === 3 && good.keys.get('i1')!.secret.equals(Buffer.from(s2, 'hex')), 'three scopes parse; the secret is the hex-decoded 32 bytes (any case)')
  ok(parseApiKeys(JSON.stringify([{ id: 'i1', scope: 'import', secret: s }, { id: 'd1', scope: 'import-dry', secret: s.toUpperCase() }])).error !== null,
    'two keys sharing one secret (spelled in another case) → error: the holder could sign as either id')
  ok(parseApiKeys('{').error !== null, 'invalid JSON → error')
  ok(parseApiKeys('{}').error !== null, 'not an array → error')
  ok(parseApiKeys(k({ id: 'p1', scope: 'pull', secret: s.slice(2) })).error !== null, 'a 62-hex secret → error')
  ok(parseApiKeys(k({ id: 'p1', scope: 'admin', secret: s })).error !== null, 'an unknown scope → error')
  ok(parseApiKeys(k({ id: 'p 1', scope: 'pull', secret: s })).error !== null, 'a bad key id → error')
  ok(parseApiKeys(k({ id: 'p1', scope: 'pull', secret: s, note: 'x' })).error !== null, 'an unknown field → error')
  ok(parseApiKeys(JSON.stringify([{ id: 'p1', scope: 'pull', secret: s }, { id: 'p1', scope: 'pull', secret: s }])).error !== null, 'a duplicate id → error')
  ok(parseApiKeys(JSON.stringify([s, s2, s3].map((x, i) => ({ id: `p${i}`, scope: 'pull', secret: x })))).error !== null, 'three keys of one scope → error')
  ok(parseApiKeys(JSON.stringify([s, s2].map((x, i) => ({ id: `p${i}`, scope: 'pull', secret: x })))).keys.size === 2, 'two keys of one scope (a rotation) parse')
  ok(parseApiKeys('[{"id":"p1","scope":"pull","secret":"x"}]').keys.size === 0, 'an invalid config carries no keys at all')
  {
    // A secret pasted into the wrong place never reaches the boot log: errors name the entry's
    // index and a fixed reason.
    const leaked = [parseApiKeys(k({ id: 'p1', scope: 'pull', secret: s, [s2]: 1 })), parseApiKeys(k({ id: s2, scope: 'admin', secret: s })),
      parseApiKeys(JSON.stringify([{ id: s2, scope: 'pull', secret: s }, { id: s2, scope: 'pull', secret: s3 }]))]
    ok(leaked.every(c => c.error !== null && !c.error.includes(s2) && !c.error.includes(s)), 'config errors never echo a field name, an id or a secret', leaked.map(c => c.error))
  }
  throws(() => parseExactJson(Buffer.from('['.repeat(33) + ']'.repeat(33))), 'nesting deeper than 32 is refused before it is parsed')
  throws(() => parseExactJson(Buffer.from(`[${'1,'.repeat(300_000)}1]`)), 'a body of more than 300,000 values is refused before it is materialized')
  ok((parseExactJson(Buffer.from(`[${'1,'.repeat(299_998)}1]`)) as unknown[]).length === 299_999, '299,999 values parse')
  // Counted exactly (interpretation 34): the root, every member value and element once. Singleton
  // and empty containers carry no comma of their own, so a comma count would miss them.
  const mixed = (z: number) => Buffer.from(`[${'[0],'.repeat(100_000)}${'{},'.repeat(25_000)}${'{"a":0},'.repeat(12_500)}${'0,'.repeat(z - 1)}0]`)
  // 1 + 100,000 × 2 + 25,000 + 12,500 × 2 + z = 250,001 + z
  ok((parseExactJson(mixed(49_999)) as unknown[]).length === 187_499, 'singletons, empty containers and numbers adding up to exactly 300,000 values parse')
  throws(() => parseExactJson(mixed(50_000)), '… one more value (300,001, with only 187,499 commas) is refused')
  throws(() => parseExactJson(Buffer.from(`${'['.repeat(33)}${']'.repeat(33)}`)), 'nested 33 deep is refused')
  ok(Array.isArray(parseExactJson(Buffer.from(`${'['.repeat(32)}${']'.repeat(32)}`))), 'nested 32 deep parses')
  {
    const long = 'x'.repeat(2_000_000)
    const t0 = Date.now()
    for (let i = 0; i < 1000; i++) diagnosticText(long)
    const ms = Date.now() - t0
    ok(diagnosticText(`a\u0000${'é'.repeat(70)}`) === `a\uFFFD${'é'.repeat(62)}` && diagnosticText('\ud83c') === '\uFFFD' && ms < 1000,
      `diagnosticText walks only its prefix (1,000 × a 2 MB id: ${ms} ms), NUL and lone surrogates replaced`)
  }
  ok(Array.isArray(parseExactJson(Buffer.from('['.repeat(32) + ']'.repeat(32)))), '32 levels parse')
}

// ── § 5 ──────────────────────────────────────────────────────────────────────────────
console.log('§ 5 query parsing')
{
  const P = '/api/catalog/v1/feed'
  const parse = (t: string, allowed = ['after', 'limit']) => { try { return parseQuery(t, P, allowed) } catch (e) { return e instanceof QueryShape ? e : null } }
  ok((parse(P) as Map<string, string>).size === 0, 'no query: no parameters')
  ok((parse(`${P}?`) as Map<string, string>).size === 0, 'a bare ?: no parameters')
  const m = parse(`${P}?after=5&limit=10`) as Map<string, string>
  ok(m.get('after') === '5' && m.get('limit') === '10', 'two parameters')
  ok(parse(`${P}?after=1&after=2`) instanceof QueryShape, 'a duplicate key → malformed')
  ok(parse(`${P}?since=1`) instanceof QueryShape, 'an unknown key → malformed')
  ok(parse(`${P}?after`) instanceof QueryShape && parse(`${P}?=1`) instanceof QueryShape, 'a pair without key or value → malformed')
  ok(parse(`${P}?after=1&&limit=2`) instanceof QueryShape, 'an empty pair → malformed')
  ok(parse(`${P}?after=%E0%A4%A`) instanceof QueryShape, 'bad percent-encoding → malformed')
  ok(parse(`/api/catalog/v1/feed/x?after=1`) instanceof QueryShape, 'another path → malformed')
  ok((parse(`/api/catalog/v1/entities?ids=a%2Cb`.replace('/entities', '/feed'), ['ids']) as Map<string, string>).get('ids') === 'a,b', '%2C decodes to a comma')
  const q = new Map([['n', '007']])
  throws(() => countParam(q, 'n', { min: 0, max: 10, fallback: 0 }), 'a leading zero is not a count')
  throws(() => countParam(new Map([['n', '11']]), 'n', { min: 0, max: 10, fallback: 0 }), 'above max is refused')
  throws(() => countParam(new Map([['n', '0']]), 'n', { min: 1, max: 10, fallback: 1 }), 'below min is refused')
  throws(() => countParam(new Map([['n', '1e3']]), 'n', { min: 0, max: 10000, fallback: 0 }), 'an exponent is refused')
  ok(countParam(new Map(), 'n', { min: 1, max: 10, fallback: 7 }) === 7, 'absent → the fallback')
  // The per-minute pull limit: unset → 300, 0 → none, a typo keeps 300 (and says so).
  const limitFor = (v: string | undefined) => {
    const was = process.env.CATALOG_PULL_LIMIT_PER_MINUTE
    if (v === undefined) delete process.env.CATALOG_PULL_LIMIT_PER_MINUTE; else process.env.CATALOG_PULL_LIMIT_PER_MINUTE = v
    try { return pullLimitPerMinute() } finally { if (was === undefined) delete process.env.CATALOG_PULL_LIMIT_PER_MINUTE; else process.env.CATALOG_PULL_LIMIT_PER_MINUTE = was }
  }
  ok(PULL_LIMIT_DEFAULT === 300, 'the default pull limit is 300 a minute')
  for (const [v, max] of [[undefined, 300], ['', 300], ['  ', 300], ['0', 0], [' 0 ', 0], ['1', 1], ['1200', 1200], ['9999999', 9999999]] as const) {
    const r = limitFor(v)
    ok(r.max === max && r.error === null, `CATALOG_PULL_LIMIT_PER_MINUTE ${JSON.stringify(v)} → ${max}, no error`)
  }
  for (const v of ['-1', '00', '012', '1.5', '1e3', 'off', 'false', '10000000', '120/min']) {
    const r = limitFor(v)
    ok(r.max === 300 && r.error !== null && !r.error.includes(v), `CATALOG_PULL_LIMIT_PER_MINUTE ${JSON.stringify(v)} → keeps 300, with an error that never echoes the value`)
  }
  // The limiter's deadline under a stalled process: a child writes to a pipe after ~10 ms while
  // this process busy-waits past the deadline, so the reply and the timer are ready in one turn.
  const stalled = async (race: (p: Promise<string>, ms: number) => Promise<string>) => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => process.stdout.write("pong"), 10)'], { stdio: ['ignore', 'pipe', 'ignore'] })
    const reply = new Promise<string>(resolve => child.stdout!.once('data', d => resolve(String(d))))
    const answer = race(reply, 50).then(v => v, (e: Error) => e.message)
    const until = Date.now() + 1500
    while (Date.now() < until) { /* the stall */ }
    const got = await answer
    child.kill()
    return got
  }
  const plainRace = (p: Promise<string>, ms: number) => Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('limiter deadline')), ms))])
  ok(await stalled(plainRace) === 'limiter deadline', 'control: a plain race refuses a reply that arrived during a stall (the bug the deadline avoids)')
  ok(await stalled(beforeDeadline) === 'pong', 'beforeDeadline: a reply that arrived during a stall wins over the timer')
  const t0 = Date.now()
  const never = await beforeDeadline(new Promise<string>(() => {}), 100).then(() => 'resolved', (e: Error) => e.message)
  ok(never === 'limiter deadline' && Date.now() - t0 >= 100 && Date.now() - t0 < 1000, `beforeDeadline: no reply → 'limiter deadline' after the deadline (${Date.now() - t0} ms)`)
}

// ── § 6 ──────────────────────────────────────────────────────────────────────────────
console.log('§ 6 the wire mapping')
{
  ok(['provisional', 'confirmed', 'linked', 'archived', 'rejected'].map(wireStatus).join() === 'provisional,confirmed,merged,archived,retired', 'statuses map to the wire names')
  throws(() => wireStatus('owned'), 'an unknown status throws (never passed through)')
  const at = new Date('2026-12-01T08:00:00.123Z')
  const dec = { toString: () => '13.50', valueOf: () => 13.5 }
  const p = producerWire({ id: 'P', name: 'N', country: 'AT', region: null, website: null, status: 'linked', links_to: 'Q', created_at: at, updated_at: at, last_change: 7n })
  ok(JSON.stringify(Object.keys(p)) === JSON.stringify(['id', 'name', 'country', 'region', 'website', 'status', 'linksTo', 'createdAt', 'updatedAt', 'lastChange']), 'producer: exactly the § 7.3 fields')
  ok(p.status === 'merged' && p.linksTo === 'Q' && p.lastChange === 7 && p.createdAt === '2026-12-01T08:00:00.123Z', 'producer: mapped status, number lastChange, ISO UTC time')
  const w = wineWire({ id: 'W', name: 'N', category: 'wine', style: null, colour: 'red', sparkling: false, abv: dec, grapes: ['b', 'a'], region: null, country: null, description: null, vinification: null,
    producers: [['z', 'collaborator'], ['a', 'lead'], ['B', 'collaborator']], eans: ['5', '10', '2'], status: 'rejected', links_to: null, created_at: at, updated_at: at, last_change: 0 })
  ok(JSON.stringify(Object.keys(w)) === JSON.stringify(['id', 'name', 'category', 'style', 'colour', 'sparkling', 'abv', 'grapes', 'region', 'country', 'description', 'vinification', 'producers', 'eans', 'status', 'linksTo', 'createdAt', 'updatedAt', 'lastChange']), 'wine: exactly the § 5.1 fields + status, linksTo, times, lastChange')
  ok(w.abv === 13.5 && typeof w.abv === 'number', 'a Decimal abv goes out as a JSON number (13.50 → 13.5)')
  ok(JSON.stringify(w.producers) === '[{"id":"B","role":"collaborator"},{"id":"a","role":"lead"},{"id":"z","role":"collaborator"}]', 'producer links sorted by id, code-unit order')
  ok(JSON.stringify(w.eans) === '["10","2","5"]' && JSON.stringify(w.grapes) === '["b","a"]', 'EANs sorted; grapes kept as stored (a list, not a set)')
  ok(w.status === 'retired' && w.lastChange === 0, 'a retired wine never journalled: lastChange 0')
  const y = yearWire({ id: 'Y', product_id: 'W', year: null, abv: null, grapes: [], grapes_override: false, status: 'confirmed', links_to: null, created_at: at, updated_at: at, last_change: 3 })
  ok(JSON.stringify(Object.keys(y)) === JSON.stringify(['id', 'wine', 'year', 'abv', 'grapes', 'grapesOverride', 'status', 'linksTo', 'createdAt', 'updatedAt', 'lastChange']) && y.wine === 'W' && y.year === null, 'year: exactly the § 5.1 fields, `wine` = its product id, NV = null')
  const r = reportWire({ id: 12, entity_id: 'Y', abv: dec, created_at: at, resolved_at: null, resolution: null, note: null, last_change: 9n })
  ok(JSON.stringify(Object.keys(r)) === JSON.stringify(['id', 'reason', 'year', 'abv', 'createdAt', 'resolvedAt', 'resolution', 'note', 'lastChange']) && r.id === 12 && r.reason === 'user-abv' && r.resolvedAt === null, 'report: exactly the § 7.3 fields, a number id, open = nulls')
  const base = { n: 1n, entity_type: 'wine' as const, entity_id: 'W', op: 'update' }
  ok(JSON.stringify(originWire({ ...base, origin_kind: 'import', origin_actor: null, origin_session: 's', origin_batch: 2, origin_pos: [3, 17] })) === '{"kind":"import","session":"s","batch":2,"pos":[3,17]}', 'origin import: session, batch, pos')
  ok(JSON.stringify(originWire({ ...base, origin_kind: 'app', origin_actor: 'staff', origin_session: null, origin_batch: null, origin_pos: null })) === '{"kind":"app","actor":"staff"}', 'origin app: the actor, never who')
  ok(JSON.stringify(originWire({ ...base, origin_kind: 'other', origin_actor: null, origin_session: null, origin_batch: null, origin_pos: null })) === '{"kind":"other"}', 'origin other')
}

// ── § 7 ──────────────────────────────────────────────────────────────────────────────
console.log('§ 7 the import hold')
{
  const was = process.env.CATALOG_IMPORT_HOLD
  const at = (v: string | undefined) => { if (v === undefined) delete process.env.CATALOG_IMPORT_HOLD; else process.env.CATALOG_IMPORT_HOLD = v; return importHoldActive() }
  ok(!at(undefined) && !at('') && !at('0') && !at('false') && !at(' FALSE '), 'unset, empty, 0, false: off')
  ok(at('1') && at('true') && at('restore 2026-12-01') && at('yes'), 'anything else: on')
  at(was)
}

// ── § 8 ──────────────────────────────────────────────────────────────────────────────
console.log('§ 8 exact JSON and decimals')
{
  const v = parseExactJson(Buffer.from('{"a":1.25e1,"b":[48213,4.8213e4],"c":"x"}')) as Record<string, unknown>
  ok(v.a instanceof JsonNumber && (v.a as JsonNumber).source === '1.25e1', 'a number keeps its source text (1.25e1)')
  throws(() => parseExactJson(Buffer.from('{"a":1,"a":2}')), 'a duplicate key is refused')
  throws(() => parseExactJson(Buffer.from('{"a":{"b":1,"b":1}}')), 'a duplicate key in a nested object is refused')
  ok((parseExactJson(Buffer.from('{"a":{"b":1},"b":{"a":1},"s":"\\"a\\":1,\\"a\\""}')) as Record<string, unknown>).s !== undefined, 'equal keys in different objects, and keys inside strings, are fine')
  throws(() => parseExactJson(Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d])), 'invalid UTF-8 is refused')
  const abv = (src: string) => abvText(new JsonNumber(src))
  const cases: [string, string | null][] = [
    ['13', '13'], ['13.5', '13.5'], ['13.50', '13.5'], ['1.25e1', '12.5'], ['125e-1', '12.5'], ['2.5E+1', '25'], ['0', '0'], ['-0', '0'],
    ['0.01', '0.01'], ['25', '25'], ['25.00', '25'], ['0e5', '0'], ['25.01', null], ['-1', null], ['13.555', null], ['0.001', null],
    ['1e2', null], ['1e-400', null], ['1e400', null], ['99999999999999999999.5', null], ['12.50000000000000000001', null],
  ]
  ok(cases.every(([src, want]) => abv(src) === want), `abv: exact from the source text, 0 to 25, two decimals at most (${cases.filter(([src, want]) => abv(src) !== want).map(c => c[0]).join(' ') || 'all'})`)
  {
    // A long zero run before a last digit: the trailing-zero scan is one pass (it was quadratic:
    // 32,000 zeros held the event loop 377 ms in one call). 400,000 zeros must stay fast.
    const long = `1${'0'.repeat(400_000)}1`
    const t0 = Date.now()
    const d = parseDecimal(long)
    const dz = parseDecimal(`1${'0'.repeat(400_000)}`)
    const ms = Date.now() - t0
    ok(d !== null && d.digits.length === 400_002 && d.exp === 0 && dz?.digits === '1' && dz.exp === 400_000 && ms < 200, `400,000 zeros parse in one pass (${ms} ms)`)
    ok(abv(`1${'0'.repeat(200_000)}e-200000`) === '1' && abv(`1${'0'.repeat(200_000)}`) === null, 'an alcohol with a long mantissa: exponent cancellation exact, an oversized one refused before any BigInt')
  }
  const int = (src: string) => jsonInteger(new JsonNumber(src))
  ok(int('48213') === 48213n && int('4.8213e4') === 48213n && int('0') === 0n && int('9007199254740993') === 9007199254740993n, 'integers exact (exponents too; past 2^53)')
  ok(int('1.5') === null && int('1e-1') === null && int('1e41') === null && jsonInteger('7') === null, 'a fraction, a too-large exponent, a string: not integers')
}

// ── § 9 ──────────────────────────────────────────────────────────────────────────────
console.log('§ 9 the request bodies')
{
  const ops = { upsert: 2, merge: 0, unmerge: 0, retire: 0, unretire: 0, close: 1 }
  const open = { session: 'd-2026-12-04-a', contract: 'v1', foldIdentity: 'fold1:x', schemaFingerprint: 'y', generation: 'gen1:z', dryRun: false, large: false, expected: { batches: 2, rows: 3, ops } }
  const b = (o: unknown) => Buffer.from(JSON.stringify(o))
  const shape = (fn: () => unknown, label: string) => { try { fn(); ok(false, label) } catch (e) { ok(e instanceof BodyShape, label) } }
  ok(parseOpenBody(b(open)).expected.ops.close === 1, 'a well-formed open parses')
  shape(() => parseOpenBody(b({ ...open, note: 1 })), 'open: an unknown field → malformed')
  shape(() => parseOpenBody(b({ ...open, session: 'a/b' })), 'open: a session id outside [A-Za-z0-9._-] → malformed')
  for (const dots of ['.', '..']) shape(() => parseOpenBody(b({ ...open, session: dots })), `open: the session id "${dots}" (a path segment the router resolves away) → malformed`)
  ok(parseOpenBody(b({ ...open, session: '...' })).session === '...', 'open: "..." is an ordinary id')
  shape(() => parseOpenBody(b({ ...open, session: 'x'.repeat(65) })), 'open: a 65-character session id → malformed')
  shape(() => parseOpenBody(b({ ...open, dryRun: 'false' })), 'open: dryRun a string → malformed')
  shape(() => parseOpenBody(b({ ...open, large: undefined })), 'open: large missing → malformed')
  ok(parseOpenBody(b({ ...open, schemaFingerprint: 'f'.repeat(5000) })).schemaFingerprint.length === 5000, 'open: a 5,000-character fingerprint parses (the comparison refuses it, not the shape)')
  shape(() => parseOpenBody(b({ ...open, schemaFingerprint: 7 })), 'open: a fingerprint that is not a string → malformed')
  // The generation is a required pin (amendment A1, ruled 2026-12-02), any string like the others.
  ok(parseOpenBody(b(open)).generation === 'gen1:z', 'open: the generation is read')
  shape(() => parseOpenBody(b({ ...open, generation: undefined })), 'open: the generation missing → malformed (required)')
  shape(() => parseOpenBody(b({ ...open, generation: null })), 'open: the generation null → malformed')
  ok(parseOpenBody(b({ ...open, generation: 'g'.repeat(500) })).generation.length === 500, 'open: a 500-character generation parses (the comparison refuses it)')
  shape(() => parseOpenBody(b({ ...open, expected: { ...open.expected, batches: 100_001 } })), 'expected: 100,001 batches (past the published maximum) → malformed')
  ok(parseOpenBody(b({ ...open, expected: { batches: 100_000, rows: 100_000_000, ops: { ...open.expected.ops, upsert: 100_000_000 - open.expected.rows + open.expected.ops.upsert } } })).expected.batches === 100_000,
    'expected: exactly the maxima (100,000 batches, 100 million rows) parses')
  shape(() => parseExpected({ batches: new JsonNumber('0'), rows: new JsonNumber('0'), ops }), 'expected: 0 batches → malformed')
  shape(() => parseOpenBody(b({ ...open, expected: { ...open.expected, rows: 4 } })), 'expected: ops not adding up to rows → malformed')
  shape(() => parseOpenBody(b({ ...open, expected: { ...open.expected, ops: { ...ops, close: undefined } } })), 'expected: an op missing → malformed')
  shape(() => parseOpenBody(b({ ...open, expected: { ...open.expected, ops: { ...ops, delete: 0 } } })), 'expected: an unknown op → malformed')
  shape(() => parseOpenBody(b({ ...open, expected: { ...open.expected, rows: 2.5 } })), 'expected: a fractional count → malformed')
  ok(parseFinalizeBody(b({ expected: open.expected })).batches === 2, 'finalize: { expected }')
  shape(() => parseFinalizeBody(b({ expected: open.expected, extra: true })), 'finalize: an unknown field → malformed')
  parseAbandonBody(Buffer.alloc(0)); parseAbandonBody(b({}))
  ok(true, 'abandon: an empty body or {}')
  shape(() => parseAbandonBody(b({ reason: 'x' })), 'abandon: a field → malformed')
  const batch = parseBatchBody(b({ rows: [{ op: 'upsert' }, { op: 'close' }, { op: 'upsert', type: 'x' }] }))
  ok(batch !== 'too-many' && batch.counts.upsert === 2 && batch.counts.close === 1 && batch.counts.merge === 0, 'a batch: rows counted per op')
  ok(parseBatchBody(b({ rows: Array.from({ length: 1001 }, () => ({ op: 'upsert' })) })) === 'too-many', '1,001 rows: too many (413)')
  shape(() => parseBatchBody(b({ rows: [{ type: 'producer' }] })), 'a batch: a row without op → malformed')
  shape(() => parseBatchBody(b({ rows: [{ op: 'delete' }] })), 'a batch: an unknown op → malformed')
  shape(() => parseBatchBody(b({ rows: [[]] })), 'a batch: a row that is not an object → malformed')
  shape(() => parseBatchBody(b({ rows: [], more: 1 })), 'a batch: a field beside rows → malformed')
}

// ── § 10 ─────────────────────────────────────────────────────────────────────────────
console.log('§ 10 the planner: upsert')
{
  const I = (s: string) => s.padEnd(21, '_')
  const [P, PM, PR, PV, PX, W, W2, W3, WO, WM, WR, Y1, Y2, Y5, Y6, X1, X2, X3] =
    ['P', 'PM', 'PR', 'PV', 'PX', 'W', 'W2', 'W3', 'WO', 'WM', 'WR', 'Y1', 'Y2', 'Y5', 'Y6', 'X1', 'X2', 'X3'].map(I)
  const ean = (body: string) => { let t = 0, w = 3; for (let i = body.length - 1; i >= 0; i--) { t += Number(body[i]) * w; w = 4 - w } return `${body}${(10 - (t % 10)) % 10}` }
  const [E1, E2, E3, E4] = [ean('400000000001'), ean('400000000002'), ean('400000000003'), ean('400000000004')]
  const YO = I('YO')
  const producer = (id: string, status = 'confirmed', linksTo: string | null = null) => [id, { id, name: id, country: null, region: null, website: null, status, linksTo }] as const
  const wine = (id: string, o: Partial<State['wines'] extends Map<string, infer V> ? V : never> = {}) => [id, {
    id, scope: 'shared', name: id, category: 'wine', style: null, colour: null, sparkling: false, abv: null, grapes: [], region: null,
    country: null, description: null, vinification: null, status: 'confirmed', linksTo: null, producers: [{ id: P, role: 'lead' as const }], eans: [], ...o,
  }] as const
  const year = (id: string, w: string, y: number | null, status = 'confirmed') => [id, { id, wine: w, year: y, abv: null, grapes: [], grapesOverride: false, status, linksTo: null }] as const
  const fold = (s: string) => s.replace(/[\s​]+/g, ' ').trim().toLowerCase()
  const state = (rows: Record<string, unknown>[]): State => ({
    producers: new Map([producer(P), producer(PM, 'linked', P), producer(PR, 'rejected'), producer(PV, 'provisional')]),
    wines: new Map([
      wine(W, { eans: [E1] }), wine(W2, { eans: [E2] }), wine(W3, { producers: [{ id: P, role: 'lead' }, { id: PM, role: 'collaborator' }] }),
      wine(WO, { scope: 'owned' }), wine(WM, { status: 'linked', linksTo: W }), wine(WR, { status: 'rejected' }),
    ]),
    years: new Map([year(Y1, W, 2019), year(Y2, W, null), year(Y5, W2, 2019), year(Y6, WM, 2000, 'linked'), year(YO, WO, 2018)]),
    eanOwner: new Map([[E1, W], [E2, W2], [E4, WO]]),
    privateEanOwners: new Set([WO]),
    lastChange: new Map([[`producer:${P}`, 10n], [`wine:${W}`, 20n], [`year:${Y1}`, 30n], [`producer:${PV}`, 5n]]),
    purged: new Set([`producer:${PX}`]),
    folds: new Map(foldCandidates(rows).map(s => [s, fold(s)])),
    reports: new Map(),
    priors: new Map(),
  })
  const num = (s: string | number) => new JsonNumber(String(s))
  // Rows as the body parser hands them: numbers are JsonNumbers.
  const J = (r: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === 'number' ? num(v) : v]))
  const run = (rows: Record<string, unknown>[]): PlanResult => { const rs = rows.map(J); return plan(rs, state(rs)) }
  const codes = (r: PlanResult) => (r.ok ? 'ok' : r.errors.map(e => `${e.pos}:${e.code}${e.field ? `(${e.field})` : ''}`).join(' '))
  const expect = (rows: Record<string, unknown>[], want: string, label: string) => {
    const got = codes(run(rows))
    ok(got === want, `${label} → ${want}${got === want ? '' : ` (got ${got})`}`)
  }
  const up = (type: string, id: string, seen: number | null, f: Record<string, unknown> = {}) => ({ op: 'upsert', type, id, seen, ...f })
  const lead = (id: string) => [{ id, role: 'lead' }]

  // shape
  expect([{ op: 'upsert', id: X1, seen: null }], '0:field_missing(type)', 'no type')
  expect([up('vintage', X1, null)], '0:field_invalid(type)', 'an unknown type')
  expect([{ op: 'close', type: 'producer', id: P }], '0:type_op(type)', 'close of a producer')
  expect([up('report', X1, null)], '0:type_op(type)', 'upsert of a report')
  expect([{ op: 'upsert', type: 'producer', seen: null, name: 'n' }], '0:field_missing(id)', 'no id')
  expect([up('producer', 'short', null, { name: 'n' })], '0:field_invalid(id)', 'a malformed id')
  expect([{ op: 'upsert', type: 'producer', id: X1, name: 'n' }], '0:field_missing(seen)', 'no seen')
  expect([up('producer', P, -1)], '0:field_invalid(seen)', 'a negative seen')
  expect([{ ...up('producer', P, null), seen: num('10.5') }], '0:field_invalid(seen)', 'a fractional seen')
  expect([{ ...up('producer', P, null), seen: '10' }], '0:field_invalid(seen)', 'a string seen')
  expect([up('producer', X1, null, { name: 'n', nickname: 'x' })], '0:field_unknown(nickname)', 'an unknown field')
  // seen, existence
  expect([up('producer', X1, null, { name: 'New' })], 'ok', 'a create')
  expect([up('producer', P, 9, { name: 'x' })], '0:stale(seen)', 'seen behind lastChange')
  expect([up('producer', P, 10, { name: 'x' })], 'ok', 'seen = lastChange')
  expect([up('producer', P, null, { name: 'x' })], '0:exists', 'a create of an existing id')
  expect([up('producer', PV, 0)], '0:stale(seen)', 'seen 0 on a journalled entity')
  expect([up('producer', X1, 5, { name: 'x' })], '0:gone', 'an update of an id not on prod')
  expect([up('producer', PX, null, { name: 'x' })], '0:purged', 'a create of a purged id')
  expect([up('producer', PX, 3, { name: 'x' })], '0:gone', 'an update of a purged id')
  expect([up('wine', WO, null, { name: 'x', producers: lead(P) })], '0:exists', 'a create of an owned wine\'s id')
  expect([up('wine', WO, 0, { name: 'x' })], '0:gone', 'an update of an owned wine')
  expect([up('producer', X1, null, { name: 'A' }), up('producer', X1, null, { name: 'B' })], 'ok', 'a later row on an id created in the batch sends seen null')
  expect([up('producer', X1, null, { name: 'A' }), up('producer', X1, 0, { name: 'B' })], '1:stale(seen)', '… a number there is stale')
  expect([up('producer', P, 10, { name: 'A' }), up('producer', P, 10, { name: 'B' })], 'ok', 'two rows of one entity both send the pre-batch value')
  // producer fields
  expect([up('producer', X1, null, {})], '0:field_missing(name)', 'a create without name')
  expect([up('producer', P, 10, { name: null })], '0:field_invalid(name)', 'a null name')
  expect([up('producer', P, 10, { name: ' ​ ' })], '0:field_invalid(name)', 'a name blank once folded')
  expect([up('producer', P, 10, { name: 'x'.repeat(256) })], '0:field_invalid(name)', 'a 256-character name')
  expect([up('producer', P, 10, { name: '🍷'.repeat(255) })], 'ok', '255 code points (510 UTF-16 units) is fine')
  expect([up('producer', P, 10, { name: 'a\u0000b' })], '0:field_invalid(name)', 'a NUL')
  expect([up('producer', P, 10, { name: 'a\ud800b' })], '0:field_invalid(name)', 'a lone surrogate')
  expect([up('producer', P, 10, { country: 'XX' })], '0:field_invalid(country)', 'a country outside the list')
  expect([up('producer', P, 10, { country: 'at' })], '0:field_invalid(country)', 'a lower-case country (nothing normalised)')
  expect([up('producer', P, 10, { country: null, region: null, website: null })], 'ok', 'nulls where the table allows them')
  expect([up('producer', P, 10, { website: 'ftp://example.org' })], '0:field_invalid(website)', 'an ftp website')
  expect([up('producer', P, 10, { website: 'https://exa mple.org' })], '0:field_invalid(website)', 'a website with a space')
  expect([up('producer', P, 10, { website: 'https://example.org/' + 'x'.repeat(493) })], '0:field_invalid(website)', 'a 513-character website')
  expect([up('producer', P, 10, { website: 'HTTPS://Example.org/A?b=1' })], 'ok', 'a website as sent (no normalising)')
  expect([up('producer', P, 10, { region: '  ' })], '0:field_invalid(region)', 'a blank region')
  // wine fields
  expect([up('wine', X1, null, {})], '0:field_missing(name) 0:field_missing(producers)', 'a wine create needs name and producers')
  expect([up('wine', X1, null, { name: 'n', producers: [] })], '0:lead_count(producers)', 'no lead')
  expect([up('wine', X1, null, { name: 'n', producers: [{ id: P, role: 'lead' }, { id: PV, role: 'lead' }] })], '0:lead_count(producers)', 'two leads')
  expect([up('wine', X1, null, { name: 'n', producers: [{ id: P, role: 'lead' }, { id: P, role: 'collaborator' }] })], '0:field_invalid(producers)', 'one producer twice')
  expect([up('wine', X1, null, { name: 'n', producers: [{ id: P, role: 'owner' }] })], '0:field_invalid(producers)', 'an unknown role')
  expect([up('wine', X1, null, { name: 'n', producers: [{ id: P, role: 'lead', share: 1 }] })], '0:field_invalid(producers)', 'a link with an extra key')
  expect([up('wine', X1, null, { name: 'n', producers: lead(X2) })], '0:unknown_ref(producers)', 'a link to an unknown producer')
  expect([up('wine', X1, null, { name: 'n', producers: lead(PM) })], '0:ref_merged(producers)', 'a link to a merged-away producer')
  expect([up('wine', X1, null, { name: 'n', producers: lead(PR) })], '0:ref_retired(producers)', 'a link to a retired producer')
  expect([up('wine', W3, 0, { producers: [{ id: P, role: 'lead' }, { id: PM, role: 'collaborator' }] })], 'ok', 'a stored link to a merged-away producer, left as stored, is not checked')
  expect([up('producer', X2, null, { name: 'N' }), up('wine', X1, null, { name: 'n', producers: lead(X2) })], 'ok', 'a link to a producer created earlier in the batch')
  for (const [f, v] of [['category', 'beer'], ['category', null], ['style', 'sweet'], ['colour', 'pink'], ['sparkling', null], ['sparkling', 'true'],
    ['abv', 26], ['abv', 12.345], ['abv', '13'], ['grapes', 'Riesling'], ['grapes', [1]], ['grapes', null], ['description', 'd'.repeat(1001)],
    ['vinification', ' '], ['eans', [E1, E1]], ['eans', ['40000000000']], ['eans', [E1.slice(0, -1) + ((Number(E1.at(-1)) + 1) % 10)]], ['eans', null]] as const) {
    expect([up('wine', W, 20, { [f]: v })], `0:field_invalid(${f})`, `wine ${f} = ${JSON.stringify(v)?.slice(0, 24)}`)
  }
  expect([up('wine', W, 20, { category: 'wine', style: null, colour: 'rose', sparkling: true, abv: 0, grapes: [], region: null, description: null, vinification: null, eans: [E1] })], 'ok', 'every wine field at an allowed value')
  // years
  expect([up('year', X1, null, {})], '0:field_missing(wine) 0:field_missing(year)', 'a year create needs wine and year')
  expect([up('year', X1, null, { wine: W, year: 1799 })], '0:field_invalid(year)', 'year 1799')
  expect([up('year', X1, null, { wine: W, year: 2201 })], '0:field_invalid(year)', 'year 2201')
  expect([up('year', X1, null, { wine: W, year: 2020.5 })], '0:field_invalid(year)', 'a fractional year')
  expect([up('year', X1, null, { wine: X2, year: 2020 })], '0:unknown_ref(wine)', 'a year of an unknown wine')
  expect([up('year', X1, null, { wine: WO, year: 2020 })], '0:unknown_ref(wine)', 'a year of an owned wine')
  expect([up('year', X1, null, { wine: WM, year: 2020 })], '0:ref_merged(wine)', 'a year of a merged-away wine')
  expect([up('year', X1, null, { wine: WR, year: 2020 })], '0:ref_retired(wine)', 'a year of a retired wine')
  expect([up('year', X1, null, { wine: W, year: 2019 })], '0:duplicate_year(year)', 'a second 2019')
  expect([up('year', X1, null, { wine: W, year: null })], '0:duplicate_year(year)', 'a second non-vintage')
  expect([up('year', Y1, 30, { wine: W2 })], '0:duplicate_year(year)', 'a move onto a wine that has that year')
  expect([up('year', Y1, 30, { year: 2018 }), up('year', X1, null, { wine: W, year: 2019 })], 'ok', 'a slot freed earlier in the batch is free')
  expect([up('year', X1, null, { wine: W, year: 2019 }), up('year', Y1, 30, { year: 2018 })], '0:duplicate_year(year)', '… but not before the row that frees it')
  expect([up('year', Y6, 0, { abv: 12 })], 'ok', 'a merged-away year under its merged-away wine, left as stored, can be updated')
  expect([up('year', Y1, 30, { grapesOverride: true })], '0:field_missing(grapes)', 'grapesOverride true without grapes')
  expect([up('year', Y1, 30, { grapes: ['Riesling'] })], '0:field_invalid(grapes)', 'grapes while grapesOverride is false')
  expect([up('year', Y1, 30, { grapes: ['Riesling'], grapesOverride: true })], 'ok', 'grapes with grapesOverride true')
  expect([up('year', Y1, 30, { grapes: [], grapesOverride: true })], 'ok', '[] means "known: none listed"')
  // EANs at batch end
  expect([up('wine', W2, 0, { eans: [E1, E2] })], '0:ean_conflict(eans)', 'claiming an EAN held by a wine not in the batch')
  expect([up('wine', W2, 0, { eans: [E1, E2] }), up('wine', W, 20, { eans: [E1] })], '0:ean_conflict(eans) 1:ean_conflict(eans)', 'two wines claiming one EAN (the old owner keeping it)')
  expect([up('wine', W2, 0, { eans: [E1, E2] }), up('wine', W, 20, { eans: [] })], 'ok', 'a move with both final sets, new owner first')
  expect([up('wine', W, 20, { eans: [] }), up('wine', W2, 0, { eans: [E1, E2] })], 'ok', '… old owner first')
  expect([up('wine', W, 20, { eans: [E3] }), up('wine', W, 20, { eans: [] }), up('wine', W2, 0, { eans: [E1, E2, E3] })], 'ok', 'the LAST set sent is the final set')
  {
    const r = run([up('wine', W2, 0, { eans: [E1, E2] })])
    const e = r.ok ? null : r.errors[0]
    ok(e && JSON.stringify(e.detail) === JSON.stringify({ ean: E1, wines: [W2, W], positions: [0] }), 'ean_conflict names both wines and the row positions')
  }
  {
    // Contract § 4.3: a row that depends on a refused row is listed `blocked`, an EAN conflict
    // included (it is decided at batch end, so the batch is planned again with it refused).
    const r = run([up('wine', X1, null, { name: 'n', producers: lead(P), eans: [E1] }), up('year', X2, null, { wine: X1, year: 2020 }), up('producer', X3, null, { name: ' ' })])
    ok(codes(r) === '0:ean_conflict(eans) 1:blocked 2:field_invalid(name)' && !r.ok && r.errors[1].blockedBy === 0,
      'a year under a create refused for its EAN → blocked by it; an independent bad row keeps its own error', codes(r))
  }
  // Nothing private to one user is ever named (contract § 7.3): an owned wine's year, an owned
  // wine holding an EAN.
  {
    const r = run([up('year', X1, null, { wine: WO, year: 2018 })])
    ok(codes(r) === '0:unknown_ref(wine)', 'a year onto an owned wine: unknown_ref only, its existing year never named as a duplicate holder', codes(r))
    const e = run([up('wine', W2, 0, { eans: [E2, E4] })])
    const c = e.ok ? null : e.errors.find(x => x.code === 'ean_conflict')
    ok(c && JSON.stringify(c.detail) === JSON.stringify({ ean: E4, wines: [W2], positions: [0] }), 'an EAN held by an owned wine still conflicts, without naming the holder', c?.detail)
  }
  // Dense EAN overlap: 300 new wines claiming the same 40 codes (12,000 conflicts) is planned
  // in bounded time and memory, each conflict naming two wines, the ACK cut at 1,000 errors.
  {
    const codes40 = Array.from({ length: 40 }, (_, i) => ean(`41000000${String(i).padStart(4, '0')}`))
    const rows = Array.from({ length: 300 }, (_, i) => up('wine', I(`D${i}`), null, { name: 'n', producers: lead(P), eans: codes40 }))
    const t0 = Date.now()
    const r = run(rows)
    const ms = Date.now() - t0
    ok(!r.ok && r.truncated && r.errors.length === 1000 && r.errors.every(x => x.code === 'ean_conflict' && (x.detail!.wines as string[]).length === 2) && ms < 5000,
      `300 wines × 40 shared codes: refused, truncated at 1,000, two wines per conflict (${ms} ms)`)
  }
  // Size caps (interpretation 32): grapes ≤ 50 names of ≤ 100 characters, eans ≤ 50, producers ≤ 20.
  {
    const eansN = (n: number) => Array.from({ length: n }, (_, i) => ean(`42000000${String(i).padStart(4, '0')}`))
    const prods = (n: number) => [{ id: P, role: 'lead' }, ...Array.from({ length: n - 1 }, (_, i) => ({ id: I(`Q${i}`), role: 'collaborator' }))]
    expect([up('wine', X1, null, { name: 'n', producers: lead(P), grapes: Array.from({ length: 51 }, (_, i) => `g${i}`) })], '0:field_invalid(grapes)', '51 grapes')
    expect([up('wine', X1, null, { name: 'n', producers: lead(P), grapes: ['g'.repeat(101)] })], '0:field_invalid(grapes)', 'a grape of 101 characters')
    expect([up('wine', X1, null, { name: 'n', producers: lead(P), eans: eansN(51) })], '0:field_invalid(eans)', '51 EANs')
    expect([up('wine', X1, null, { name: 'n', producers: prods(21) })], '0:field_invalid(producers)', '21 producer links')
    const atCap = run([up('wine', X1, null, { name: 'n', producers: lead(P), grapes: Array.from({ length: 50 }, (_, i) => `${i}`.padEnd(100, 'g')), eans: eansN(50) })])
    ok(atCap.ok || !atCap.errors.some(e => e.field === 'grapes' || e.field === 'eans'), 'exactly at the caps (50 grapes of 100 characters, 50 EANs): no size error', codes(atCap))
  }
  // A huge string is refused by its length: never folded in SQL (foldCandidates leaves it out)
  // nor spread into code points.
  {
    const huge = 'x'.repeat(5 * 1024 * 1024)
    const t0 = Date.now()
    expect([up('wine', W, 20, { description: huge })], '0:field_invalid(description)', 'a 5 MiB description → field_invalid, without a fold')
    expect([up('producer', X1, null, { name: huge })], '0:field_invalid(name)', 'a 5 MiB name → field_invalid')
    expect([up('wine', W, 20, { grapes: [huge] })], '0:field_invalid(grapes)', 'a 5 MiB grape → field_invalid')
    ok(!foldCandidates([up('wine', W, 20, { description: huge, name: 'ok' })]).includes(huge), '… and it is not among the strings to fold')
    ok(Date.now() - t0 < 2000, `… in ${Date.now() - t0} ms`)
  }
  // An oversized replacement set is refused, but it WOULD have released the wine's codes: a
  // claim of one of them depends on it, in either delivery order (contract § 4.3).
  {
    const big = Array.from({ length: 51 }, (_, i) => ean(`44000000${String(i).padStart(4, '0')}`))
    expect([up('wine', W, 20, { eans: big }), up('wine', W2, 0, { eans: [E2, E1] })], '0:field_invalid(eans) 1:blocked', 'an oversized set on the owner, then a claim of its code → blocked')
    expect([up('wine', W2, 0, { eans: [E2, E1] }), up('wine', W, 20, { eans: big })], '0:blocked(eans) 1:field_invalid(eans)', '… the claim first → blocked by the oversized row')
  }
  // A reverse-order chain of EAN transfers exposes one refusal per round: every round runs
  // (contract § 4.3, every error found), each refused row listed, nothing marked truncated.
  {
    const n = 40
    const C = Array.from({ length: n + 1 }, (_, i) => ean(`43000000${String(i).padStart(4, '0')}`))
    const A = Array.from({ length: n + 1 }, (_, i) => I(`A${i}`))
    const st = state([])
    for (let i = 0; i <= n; i++) { st.wines.set(A[i], wine(A[i], { eans: [C[i]] })[1]); st.eanOwner.set(C[i], A[i]) }
    const rows = Array.from({ length: n }, (_, k) => up('wine', A[n - k], 0, { eans: [C[n - k - 1]] })).map(J)
    const t0 = Date.now()
    const r = plan(rows, st)
    const ms = Date.now() - t0
    ok(!r.ok && !r.truncated && r.errors.length === n && r.errors.every((e, i) => e.pos === i) && r.errors[n - 1].code === 'ean_conflict' && r.errors.slice(0, -1).every(e => e.code === 'blocked'),
      `a reverse-order chain of 40 EAN transfers: all 40 rows listed, the last its own conflict, the rest blocked (${ms} ms)`, codes(r))
    // The import's form: the first round alone under the gate, the rest after it; the same answer.
    const f = planFirst(rows, st)
    ok('rest' in f && JSON.stringify(await f.rest()) === JSON.stringify(r), '… planFirst: a refusal found at batch end → the rest of the rounds, the same answer')
    // The budget (interpretation 37): past it the refusal is sealed as the last round left it,
    // marked truncated (a chain over a large closure could outlast the batch's transaction).
    const f0 = planFirst(rows, st)
    const cut = 'rest' in f0 ? await f0.rest(0) : null
    ok(cut !== null && !cut.ok && cut.truncated && cut.errors.length < n && cut.errors.length >= 1, `… with no time left: the refusal as it stands, truncated (${cut && !cut.ok ? cut.errors.length : '-'} errors)`)
    const one = [up('wine', W, 20, { name: 'n2' })].map(J)
    const single = planFirst(one, state(one))
    ok('result' in single && single.result.ok, '… an accepted batch is decided in its first round')
  }
  // Every late error of one row is listed (no per-row cut): a wine claiming six codes held by six
  // new wines of the same batch.
  {
    const six = Array.from({ length: 6 }, (_, i) => ean(`45000000${String(i).padStart(4, '0')}`))
    const rows = [...six.map((c, i) => up('wine', I(`S${i}`), null, { name: 'n', producers: lead(P), eans: [c] })), up('wine', W2, 0, { eans: [E2, ...six] })]
    const r = run(rows)
    ok(!r.ok && r.errors.filter(e => e.pos === 6 && e.code === 'ean_conflict').length === 6 && !r.truncated, 'six EAN conflicts on one row: all six listed', codes(r))
  }
  // An incumbent edited elsewhere in the batch keeps its code by omission: its row is named.
  {
    const r = run([up('wine', W, 20, { name: 'renamed' }), up('wine', W2, 0, { eans: [E2, E1] })])
    const c = r.ok ? null : r.errors.find(x => x.code === 'ean_conflict')
    ok(!r.ok && r.errors.length === 1 && JSON.stringify(c?.detail) === JSON.stringify({ ean: E1, wines: [W2, W], positions: [0, 1] }),
      'an EAN held by a wine edited (not its set) earlier in the batch: both rows named', c?.detail)
  }
  // The journal's positions for an EAN statement are the rows that sent the set, not every row
  // naming the wine.
  {
    const r = run([up('wine', W2, 0, { name: 'renamed' }), up('wine', W2, 0, { eans: [E3] }), up('wine', W2, 0, { name: 'again' })])
    ok(r.ok && JSON.stringify(r.eanPositions.get(W2)) === '[1]', 'the EAN positions: only the row that sent the set', r.ok ? [...r.eanPositions] : codes(r))
  }
  // Diagnostics are bounded while collected: a row of 5,000 unknown fields is a sealed refusal
  // cut at 1,000, not 5,000 errors (nor a spread push past the engine's argument limit).
  {
    const wide = { ...up('producer', X1, null, { name: 'n' }), ...Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`u${i}`, 1])) }
    const r = run([wide])
    ok(!r.ok && r.truncated && r.errors.length === 1000 && r.errors.every(e => e.code === 'field_unknown'), 'a row of 5,000 unknown fields → 1,000 errors, truncated')
  }
  // blocked
  {
    const r = run([up('producer', X2, null, { name: ' ' }), up('wine', X1, null, { name: 'n', producers: lead(X2) }), up('producer', P, 10, { name: 'fine' })])
    ok(codes(r) === '0:field_invalid(name) 1:blocked' && !r.ok && r.errors[1].blockedBy === 0 && r.errors[1].class === null, 'a link to a producer a refused row would have created → blocked by that row')
  }
  expect([up('wine', W, 20, { name: '' }), up('wine', W, 20, { region: 'R' })], '0:field_invalid(name) 1:blocked', 'a later row of an entity a refused row touched → blocked')
  expect([up('wine', W, 20, { name: '' }), up('wine', W, 20, { region: '' })], '0:field_invalid(name) 1:field_invalid(region) 1:blocked', 'a blocked row still lists its own field errors')
  expect([up('year', Y1, 30, { year: 2018, abv: 99 }), up('year', X1, null, { wine: W, year: 2019 })], '0:field_invalid(abv) 1:blocked', 'a slot a refused row would have freed → blocked, not duplicate_year')
  expect([up('year', Y1, 30, { abv: 99 }), up('year', X1, null, { wine: W, year: 2019 })], '0:field_invalid(abv) 1:duplicate_year(year)', 'a refused row that keeps its slot blocks nothing there')
  expect([up('wine', W, 20, { eans: [], name: '' }), up('wine', W2, 0, { eans: [E1, E2] })], '0:field_invalid(name) 1:blocked', 'an EAN a refused row would have released → blocked')
  // transitions
  {
    const r = run([
      up('producer', PV, 5, { name: 'PV renamed' }), up('wine', W, 20, { producers: [{ id: P, role: 'collaborator' }, { id: PV, role: 'lead' }] }),
      up('year', Y1, 30, { wine: W2, year: 2018 }), up('wine', W2, 0, { name: W2 }), up('wine', X3, null, { name: 'new', producers: lead(P) }),
    ])
    ok(r.ok, 'a mixed batch is accepted')
    if (r.ok) {
      const [p, w, y, w2, x] = r.transitions
      ok(p.kind === 'producer' && p.confirm && p.renamed && !p.create, 'a provisional producer\'s update: confirm, renamed')
      ok(w.kind === 'wine' && w.producers !== null && JSON.stringify(w.producers.before) === JSON.stringify([{ id: P, role: 'lead' }]) && w.reindex && !w.confirm, 'a lead swap: both sets handed over, re-indexed')
      ok(y.kind === 'year' && y.moveFrom === W && y.fields.wine === W2, 'a move names where it came from')
      ok(w2.kind === 'wine' && !w2.reindex && w2.producers === null, 'a rename to the same name: no re-index')
      ok(x.kind === 'wine' && x.create && x.reindex && x.producers?.after.length === 1, 'a create is re-indexed with its set')
    }
  }
  // truncated
  {
    const rows = Array.from({ length: 1000 }, (_, i) => up('producer', I(`T${i}`), null, { name: '', country: 'XX' }))
    const r = run(rows)
    ok(!r.ok && r.errors.length === MAX_ERRORS && r.truncated && r.errors.every((e, i, a) => i === 0 || a[i - 1].pos <= e.pos), `2,000 errors → the first ${MAX_ERRORS}, sorted, truncated`)
  }
}

// ── § 11 ─────────────────────────────────────────────────────────────────────────────
console.log('§ 11 the planner: merge, unmerge, retire, unretire, close, late checks')
{
  const I = (s: string) => s.padEnd(21, '_')
  const ids = ['P', 'P2', 'P3', 'P4', 'PL', 'PA', 'PRJ', 'B', 'W', 'W2', 'W3', 'WL', 'WL2', 'WO', 'WR', 'Y1', 'Y2', 'Y3', 'YW', 'YW0', 'X1', 'X2']
  const N = Object.fromEntries(ids.map(x => [x, I(x)])) as Record<string, string>
  const chainB = Array.from({ length: 10 }, (_, i) => I(`B${i + 1}`))
  const ean = (body: string) => { let t = 0, w = 3; for (let i = body.length - 1; i >= 0; i--) { t += Number(body[i]) * w; w = 4 - w } return `${body}${(10 - (t % 10)) % 10}` }
  const E1 = ean('400000000011')
  type P = State['producers'] extends Map<string, infer V> ? V : never
  type Wn = State['wines'] extends Map<string, infer V> ? V : never
  type Y = State['years'] extends Map<string, infer V> ? V : never
  const producer = (id: string, status = 'confirmed', linksTo: string | null = null): [string, P] => [id, { id, name: id, country: null, region: null, website: null, status, linksTo }]
  const wine = (id: string, o: Partial<Wn> = {}): [string, Wn] => [id, {
    id, scope: 'shared', name: id, category: 'wine', style: null, colour: null, sparkling: false, abv: null, grapes: [], region: null,
    country: null, description: null, vinification: null, status: 'confirmed', linksTo: null, producers: [{ id: N.P, role: 'lead' }], eans: [], ...o,
  }]
  const year = (id: string, w: string, y: number | null, status = 'confirmed', linksTo: string | null = null): [string, Y] => [id, { id, wine: w, year: y, abv: null, grapes: [], grapesOverride: false, status, linksTo }]
  const state = (rows: Record<string, unknown>[] = []): State => ({
    producers: new Map([
      producer(N.P), producer(N.P2), producer(N.P3), producer(N.P4), producer(N.PL, 'linked', N.P), producer(N.PA, 'archived'), producer(N.PRJ, 'rejected'),
      producer(N.B), ...chainB.map((id, i) => producer(id, 'linked', i === 9 ? N.B : chainB[i + 1])),
    ]),
    wines: new Map([
      wine(N.W, { eans: [E1] }), wine(N.W2, { producers: [{ id: N.P2, role: 'lead' }] }),
      wine(N.W3, { producers: [{ id: N.P2, role: 'lead' }, { id: N.PA, role: 'collaborator' }] }),
      wine(N.WL, { status: 'linked', linksTo: N.W, producers: [{ id: N.P4, role: 'lead' }] }), wine(N.WL2, { status: 'linked', linksTo: N.W }),
      wine(N.WO, { scope: 'owned' }), wine(N.WR, { status: 'rejected' }),
    ]),
    years: new Map([
      year(N.Y1, N.W, 2019), year(N.Y2, N.W2, 2019), year(N.Y3, N.W2, 2020),
      year(N.YW0, N.W, 2015), year(N.YW, N.WL2, 2015, 'linked', N.YW0),
    ]),
    eanOwner: new Map([[E1, N.W]]),
    lastChange: new Map([[`producer:${N.P}`, 7n], [`wine:${N.W}`, 9n]]),
    purged: new Set(),
    folds: new Map(foldCandidates(rows).map(x => [x, x.trim().toLowerCase()])),
    reports: new Map([[11, { id: 11, vintage: N.Y1, userAbv: true, open: true }], [12, { id: 12, vintage: N.Y2, userAbv: true, open: false }],
      [13, { id: 13, vintage: N.W, userAbv: false, open: true }]]),
    priors: new Map([[`wine:${N.WL}`, { merge: 'provisional' }], [`producer:${N.PRJ}`, { retire: 'archived' }]]),
  })
  const num = (v: string | number) => new JsonNumber(String(v))
  const J = (r: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === 'number' ? num(v) : v]))
  const run = (rows: Record<string, unknown>[]): PlanResult => { const rs = rows.map(J); return plan(rs, state(rs)) }
  const codes = (r: PlanResult) => (r.ok ? 'ok' : r.errors.map(e => `${e.pos}:${e.code}${e.field ? `(${e.field})` : ''}`).join(' '))
  const expect = (rows: Record<string, unknown>[], want: string, label: string) => {
    const got = codes(run(rows))
    ok(got === want, `${label} → ${want}${got === want ? '' : ` (got ${got})`}`)
  }
  const seenOf = (t: string, id: string) => Number(state().lastChange.get(`${t}:${id}`) ?? 0n)
  const merge = (t: string, id: string, into: string, seen: number | null = seenOf(t, id)) => ({ op: 'merge', type: t, id, into, seen })
  const lc = (op: string, t: string, id: string, seen: number | null = seenOf(t, id)) => ({ op, type: t, id, seen })
  const close = (id: unknown, reason: unknown = 'not ours') => ({ op: 'close', type: 'report', id, reason })
  const up = (type: string, id: string, seen: number | null, f: Record<string, unknown> = {}) => ({ op: 'upsert', type, id, seen, ...f })
  const lifecycleOf = (r: PlanResult) => (r.ok ? r.transitions.filter(t => t.kind === 'lifecycle') : [])

  // A merge into the survivor the loser already points at: no write, no audit, but its
  // end-of-batch loser checks still run (contract § 5.2).
  {
    const r = run([merge('wine', N.WL2, N.W, 0)])
    ok(r.ok && lifecycleOf(r).length === 0, 'a repeated merge into the same survivor: accepted, no transition')
    expect([up('wine', N.WL2, 0, { eans: [ean('400000000012')] }), merge('wine', N.WL2, N.W, 0)], '0:loser_has_eans 1:loser_has_eans',
      'an EAN given to a merged-away wine, then the same merge repeated: both refused (EANs on a wine merged away; the repeat is still checked)')
  }

  // shape and existence
  expect([{ op: 'merge', type: 'producer', id: N.P3, seen: 0 }], '0:field_missing(into)', 'a merge without into')
  expect([merge('producer', N.P3, 'nope')], '0:field_invalid(into)', 'a malformed into')
  expect([{ ...merge('producer', N.P3, N.P), name: 'x' }], '0:field_unknown(name)', 'a merge with a field')
  expect([{ ...lc('retire', 'producer', N.P3), into: N.P }], '0:field_unknown(into)', 'into on a retire')
  expect([{ op: 'merge', type: 'report', id: N.P3, into: N.P, seen: 0 }], '0:type_op(type)', 'a merge of a report')
  expect([merge('producer', N.P3, N.P, null)], '0:stale(seen)', 'a lifecycle row with seen null on an existing entry')
  expect([merge('producer', N.P, N.P2, 6)], '0:stale(seen)', 'a lifecycle row with an old seen')
  expect([merge('producer', N.X1, N.P, 0)], '0:gone', 'a merge of an unknown id')
  expect([lc('retire', 'wine', N.WO, 0)], '0:gone', 'a retire of an owned wine')
  // An owned entry answers exactly what an unknown id answers, whatever its state (contract § 7.3).
  for (const [row, label] of [
    [(x: string) => lc('unmerge', 'wine', x, 5), 'unmerge'], [(x: string) => lc('unretire', 'wine', x, 5), 'unretire'],
    [(x: string) => merge('wine', x, N.W, 5), 'merge'], [(x: string) => up('wine', x, 5, { name: 'n', producers: [{ id: N.P, role: 'lead' }] }), 'update'],
  ] as const) {
    const owned = codes(run([row(N.WO)])), absent = codes(run([row(N.X1)]))
    ok(owned === absent, `${label} of an owned wine answers like an unknown id (${owned} / ${absent})`)
  }
  // merge
  expect([merge('producer', N.P3, N.P3)], '0:merge_self(into)', 'into itself')
  expect([merge('producer', N.P3, N.X1)], '0:unknown_ref(into)', 'into an unknown producer')
  expect([merge('wine', N.W2, N.WO)], '0:unknown_ref(into)', 'into an owned wine')
  expect([merge('producer', N.P3, N.PL)], '0:ref_merged(into)', 'into a merged-away producer')
  expect([merge('producer', N.P3, N.PRJ)], '0:ref_retired(into)', 'into a retired producer')
  expect([merge('producer', N.P, N.PL)], '0:ref_merged(into) 0:merge_cycle(into)', 'into an alias of itself: merged away and a cycle')
  expect([merge('producer', N.B, N.P)], '0:merge_chain(into)', 'a loser with ten aliases behind it (11 steps)')
  expect([merge('producer', chainB[0], N.B, 0)], 'ok', 're-pointing the chain\'s first alias keeps 10 steps or fewer')
  {
    const r = run([merge('producer', N.P3, N.P)])
    const t = lifecycleOf(r)[0]
    ok(r.ok && t?.op === 'merge' && t.status === 'linked' && t.linksTo === N.P && t.target === N.P && t.auditPrior === 'confirmed', 'a merge: linked, the target, the prior status recorded')
    ok(r.ok && r.touched.producers.includes(N.P3), '… and the loser is touched (its bottles follow)')
  }
  expect([merge('producer', N.P2, N.P)], '0:loser_has_wines', 'a producer merge whose loser still leads wines (batch end)')
  expect([merge('producer', N.P2, N.P), up('wine', N.W2, 0, { producers: [{ id: N.P, role: 'lead' }] }),
    up('wine', N.W3, 0, { producers: [{ id: N.P, role: 'lead' }, { id: N.PA, role: 'collaborator' }] })], 'ok', '… whose wines move in the same batch, after the merge')
  expect([merge('producer', N.P4, N.P)], '0:loser_has_wines', 'a link of a merged-away wine counts')
  expect([merge('wine', N.W, N.W2, 9)], '0:loser_has_years 0:loser_has_eans', 'a wine merge whose loser keeps live years and EANs')
  expect([merge('wine', N.W, N.W2, 9), merge('year', N.Y1, N.Y2, 0), merge('year', N.YW0, N.Y3, 0), up('wine', N.W, 9, { eans: [] })], 'ok',
    'the wine merge, then its years merged into the survivor\'s, then its EANs cleared')
  expect([merge('year', N.Y1, N.Y2, 0)], '0:merge_cross_wine(into)', 'a year merge across two wines (at the row)')
  // A wine merged away BEFORE the batch gets no live year and no EANs either (the data side's
  // review 2026-12-02), judged at batch end.
  {
    const E9 = ean('400000000035')
    expect([lc('unmerge', 'year', N.YW)], '0:loser_has_years', 'a year unmerged under a wine still merged away')
    expect([lc('unmerge', 'year', N.YW), lc('unmerge', 'wine', N.WL2)], 'ok', '… and its wine unmerged later in the batch: fine at batch end')
    expect([lc('unmerge', 'wine', N.WL2), lc('unmerge', 'year', N.YW)], 'ok', '… or earlier')
    expect([lc('unmerge', 'year', N.YW), lc('unmerge', 'wine', N.WL2, 5)], '0:blocked 1:stale(seen)', '… a refused unmerge of the wine after it: blocked by it')
    expect([lc('unmerge', 'year', N.YW), merge('year', N.YW, N.YW0, 0)], 'ok', '… merged again later in the batch: not live at the end')
    expect([up('wine', N.WL, 0, { eans: [E9] })], '0:loser_has_eans', 'EANs given to a wine merged away before the batch')
    expect([up('wine', N.WL, 0, { eans: [] }), up('wine', N.WL, 0, { name: 'renamed' })], 'ok', '… an empty set, or a field update of it: fine (contract § 5.1)')
    expect([up('wine', N.WL, 0, { eans: [E9] }), lc('unmerge', 'wine', N.WL)], 'ok', '… unmerged later in the batch: fine at batch end')
    expect([up('wine', N.WL, 0, { eans: [E9] }), lc('unmerge', 'wine', N.WL, 5)], '0:blocked 1:stale(seen)', '… a refused unmerge after it: blocked by it')
  }
  // Never `blocked` both ways: a row a batch-end check found blocked by a later row does not
  // block that later row in turn (before: 0:blocked 1:stale(seen) 1:blocked, each naming the other).
  expect([merge('wine', N.W, N.W2, 9), up('wine', N.W, 5, { eans: [] })], '0:loser_has_years 0:blocked 1:stale(seen)',
    'a merge whose EAN check waited on a later refused row clearing the set: blocked by it, and that row not blocked back')
  // … and that later row keeps its own error even when it is a lifecycle row on the same entity
  // (whose checks are skipped once its entity is tainted): it is frozen with its errors.
  expect([lc('unmerge', 'year', N.YW), merge('year', N.YW, N.X1)], '0:blocked 1:unknown_ref(into)',
    'a year unmerge waiting on a later refused merge of the same year: blocked by it, the merge keeps its own error')
  expect([lc('unmerge', 'year', N.YW), merge('year', N.YW, N.X1), up('year', N.YW, 0, { abv: 12 })], '0:blocked 1:unknown_ref(into) 2:blocked',
    '… a later row on that year: blocked (by the first refused row naming it)')
  // No `blocked` cycle across rounds (Codex delta r1 #5): unmerge Y, a bad edit of Y, merge Y back.
  // Before: 0 → 2 → 1 → 0. Now the cycle is cut at the row with its own reason: 0 → 2 → 1.
  {
    const r = run([lc('unmerge', 'year', N.YW), up('year', N.YW, 0, { abv: 99 }), merge('year', N.YW, N.YW0, 0)])
    const edges = r.ok ? '' : r.errors.filter(e => e.code === 'blocked').map(e => `${e.pos}→${e.blockedBy}`).join(' ')
    ok(codes(r) === '0:blocked 1:field_invalid(abv) 2:blocked' && edges === '0→2 2→1', `a three-row dependency is listed without a cycle (${codes(r)}; ${edges})`)
  }
  // … and a reason that depended on the waiting row survives (Codex delta r2 #3): the second
  // unmerge is wrong only while the first applies; the chain is frozen with it.
  {
    const r = run([lc('unmerge', 'year', N.YW), lc('unmerge', 'year', N.YW), merge('year', N.YW, N.YW0, 0)])
    const edges = r.ok ? '' : r.errors.filter(e => e.code === 'blocked').map(e => `${e.pos}→${e.blockedBy}`).join(' ')
    ok(codes(r) === '0:blocked 1:unmerge_not_merged 2:blocked' && edges === '0→2 2→1', `unmerge, unmerge again, merge back: the chain ends at the second unmerge's own error (${codes(r)}; ${edges})`)
  }
  // … also when the chain runs backward first and through a row already forced (Codex delta r3 #1):
  // A merged into B; give A an EAN, merge B into A (wrong), unmerge A (its year still points at B's).
  {
    const r = run([up('wine', N.WL2, 0, { eans: [ean('400000000035')] }), merge('wine', N.W, N.WL2, 9), lc('unmerge', 'wine', N.WL2)])
    const edges = r.ok ? '' : r.errors.filter(e => e.code === 'blocked').map(e => `${e.pos}→${e.blockedBy}`).join(' ')
    ok(!r.ok && edges === '0→2 2→1' && r.errors.some(e => e.pos === 1 && e.code === 'ref_merged') && r.errors.some(e => e.pos === 1 && e.code === 'merge_cycle'),
      `a chain through a backward dependency keeps its root's errors (${codes(r)}; ${edges})`)
  }
  // A move that can't take the year out from under a merged wine is no remedy either (Codex delta r4
  // #1): to another merged-away wine, or to a malformed id; a refused move to a live wine is one.
  expect([lc('unmerge', 'year', N.YW), up('year', N.YW, 0, { wine: N.WL })], '0:loser_has_years 1:ref_merged(wine) 1:blocked',
    'a year unmerged, then moved to another merged-away wine: its own error')
  expect([lc('unmerge', 'year', N.YW), up('year', N.YW, 0, { wine: 'short' })], '0:loser_has_years 1:field_invalid(wine) 1:blocked',
    '… or to a malformed id: its own error')
  expect([lc('unmerge', 'year', N.YW), up('year', N.YW, 0, { wine: N.W3, abv: 'x' })], '0:blocked 1:field_invalid(abv)',
    '… a refused move to a live wine (its abv bad): blocked by it')
  // A self-merge can't put a year back under a merge, and its error stays listed (Codex delta r3 #2).
  expect([lc('unmerge', 'year', N.YW), merge('year', N.YW, N.YW)], '0:loser_has_years 1:merge_self(into) 1:blocked',
    'a year unmerged under a merged wine, then merged into itself: its own error, and merge_self kept')
  // untangle goes on past a cycle it can't cut (rows refused only by each other, none known).
  {
    const b = (pos: number, by: number): RowError => ({ pos, op: 'merge', type: 'year', id: 'x', class: null, code: 'blocked', field: null, message: 'm', blockedBy: by })
    const own: RowError = { pos: 1, op: 'upsert', type: 'year', id: 'x', class: 'invalid', code: 'field_invalid', field: 'abv', message: 'm' }
    const out = untangle([b(10, 11), b(11, 10), b(0, 2), b(2, 1), b(1, 0), own])
    const edges = out.filter(e => e.code === 'blocked').map(e => `${e.pos}→${e.blockedBy}`).join(' ')
    ok(edges === '10→11 11→10 0→2 2→1', `an uncuttable cycle first, a cuttable one after: the second is still cut (${edges})`)
  }
  // A batch-end check is blocked only by a row that could have made it pass (Codex delta r1 #6).
  expect([up('wine', N.WL, 0, { eans: [ean('400000000035')] }), up('wine', N.W2, 5, { eans: [ean('400000000035')] })], '0:loser_has_eans 1:stale(seen) 1:blocked',
    'EANs given to a merged-away wine: its own error, never blocked by another wine\'s refused row naming the code')
  expect([up('wine', N.WL, 0, { eans: [ean('400000000035')] }), up('wine', N.WL, 5, { eans: [ean('400000000035')] })], '0:loser_has_eans 1:stale(seen) 1:blocked',
    '… nor by a refused row re-sending the same non-empty set (only an empty set could clear it)')
  expect([lc('unmerge', 'year', N.YW), lc('retire', 'year', N.YW, 5)], '0:loser_has_years 1:stale(seen) 1:blocked',
    'a year unmerged under a merged wine: its own error, never blocked by a refused RETIRE of it (a retired year is still not merged)')
  // A wide merge family (120,000 aliases of one wine): the redirect check's walk appends in place,
  // no copying per alias, no spread into a call (Codex delta r1 #8: two lists of 70,000 threw).
  {
    const st = state([])
    for (let i = 0; i < 120_000; i++) { const x = I(`F${i}`); st.wines.set(x, wine(x, { status: 'linked', linksTo: N.W })[1]) }
    const rows = [merge('wine', N.W, N.W2, 9)].map(J)
    const t0 = Date.now()
    let r: PlanResult | null = null, threw = ''
    try { r = plan(rows, st) } catch (e) { threw = String(e) }
    const ms = Date.now() - t0
    ok(!threw && r !== null && codes(r).includes('loser_has_years') && ms < 10_000, `a merge into a family of 120,000 aliases plans without throwing (${ms} ms${threw ? `, ${threw.slice(0, 60)}` : ''})`)
  }
  expect([merge('year', N.Y1, N.Y2, 0), merge('wine', N.W, N.W2, 9)], '0:merge_cross_wine(into) 1:blocked 1:loser_has_eans', '… the wine merge after it: its live years blocked by that row, its EAN a violation of its own')
  // Only a row that would move, merge or retire can block those checks: a refused fact edit
  // can't empty a loser or a retiring producer (contract § 4.3, `blocked` = depends on it).
  expect([up('year', N.Y1, 0, { abv: 'x' }), merge('wine', N.W, N.W2, 9)], '0:field_invalid(abv) 1:loser_has_years 1:loser_has_eans', 'a refused fact edit of the loser\'s year: the loser checks stand')
  expect([up('year', N.Y1, 0, { wine: N.W2, year: 2018, abv: 'x' }), merge('wine', N.W, N.W2, 9)], '0:field_invalid(abv) 1:blocked 1:loser_has_eans', 'a refused MOVE of the loser\'s year: its years blocked by it')
  expect([up('wine', N.W2, 0, { name: ' ' }), lc('retire', 'producer', N.P2, 0)], '0:field_invalid(name) 1:retire_has_wines', 'a refused fact edit of a linked wine: retire_has_wines stands')
  expect([lc('retire', 'wine', N.W2, 3), lc('retire', 'producer', N.P2, 0)], '0:stale(seen) 1:blocked', 'a refused RETIRE of a linked wine: the producer retire blocked by it')
  {
    const r = run([merge('wine', N.WL, N.W2, 0)])
    const t = lifecycleOf(r)[0]
    ok(r.ok && t?.auditPrior === 'provisional' && t.linksTo === N.W2, 're-point: the prior status of the CURRENT merge is carried forward')
  }
  expect([merge('wine', N.WL, N.W, 0)], 'ok', 'a merge into the survivor it already points at')
  ok(lifecycleOf(run([merge('wine', N.WL, N.W, 0)])).length === 0, '… is a no-op (no transition, no audit row)')
  expect([up('producer', N.X1, null, { name: 'New' }), merge('producer', N.P3, N.X1)], 'ok', 'a merge into a producer created earlier in the batch')
  expect([up('producer', N.X1, null, { name: 'New' }), merge('producer', N.X1, N.P, null)], 'ok', 'a merge of a producer created earlier in the batch (seen null)')
  expect([up('producer', N.X1, null, { name: ' ' }), merge('producer', N.P3, N.X1)], '0:field_invalid(name) 1:blocked', 'into a create a refused row would have made → blocked')
  // unmerge
  {
    const r = run([lc('unmerge', 'wine', N.WL, 0)])
    const t = lifecycleOf(r)[0]
    ok(r.ok && t?.status === 'provisional' && t.linksTo === null && t.target === N.W && t.auditPrior === 'linked', 'unmerge: the recorded prior status back, the survivor it left named')
  }
  expect([lc('unmerge', 'wine', N.W, 9)], '0:unmerge_not_merged', 'unmerge of an entry that is not merged')
  ok(lifecycleOf(run([lc('unmerge', 'producer', N.PL, 0)]))[0]?.status === 'confirmed', 'unmerge with no recorded prior → confirmed')
  ok(lifecycleOf(run([merge('wine', N.WL, N.W2, 0), lc('unmerge', 'wine', N.WL, 0)]))[1]?.status === 'provisional', 're-point then unmerge → the status of when the CURRENT merge began')
  expect([lc('unmerge', 'wine', N.WL2, 0)], '0:merge_cross_wine', 'unmerging a wine whose year is merged into the survivor\'s year (batch end)')
  expect([lc('unmerge', 'wine', N.WL2, 0), lc('unmerge', 'year', N.YW, 0)], 'ok', '… with that year unmerged too')
  expect([lc('unmerge', 'wine', N.WL2, 0), up('year', N.YW0, 0, { wine: N.WL2, year: 2014 })], 'ok', '… or with the target year moved under the unmerged wine too')
  expect([lc('unmerge', 'wine', N.WL2, 0), up('year', N.YW0, 0, { wine: N.W2, year: 2014 })], '0:merge_cross_wine 1:merge_cross_wine', '… a move of the target elsewhere does not fix it, every cause is named')
  // blocked through a late refusal
  expect([merge('producer', N.P2, N.P), up('wine', N.X2, null, { name: 'n', producers: [{ id: N.P2, role: 'lead' }] })], '0:loser_has_wines 1:blocked',
    'a row that relied on a merge refused at the end → blocked by it, not ref_merged')
  // retire, unretire
  expect([lc('retire', 'producer', N.PL, 0)], '0:retire_not_live', 'retire of a merged-away entry')
  expect([lc('retire', 'producer', N.PRJ, 0)], '0:retire_not_live', 'retire of a retired entry')
  expect([lc('retire', 'producer', N.P2, 0)], '0:retire_has_wines', 'retire of a producer that leads live wines')
  expect([lc('retire', 'producer', N.PA, 0)], '0:retire_has_wines', '… or is a collaborator on one')
  expect([lc('retire', 'producer', N.P4, 0)], 'ok', 'a producer linked only by a merged-away wine can retire')
  expect([lc('retire', 'wine', N.W2, 0), lc('retire', 'wine', N.W3, 0), lc('retire', 'producer', N.P2, 0)], 'ok', 'its wines retired first, in the same batch')
  expect([lc('retire', 'producer', N.P2, 0), lc('retire', 'wine', N.W2, 0), lc('retire', 'wine', N.W3, 0)], '0:retire_has_wines', '… not after it (checked at the row)')
  {
    const r = run([lc('retire', 'producer', N.P3, 0), lc('unretire', 'producer', N.P3, 0)])
    const [a, b] = lifecycleOf(r)
    ok(r.ok && a.status === 'rejected' && a.auditPrior === 'confirmed' && b.status === 'confirmed' && b.auditPrior === 'rejected', 'retire then unretire: rejected, then the prior status back')
    ok(r.ok && !r.touched.producers.length, 'retire and unretire touch no bottle')
  }
  ok(lifecycleOf(run([lc('unretire', 'producer', N.PRJ, 0)]))[0]?.status === 'archived', 'unretire → the recorded prior status')
  expect([lc('unretire', 'producer', N.P, 7)], '0:unretire_not_retired', 'unretire of a live entry')
  // close
  {
    const r = run([close(11, 'checked: not 14.5')])
    const t = r.ok ? r.transitions[0] : null
    ok(r.ok && t?.kind === 'close' && t.id === 11 && t.reason === 'checked: not 14.5' && r.touched.years.includes(N.Y1), 'close of an open report: its year is touched')
  }
  expect([close(12)], 'ok', 'close of a closed report')
  ok(run([close(12)]).ok && (run([close(12)]) as { transitions: unknown[] }).transitions.length === 0, '… is a no-op')
  expect([close(13)], '0:report_unknown', 'close of a report that is not an alcohol report')
  expect([close(999)], '0:report_unknown', 'close of an unknown report')
  expect([close('11')], '0:field_invalid(id)', 'a report id as a string')
  expect([close(1.5)], '0:field_invalid(id)', 'a fractional report id')
  expect([{ op: 'close', type: 'report', id: 11 }], '0:field_missing(reason)', 'close without a reason')
  expect([close(11, 'x'.repeat(256))], '0:field_invalid(reason)', 'a 256-character reason')
  expect([close(11, '🍷'.repeat(255))], 'ok', '255 code points is fine')
  expect([{ ...close(11), seen: 0 }], '0:field_unknown(seen)', 'a close sends no seen')
  {
    const r = run([up('year', N.Y1, 0, { abv: 13 }), close(11)])
    ok(r.ok && r.transitions.filter(t => t.kind === 'close').length === 0, 'the year\'s alcohol settles the report first: the close after it is a no-op')
    const r2 = run([close(11), up('year', N.Y1, 0, { abv: 13 })])
    ok(r2.ok && r2.transitions.filter(t => t.kind === 'close').length === 1, 'close first: the close applies, the alcohol after it has nothing left to settle')
  }
  expect([up('year', N.Y1, 0, { abv: 13, grapes: ['x'] }), close(11)], '0:field_invalid(grapes) 1:blocked', 'a close after a refused row that would have settled it → blocked')
  // 20261202090000: ANY change of a year's alcohol to a different value settles its open report
  // (state.ts loads abv as `trim_scale`, the form a sent value is normalised to).
  {
    const YV = I('YV'), YV2 = I('YV2')
    const runV = (rows: Record<string, unknown>[]): PlanResult => {
      const rs = rows.map(J), s = state(rs)
      s.years.set(YV, { ...year(YV, N.W3, 2018)[1], abv: '12' })
      s.years.set(YV2, { ...year(YV2, N.W3, 2017)[1], abv: '12.5' })
      s.reports.set(14, { id: 14, vintage: YV, userAbv: true, open: true })
      s.reports.set(15, { id: 15, vintage: YV2, userAbv: true, open: true })
      return plan(rs, s)
    }
    const closes = (r: PlanResult) => (r.ok ? r.transitions.filter(t => t.kind === 'close').length : -1)
    ok(closes(runV([up('year', YV, 0, { abv: 14 }), close(14)])) === 0, 'a value changed to another (12 → 14) settles the report: a close after it in the batch is a no-op')
    ok(closes(runV([up('year', YV, 0, { abv: 12 }), close(14)])) === 1, 'the same value again settles nothing: the close applies (not-taken)')
    ok(closes(runV([up('year', YV2, 0, { abv: num('12.50') }), close(15)])) === 1, '12.50 sent on a stored 12.5 is the same value: the close applies')
    ok(closes(runV([up('year', YV2, 0, { abv: 12.25 }), close(15)])) === 0, '12.25 on 12.5 is a change: settled, the close a no-op')
    ok(closes(runV([up('year', YV, 0, { abv: null }), close(14)])) === 1, 'a clear to null settles nothing: the close applies')
    ok(closes(runV([up('year', YV, 0, { abv: 14 }), up('year', YV, 0, { abv: 12 }), close(14)])) === 0,
      '12 → 14 → 12 in one batch: the first change settles it (the trigger fires per row), the close a no-op')
    const same = runV([up('year', YV2, 0, { abv: num('12.50') })])
    ok(same.ok && same.touched.years.length === 0, 'the same value in another spelling touches no bottle')
    const rv = runV([up('year', YV, 0, { abv: 14, grapes: ['x'] }), close(14)])
    ok(codes(rv) === '0:field_invalid(grapes) 1:blocked', `a close after a refused row that would have changed the value → blocked (${codes(rv)})`)
    const rs = runV([up('year', YV, 0, { abv: 12, grapes: ['x'] }), close(14)])
    ok(codes(rs) === '0:field_invalid(grapes)', `… one that would have written the same value leaves it unblocked (${codes(rs)})`)
  }
  // touched
  {
    const r = run([up('producer', N.P, 7, { name: 'P renamed' }), up('producer', N.P3, 0, { country: 'AT' }), up('wine', N.W2, 0, { name: N.W2 }),
      up('wine', N.W3, 0, { region: 'Wachau' }), up('year', N.Y3, 0, { abv: 12.5 }), merge('wine', N.WL, N.W2, 0)])
    ok(r.ok && r.touched.producers.join() === N.P && r.touched.wines.join() === [N.W3, N.WL].sort().join() && r.touched.years.join() === N.Y3,
      'touched: a rename, a changed wine field, a changed year field, a merge; not a country, not an unchanged name')
  }
}

console.log('§ 12 the executor\'s runs: which rows one statement writes')
{
  const { runsOf } = await import('../../lib/catalogImport/execute')
  type T = Parameters<typeof runsOf>[0][number]
  const pr = (pos: number, id: string, fields: Record<string, unknown> = { name: 'x' }, create = false) => ({ kind: 'producer', pos, id, create, fields, confirm: false, renamed: false }) as T
  const wi = (pos: number, id: string, fields: Record<string, unknown>, create = false, producers: unknown = null) => ({ kind: 'wine', pos, id, create, fields, confirm: false, producers, reindex: false }) as T
  const yr = (pos: number, id: string, fields: Record<string, unknown>, create = false, slots: unknown = null) => ({ kind: 'year', pos, id, create, fields, confirm: false, moveFrom: null, slots }) as T
  const mv = (pos: number, id: string, from: string, to: string) => yr(pos, id, { wine: to.split('|')[0] }, false, { from, to })
  const lc = (pos: number, type: string, id: string, op: string, linksTo: string | null) => ({ kind: 'lifecycle', pos, type, id, op, status: linksTo ? 'linked' : 'rejected', linksTo, auditPrior: 'confirmed', target: linksTo }) as T
  const shape = (ts: T[], group = true) => runsOf(ts, group).map(r => r.map(t => t.pos).join(',')).join(' | ')
  const set = { before: [], after: [{ id: 'p', role: 'lead' }] }
  const cases: [string, T[], string][] = [
    ['three producer renames: one statement', [pr(0, 'a'), pr(1, 'b'), pr(2, 'c')], '0,1,2'],
    ['another field set starts a new run', [pr(0, 'a'), pr(1, 'b'), pr(2, 'c', { region: 'r' })], '0,1 | 2'],
    ['a second row on the same entity starts a new run', [pr(0, 'a'), pr(1, 'b'), pr(2, 'a', { name: 'y' })], '0,1 | 2'],
    ['creates and updates never share a run', [pr(0, 'a', { name: 'x' }, true), pr(1, 'b')], '0 | 1'],
    ['creates share a run whatever fields they sent', [yr(0, 'y1', { wine: 'w', year: 2001, abv: '1.00' }, true), yr(1, 'y2', { wine: 'w', year: 2002 }, true)], '0,1'],
    ['wine creates with their sets: one run', [wi(0, 'w1', { name: 'x' }, true, set), wi(1, 'w2', { name: 'x' }, true, set)], '0,1'],
    ['a wine update that sets producers stands alone', [wi(0, 'w1', { name: 'x' }), wi(1, 'w2', {}, false, { before: [{ id: 'p', role: 'lead' }], after: [{ id: 'q', role: 'lead' }] }), wi(2, 'w3', { name: 'x' })], '0 | 1 | 2'],
    ['year alcohol updates: one run', [yr(0, 'y1', { abv: '12.50' }), yr(1, 'y2', { abv: '13.00' })], '0,1'],
    ['a year that sends its wine or year unchanged stands alone', [yr(0, 'y1', { abv: '12.50' }), yr(1, 'y2', { wine: 'w9' }), yr(2, 'y3', { year: 2001 }), yr(3, 'y4', { abv: '1.00' })], '0 | 1 | 2 | 3'],
    ['moves to free slots: one run', [mv(0, 'y1', 'a|2001', 'b|2001'), mv(1, 'y2', 'b|2002', 'c|2002'), mv(2, 'y3', 'c|2003', 'd|2003')], '0,1,2'],
    ['a move into a slot the run frees splits', [mv(0, 'y1', 'a|2001', 'b|2001'), mv(1, 'y2', 'c|2002', 'a|2001')], '0 | 1'],
    ['a move out of a slot the run takes splits', [mv(0, 'y1', 'a|2001', 'b|2001'), mv(1, 'y2', 'b|2001', 'c|2001')], '0 | 1'],
    ['two moves into one slot never share a run', [mv(0, 'y1', 'a|2001', 'b|2001'), mv(1, 'y2', 'c|2001', 'b|2001')], '0 | 1'],
    ['merges into one survivor: one run', [lc(0, 'year', 'y1', 'merge', 's'), lc(1, 'year', 'y2', 'merge', 's')], '0,1'],
    ['a row on a survivor of the run, or into a loser of the run, splits', [lc(0, 'producer', 'a', 'merge', 'b'), lc(1, 'producer', 'b', 'merge', 'c'), lc(2, 'producer', 'd', 'merge', 'b')], '0 | 1 | 2'],
    ['lifecycle rows of two tables never share a run', [lc(0, 'wine', 'w', 'retire', null), lc(1, 'producer', 'p', 'retire', null)], '0 | 1'],
    ['a close stands alone', [{ kind: 'close', pos: 0, id: 7, reason: 'r' } as T, { kind: 'close', pos: 1, id: 8, reason: 'r' } as T], '0 | 1'],
  ]
  for (const [label, ts, want] of cases) { const got = shape(ts); ok(got === want, `${label} (${got})`) }
  ok(shape([pr(0, 'a'), pr(1, 'b')], false) === '0 | 1', 'grouping off (the differential test\'s switch): every row alone')
}

console.log(`\n${pass} passed, ${failures.length} failed`)
if (failures.length) { for (const f of failures) console.log(`  - ${f}`); process.exit(1) }
process.exit(0) // the pull module's imports open a Redis client
