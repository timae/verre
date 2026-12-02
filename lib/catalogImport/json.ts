// Exact JSON for the catalogue import (build plan § 6.1): every number in a body keeps its
// SOURCE TEXT (Node ≥ 24 hands a reviver the number's source), so `abv`, `seen`, a year and
// the declared counts are read exactly, exponent notation included, never through a double.
// Pure.

export class JsonNumber {
  constructor(readonly source: string) {}
}

type ReviverContext = { source?: string }

// Parse a UTF-8 body. Every number becomes a JsonNumber; a duplicate key inside one object
// is refused (the later value would silently win). Throws on anything that is not JSON.
export function parseExactJson(body: Buffer): unknown {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(body)
  const reviver = function (this: unknown, _key: string, value: unknown, context?: ReviverContext) {
    if (typeof value === 'number') {
      if (!context || typeof context.source !== 'string') throw new Error('number source text unavailable (Node 24 or later)')
      return new JsonNumber(context.source)
    }
    return value
  }
  assertNoDuplicateKeys(text)
  return (JSON.parse as (t: string, r: typeof reviver) => unknown)(text, reviver)
}

// A v1 body nests at most 5 containers deep (a batch: the body → rows → a row → producers →
// a link; an open: the body → expected → ops). Anything far deeper is refused before it costs
// a stack.
const MAX_DEPTH = 32
// The most JSON values a body may hold before it is materialized (interpretation 34): the root,
// and every member value and array element, once each. The largest legal batch (1,000 rows at
// the caps of interpretation 32) holds about 180,000; a shallow body of bare numbers under
// 5 MiB could otherwise build millions of JsonNumbers.
export const MAX_VALUES = 300_000

// JSON.parse keeps the LAST of two equal keys. A scan of the text (strings skipped by INDEX,
// never copied: only an object key is sliced and decoded) finds duplicates per object without
// a second parser, and counts the values. Arrays carry no key set.
function assertNoDuplicateKeys(text: string): void {
  const stack: { keys: Set<string> | null; expectKey: boolean; empty: boolean }[] = []
  let values = 1
  const count = () => { if (++values > MAX_VALUES) throw new Error('too many values') }
  let i = 0
  while (i < text.length) {
    const c = text.charCodeAt(i)
    if (c === 32 || c === 9 || c === 10 || c === 13) { i++; continue }
    const top = stack[stack.length - 1]
    // A container's first value counts at its first token, each later one at its comma.
    if (top?.empty && c !== 125 /* } */ && c !== 93 /* ] */) { top.empty = false; count() }
    if (c === 34 /* " */) {
      let j = i + 1
      while (j < text.length && text.charCodeAt(j) !== 34) j += text.charCodeAt(j) === 92 /* \ */ ? 2 : 1
      if (top?.keys && top.expectKey) {
        let k = j + 1
        while (k < text.length && (text[k] === ' ' || text[k] === '\t' || text[k] === '\n' || text[k] === '\r')) k++
        if (text[k] === ':') {
          const key = JSON.parse(text.slice(i, j + 1)) as string
          if (top.keys.has(key)) throw new Error('duplicate key')
          top.keys.add(key)
          top.expectKey = false
        }
      }
      i = j + 1
      continue
    }
    if ((c === 123 /* { */ || c === 91 /* [ */) && stack.length >= MAX_DEPTH) throw new Error('nested too deeply')
    if (c === 123) stack.push({ keys: new Set(), expectKey: true, empty: true })
    else if (c === 91) stack.push({ keys: null, expectKey: false, empty: true })
    else if (c === 125 || c === 93) stack.pop()
    else if (c === 44 /* , */) {
      count()
      if (top?.keys) top.expectKey = true
    }
    i++
  }
}

// ── Decimals from source text ──────────────────────────────────────────────────────────
// value = (neg ? -1 : 1) × digits × 10^exp, digits without leading zeros ('' = zero).

export type Decimal = { neg: boolean; digits: string; exp: number }

const NUMBER = /^(-)?(0|[1-9][0-9]*)(?:\.([0-9]+))?(?:[eE]([+-]?[0-9]+))?$/

export function parseDecimal(source: string): Decimal | null {
  const m = NUMBER.exec(source)
  if (!m) return null
  const [, sign, int, frac = '', expText = '0'] = m
  // An exponent longer than 9 digits is beyond any value this contract accepts either way.
  if (expText.replace(/^[+-]?0*/, '').length > 9) {
    const zero = /^0*$/.test(int + frac)
    if (zero) return { neg: false, digits: '', exp: 0 }
    return { neg: sign === '-', digits: '1', exp: expText.startsWith('-') ? -2e9 : 2e9 }
  }
  let digits = (int + frac).replace(/^0+/, '')
  let exp = Number(expText) - frac.length
  if (digits === '') return { neg: false, digits: '', exp: 0 }
  // One backwards scan: an unanchored `/0+$/` rescans a long zero run from every offset
  // (quadratic: 32,000 zeros took 377 ms of event loop in one call).
  let end = digits.length
  while (digits.charCodeAt(end - 1) === 48) end--
  exp += digits.length - end
  digits = digits.slice(0, end)
  return { neg: sign === '-', digits, exp }
}

// A non-negative integer (a count, `seen`, a report id, a year): exact, or null.
export function decimalToBigInt(d: Decimal): bigint | null {
  if (d.digits === '') return BigInt(0)
  if (d.exp < 0 || d.exp > 40 || d.digits.length + d.exp > 40) return null
  const v = BigInt(d.digits + '0'.repeat(d.exp))
  return d.neg ? -v : v
}

export function jsonInteger(v: unknown): bigint | null {
  if (!(v instanceof JsonNumber)) return null
  const d = parseDecimal(v.source)
  return d ? decimalToBigInt(d) : null
}

// An alcohol value: 0 to 25 with at most two decimals, as the canonical text written to
// `numeric(4,2)` (never through a double). null when the number is not one.
export function abvText(v: JsonNumber): string | null {
  const d = parseDecimal(v.source)
  if (!d) return null
  if (d.digits === '') return '0'
  if (d.neg || d.exp < -2 || d.exp > 2) return null
  // scaled = value × 100, an integer of at most 4 digits (2500); a longer one is refused
  // before any BigInt is built from it.
  if (d.digits.length + d.exp + 2 > 4) return null
  const scaled = BigInt(d.digits + '0'.repeat(d.exp + 2))
  if (scaled > BigInt(2500)) return null
  const s = scaled.toString().padStart(3, '0')
  const int = s.slice(0, -2).replace(/^0+(?=\d)/, '')
  const frac = s.slice(-2).replace(/0+$/, '')
  return frac ? `${int}.${frac}` : int
}
