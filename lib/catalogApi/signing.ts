import { createHash, createHmac, timingSafeEqual } from 'node:crypto'

// Contract v1 § 2: the request signature. Pure (no Next, no env): the verifier
// (lib/catalogApi/auth.ts), the vectors generator (scripts/catalog-signing-vectors.mts) and
// the test senders share these, so the three can't disagree.
//
// Interpretations (named for the data side with the release commit):
// - the HMAC key is the 32 bytes the key's 64 hex characters encode (not the hex text);
// - the method, host and target are taken as received, before any framework parsing (the
//   raw-target preload, lib-node/raw-target.cjs); a target or host with a byte outside
//   0x21..0x7E, a target not starting with `/` (absolute or authority form), or zero or
//   several Host headers never verifies.

export type SignedParts = {
  method: string
  host: string
  target: string
  keyId: string
  timestamp: string
  contentSha256: string
}

export const sha256Hex = (body: Uint8Array | string): string =>
  createHash('sha256').update(typeof body === 'string' ? Buffer.from(body, 'utf8') : body).digest('hex')

// The six lines, `\n`-joined, no trailing newline; the host lower-cased.
export function canonicalString(p: SignedParts): string {
  return [p.method, p.host.toLowerCase(), p.target, p.keyId, p.timestamp, p.contentSha256].join('\n')
}

export function signCanonical(secret: Buffer, canonical: string): string {
  return createHmac('sha256', secret).update(Buffer.from(canonical, 'utf8')).digest('hex')
}

export const HEX64 = /^[0-9a-f]{64}$/
const VISIBLE_ASCII = /^[\x21-\x7e]+$/

// Constant-time comparison of a presented lowercase-hex MAC with the computed one.
export function macMatches(secret: Buffer, canonical: string, presentedHex: string): boolean {
  const want = createHmac('sha256', secret).update(Buffer.from(canonical, 'utf8')).digest()
  const got = HEX64.test(presentedHex) ? Buffer.from(presentedHex, 'hex') : Buffer.alloc(32)
  return timingSafeEqual(want, got) && HEX64.test(presentedHex)
}

export function hashMatches(body: Uint8Array, presentedHex: string): boolean {
  return digestMatches(createHash('sha256').update(body).digest(), presentedHex)
}

// A body's SHA-256 (already computed) against the presented hex, in constant time.
export function digestMatches(want: Buffer, presentedHex: string): boolean {
  const got = HEX64.test(presentedHex) ? Buffer.from(presentedHex, 'hex') : Buffer.alloc(32)
  return timingSafeEqual(want, got) && HEX64.test(presentedHex)
}

// The request line's own parts as the preload saw them: only these verify.
export function targetIsVerifiable(method: string, host: string | null, target: string): host is string {
  return /^[A-Z]{1,16}$/.test(method) && host !== null && VISIBLE_ASCII.test(host)
    && target.startsWith('/') && VISIBLE_ASCII.test(target)
}
