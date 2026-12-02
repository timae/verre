import type { NextResponse } from 'next/server'
import { apiError } from '@/lib/catalogApi/errors'
import { canonicalString, digestMatches, hashMatches, macMatches, targetIsVerifiable } from '@/lib/catalogApi/signing'

// The catalogue API's authentication (contract v1 § 2; build plan § 3). Every
// /api/catalog/v1 route calls `authenticate` first; nothing about the request is
// disclosed before it passes.
//
// Order (the body is read only once the request is authentic):
//   1. the raw request line from the preload (absent → auth_invalid; a GET / HEAD framed with
//      a body is hashed by the preload's reader, without it → auth_invalid), the four headers in
//      their formats (auth_invalid), the timestamp within ±300 s (auth_clock; checked
//      BEFORE the key id is looked up, so auth_clock never tells a known id from an
//      unknown one), a known key id (auth_invalid);
//   2. the six-line canonical string, HMAC compared in constant time (auth_invalid);
//   3. Content-Length over the cap → 413 batch_too_large; else the body read through a
//      capped reader (chunked included), hashed, compared (auth_invalid);
//   4. the key's scope (403 key_scope).

export type KeyScope = 'pull' | 'import' | 'import-dry'
export type ApiKey = { id: string; scope: KeyScope; secret: Buffer }

export const KEY_HEADER = 'x-catalog-key-id'
export const TIMESTAMP_HEADER = 'x-catalog-timestamp'
export const CONTENT_HEADER = 'x-catalog-content-sha256'
export const SIGNATURE_HEADER = 'x-catalog-signature'

// "5 MB" (contract § 2, § 4.2) read as 5 MiB: the larger reading, so a body the sender
// sized under either reading is accepted (an interpretation for the data side).
export const BODY_CAP = 5 * 1024 * 1024
export const CLOCK_WINDOW_S = 300

const KEY_ID = /^[A-Za-z0-9._-]{1,64}$/
const SCOPES: readonly KeyScope[] = ['pull', 'import', 'import-dry']
const LOWER_HEX64 = /^[0-9a-f]{64}$/
const TIMESTAMP = /^[0-9]{1,15}$/

// ── Keys: CATALOG_API_KEYS = JSON array of { id, scope, secret: <64 hex> } ──────────────
// Unset or empty → no keys (every route 401). Invalid → no keys either, and the boot
// check (instrumentation-node.ts) logs why; a bad value never stops the app. 🔒 An error
// names the entry by its INDEX and a fixed reason only: never a value or a field name (a
// secret pasted into the wrong field must not reach the logs).

export type KeyConfig = { keys: Map<string, ApiKey>; error: string | null }

export function parseApiKeys(raw: string | undefined): KeyConfig {
  const none = (error: string | null): KeyConfig => ({ keys: new Map(), error })
  if (raw === undefined || raw.trim() === '') return none(null)
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { return none('CATALOG_API_KEYS is not valid JSON') }
  if (!Array.isArray(parsed)) return none('CATALOG_API_KEYS must be a JSON array')
  const keys = new Map<string, ApiKey>()
  const perScope = new Map<KeyScope, number>()
  // A secret shared by two keys would let its holder sign as either id (scopes collapse).
  const secrets = new Set<string>()
  for (const [i, k] of parsed.entries()) {
    if (!k || typeof k !== 'object' || Array.isArray(k)) return none(`key ${i}: not an object`)
    const { id, scope, secret, ...rest } = k as Record<string, unknown>
    if (Object.keys(rest).length) return none(`key ${i}: an unknown field`)
    if (typeof id !== 'string' || !KEY_ID.test(id)) return none(`key ${i}: id must be 1 to 64 of [A-Za-z0-9._-]`)
    if (typeof scope !== 'string' || !SCOPES.includes(scope as KeyScope)) return none(`key ${i}: scope must be pull, import or import-dry`)
    if (typeof secret !== 'string' || !/^[0-9a-fA-F]{64}$/.test(secret)) return none(`key ${i}: secret must be 64 hex characters`)
    if (keys.has(id)) return none(`key ${i}: duplicate id`)
    if (secrets.has(secret.toLowerCase())) return none(`key ${i}: its secret is another key's (every key needs its own)`)
    secrets.add(secret.toLowerCase())
    const n = (perScope.get(scope as KeyScope) ?? 0) + 1
    if (n > 2) return none(`key ${i}: a third key of one scope (two only during a rotation)`)
    perScope.set(scope as KeyScope, n)
    keys.set(id, { id, scope: scope as KeyScope, secret: Buffer.from(secret.toLowerCase(), 'hex') })
  }
  return { keys, error: null }
}

let cached: { raw: string | undefined; config: KeyConfig } | null = null
export function apiKeys(): KeyConfig {
  const raw = process.env.CATALOG_API_KEYS
  if (!cached || cached.raw !== raw) cached = { raw, config: parseApiKeys(raw) }
  return cached.config
}

