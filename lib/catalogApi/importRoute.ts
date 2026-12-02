import type { NextRequest, NextResponse } from 'next/server'
import { isSameOrigin } from '@/lib/csrf'
import { authenticate, type Authenticated } from '@/lib/catalogApi/auth'
import { ApiRefusal, apiError, apiJson } from '@/lib/catalogApi/errors'
import { BodyShape } from '@/lib/catalogImport/body'
import { isImportBusy } from '@/lib/catalogImport/session'

// The import routes' wrapper (contract v1 § 4; build plan § 3, § 5): the same-origin guard
// (a request without Origin passes), authentication (an import or import-dry key; the
// session's own scope rule is checked against the session), then the route, whose path
// parameters come from the AUTHENTICATED raw target, never from Next's params. Refusals map
// to their status; a retryable failure is `429 busy` + Retry-After; anything else `500 internal`.

const BASE = '/api/catalog/v1/import/sessions'
const SEG = '([A-Za-z0-9._-]{1,64})'
const BATCH = new RegExp(`^${BASE}/${SEG}/batches/([^/?]+)$`)
const CLOSE = new RegExp(`^${BASE}/${SEG}/(finalize|abandon)$`)

type Targets = {
  open: { kind: 'open' }
  batch: { kind: 'batch'; session: string; n: string }
  finalize: { kind: 'finalize'; session: string }
  abandon: { kind: 'abandon'; session: string }
}
export type ImportTarget = Targets[keyof Targets]

// A bare `?` is no query; any parameter is malformed (the import routes take none).
export function parseImportTarget(target: string): ImportTarget {
  const path = target.endsWith('?') ? target.slice(0, -1) : target
  if (path.includes('?')) throw new BodyShape('the import routes take no query parameters')
  if (path === BASE) return { kind: 'open' }
  const b = BATCH.exec(path)
  if (b) return { kind: 'batch', session: b[1], n: b[2] }
  const c = CLOSE.exec(path)
  if (c) return c[2] === 'finalize' ? { kind: 'finalize', session: c[1] } : { kind: 'abandon', session: c[1] }
  throw new BodyShape('unexpected path')
}

// At most IMPORT_BODIES authentic import requests read, parse and run at once per process
// (admission applies one batch at a time anyway): a key can't stack 5 MiB bodies in memory.
const IMPORT_BODIES = 2
const BODIES_KEY = Symbol.for('verre.catalogApi.importBodies')
const bodies = ((globalThis as unknown as Record<symbol, { n: number }>)[BODIES_KEY] ??= { n: 0 })

export async function serveImport<K extends keyof Targets>(
  req: Request, kind: K, run: (auth: Authenticated, t: Targets[K]) => Promise<Record<string, unknown>>,
): Promise<NextResponse> {
  let held = false
  try {
    if (!isSameOrigin(req as NextRequest)) return apiError('auth_invalid')
    const a = await authenticate(req, ['import', 'import-dry'], undefined, {
      admitBody: () => (bodies.n >= IMPORT_BODIES ? false : (bodies.n++, held = true)),
    })
    if (!a.ok) return a.response
    const t = parseImportTarget(a.auth.target)
    if (t.kind !== kind) throw new BodyShape('unexpected path')
    return apiJson(await run(a.auth, t as Targets[K]))
  } catch (err) {
    if (err instanceof ApiRefusal) return apiError(err.code, err.opts)
    if (err instanceof BodyShape) return apiError('malformed', { message: `Malformed request: ${err.message}.` })
    if (isImportBusy(err)) return apiError('busy', { retryAfter: 2 })
    console.error('catalog import failed', err)
    return apiError('internal')
  } finally {
    if (held) bodies.n--
  }
}
