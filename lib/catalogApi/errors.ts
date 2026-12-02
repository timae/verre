import { NextResponse } from 'next/server'

// The catalogue API's batch and session codes (contract v1 § 6) and their one status each.
// Every refusal of a machine route goes through `apiError`: one body shape,
// `{ "error": { "code", "message", …extra } }`, English, no user data, no em dash.
export const API_STATUS = {
  malformed: 400, batch_number: 400, session_shape: 400,
  auth_invalid: 401, auth_clock: 401,
  key_scope: 403,
  session_unknown: 404, batch_unrecorded: 404,
  handshake_mismatch: 409, session_conflict: 409, session_busy: 409, session_closed: 409,
  batch_conflict: 409, large_undeclared: 409, over_declared: 409, incomplete: 409,
  ack_expired: 410, cursor_expired: 410,
  batch_too_large: 413,
  busy: 429,
  internal: 500,
} as const

export type ApiCode = keyof typeof API_STATUS

const MESSAGES: Record<ApiCode, string> = {
  malformed: 'The request is malformed.',
  batch_number: 'The batch number is outside the session.',
  session_shape: 'The session shape differs from the one declared at open.',
  auth_invalid: 'Authentication failed.',
  auth_clock: 'The timestamp is outside the allowed window.',
  key_scope: 'This key may not do that.',
  session_unknown: 'No such session.',
  batch_unrecorded: 'No batch with this number is recorded.',
  handshake_mismatch: 'The handshake values differ.',
  session_conflict: 'This session id is already used with another body.',
  session_busy: 'Another real session is open.',
  session_closed: 'The session is closed.',
  batch_conflict: 'This batch number is recorded with another body.',
  large_undeclared: 'A session of this size must be declared large.',
  over_declared: 'The batch would exceed the declared counts.',
  incomplete: 'The session is incomplete.',
  ack_expired: 'The answer for this batch is past retention.',
  cursor_expired: 'The cursor is past the feed retention. Resync.',
  batch_too_large: 'The body is too large.',
  busy: 'Busy. Retry later.',
  internal: 'Internal error. Resend the same request.',
}

// A refusal thrown from deep inside a machine route: the route wrapper answers it with
// `apiError` (lib/catalogApi/importRoute.ts).
export class ApiRefusal extends Error {
  constructor(readonly code: ApiCode, readonly opts: { message?: string, extra?: Record<string, unknown>, retryAfter?: number } = {}) {
    super(code)
  }
}

export const NO_STORE = { 'Cache-Control': 'private, no-store' }

export function apiError(code: ApiCode, opts: { message?: string, extra?: Record<string, unknown>, retryAfter?: number } = {}): NextResponse {
  const headers: Record<string, string> = { ...NO_STORE }
  if (opts.retryAfter !== undefined) headers['Retry-After'] = String(Math.max(1, Math.ceil(opts.retryAfter)))
  return NextResponse.json(
    { error: { code, message: opts.message ?? MESSAGES[code], ...opts.extra } },
    { status: API_STATUS[code], headers },
  )
}

export function apiJson(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: NO_STORE })
}