// ── The raw request line (lib-node/raw-target.cjs) ─────────────────────────────────────

export type RawTarget = {
  method: string; target: string; host: string | null; bodied: boolean
  // The SHA-256 of the request's raw body, hashed as it streams in through a cap (the
  // preload's; GET / HEAD only, whose body Next never hands a handler and no route reads).
  // 'too-large' past the cap (the connection is then closed).
  readBody?: (cap: number) => Promise<{ sha256: Buffer } | 'too-large'>
}
const RAW_TARGET = Symbol.for('verre.catalogApi.rawTarget')
type Als = { getStore(): RawTarget | undefined }

export function rawTarget(): RawTarget | null {
  const als = (globalThis as unknown as Record<symbol, Als | undefined>)[RAW_TARGET]
  return als?.getStore() ?? null
}

// ── The capped reader ──────────────────────────────────────────────────────────────────

async function readCapped(req: Request, cap: number): Promise<Buffer | 'too-large'> {
  if (!req.body) return Buffer.alloc(0)
  const reader = req.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > cap) {
      await reader.cancel().catch(() => {})
      return 'too-large'
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks, size)
}

// A key id that matches nothing still costs one HMAC, so the answer's timing doesn't
// separate an unknown id from a wrong signature.
const DUMMY_SECRET = Buffer.alloc(32)

export type Authenticated = { key: ApiKey; body: Buffer; target: string }
export type AuthResult = { ok: true; auth: Authenticated } | { ok: false; response: NextResponse }

// `admitBody`, when given, is asked once the signature has verified and before the body is
// read: false → `429 busy` (the import routes bound how many bodies are read and parsed at
// once; only an authentic request can take a slot).
export async function authenticate(
  req: Request, scopes: readonly KeyScope[], nowMs: number = Date.now(), { admitBody }: { admitBody?: () => boolean } = {},
): Promise<AuthResult> {
  const deny = (response: NextResponse): AuthResult => ({ ok: false, response })
  const raw = rawTarget()
  if (!raw || raw.method !== req.method || !targetIsVerifiable(raw.method, raw.host, raw.target)) return deny(apiError('auth_invalid'))
  // Next gives a GET / HEAD handler no body (its adapter passes null), so a framed one is read
  // from the connection itself (contract § 2: we hash the body we received); without that
  // reader it can't be hashed and never verifies.
  const rawBody = (raw.method === 'GET' || raw.method === 'HEAD') && raw.bodied !== false
  if (rawBody && !raw.readBody) return deny(apiError('auth_invalid'))
  const keyId = req.headers.get(KEY_HEADER)
  const timestamp = req.headers.get(TIMESTAMP_HEADER)
  const contentSha256 = req.headers.get(CONTENT_HEADER)
  const signature = req.headers.get(SIGNATURE_HEADER)
  if (keyId === null || !KEY_ID.test(keyId) || timestamp === null || !TIMESTAMP.test(timestamp)
    || contentSha256 === null || !LOWER_HEX64.test(contentSha256) || signature === null || !LOWER_HEX64.test(signature)) {
    return deny(apiError('auth_invalid'))
  }
  if (Math.abs(Math.floor(nowMs / 1000) - Number(timestamp)) > CLOCK_WINDOW_S) return deny(apiError('auth_clock'))
  const key = apiKeys().keys.get(keyId)
  const canonical = canonicalString({ method: raw.method, host: raw.host!, target: raw.target, keyId, timestamp, contentSha256 })
  const macOk = macMatches(key?.secret ?? DUMMY_SECRET, canonical, signature)
  if (!key || !macOk) return deny(apiError('auth_invalid'))
  const length = req.headers.get('content-length')
  if (length !== null && (!/^[0-9]+$/.test(length) || Number(length) > BODY_CAP)) {
    return deny(/^[0-9]+$/.test(length) ? apiError('batch_too_large') : apiError('auth_invalid'))
  }
  if (admitBody && !admitBody()) return deny(apiError('busy', { retryAfter: 2 }))
  let body: Buffer
  try {
    if (rawBody) {
      const r = await raw.readBody!(BODY_CAP)
      if (r === 'too-large') return deny(apiError('batch_too_large'))
      if (!digestMatches(r.sha256, contentSha256)) return deny(apiError('auth_invalid'))
      body = Buffer.alloc(0)
    } else {
      const r = await readCapped(req, BODY_CAP)
      if (r === 'too-large') return deny(apiError('batch_too_large'))
      if (!hashMatches(r, contentSha256)) return deny(apiError('auth_invalid'))
      body = r
    }
  } catch { return deny(apiError('auth_invalid')) }
  if (!scopes.includes(key.scope)) return deny(apiError('key_scope'))
  return { ok: true, auth: { key, body, target: raw.target } }
}
