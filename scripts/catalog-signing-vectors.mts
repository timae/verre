// The catalogue API's signing test vectors (contract v1 § 2; build plan § 3): generated
// from lib/catalogApi/signing.ts and written to docs/dev/catalog-import-signing-vectors.json,
// which is handed to the catalogue-maintenance side with the release commit.
//
//   npx tsx scripts/catalog-signing-vectors.mts           print the vectors
//   npx tsx scripts/catalog-signing-vectors.mts --write   (re)write the committed file
//   npx tsx scripts/catalog-signing-vectors.mts --check   exit 1 unless the file equals a fresh generation
//
// The keys here are TEST keys made from a fixed phrase: never configured anywhere.
// scripts/tests/catalog-import-units.mts pins the file both ways (it equals a fresh
// generation, and the verifier accepts every vector and refuses every cross-pairing).
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { canonicalString, sha256Hex, signCanonical } from '../lib/catalogApi/signing'

export const VECTORS_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', 'docs', 'dev', 'catalog-import-signing-vectors.json')

const secretFor = (phrase: string) => createHash('sha256').update(`verre catalogue signing vectors: ${phrase}`).digest('hex')
const KEYS = {
  pull: { id: 'vector-pull-1', secretHex: secretFor('pull') },
  import: { id: 'vector-import-1', secretHex: secretFor('import') },
}
const TIMESTAMP = '1764590400'
const S = '/api/catalog/v1/import/sessions/d-2026-12-04-a'

type Case = { name: string; key: keyof typeof KEYS; method: string; host: string; target: string; body: string; note: string }
const CASES: Case[] = [
  { name: 'handshake', key: 'pull', method: 'GET', host: 'verre.example', target: '/api/catalog/v1/handshake', body: '', note: 'empty body: the hash of the empty string' },
  { name: 'host-case-and-port', key: 'pull', method: 'GET', host: 'Verre.Example:8443', target: '/api/catalog/v1/handshake', body: '', note: 'the Host header as sent, lower-cased; the port stays' },
  { name: 'feed', key: 'pull', method: 'GET', host: 'verre.example', target: '/api/catalog/v1/feed?after=48170&limit=1000', body: '', note: '' },
  { name: 'feed-query-order', key: 'pull', method: 'GET', host: 'verre.example', target: '/api/catalog/v1/feed?limit=1000&after=48170', body: '', note: 'another query order is another target: its own signature' },
  { name: 'purged-no-query', key: 'pull', method: 'GET', host: 'verre.example', target: '/api/catalog/v1/purged', body: '', note: '' },
  { name: 'purged-bare-question-mark', key: 'pull', method: 'GET', host: 'verre.example', target: '/api/catalog/v1/purged?', body: '', note: 'a bare ? is part of the target: it never verifies as the target without it' },
  { name: 'entities-ids', key: 'pull', method: 'GET', host: 'verre.example', target: '/api/catalog/v1/entities?type=wine&ids=V1StGXR8_Z5jdHi6B-myT,4f90d13a42AbCdEfGhIjK', body: '', note: '' },
  { name: 'entities-ids-escaped-upper', key: 'pull', method: 'GET', host: 'verre.example', target: '/api/catalog/v1/entities?type=wine&ids=V1StGXR8_Z5jdHi6B-myT%2C4f90d13a42AbCdEfGhIjK', body: '', note: 'escapes are signed as sent: %2C, %2c and a plain comma are three targets' },
  { name: 'entities-ids-escaped-lower', key: 'pull', method: 'GET', host: 'verre.example', target: '/api/catalog/v1/entities?type=wine&ids=V1StGXR8_Z5jdHi6B-myT%2c4f90d13a42AbCdEfGhIjK', body: '', note: '' },
  { name: 'entities-partition-page', key: 'pull', method: 'GET', host: 'verre.example', target: '/api/catalog/v1/entities?type=year&partition=A&after=A0000000000000000000z&limit=1000', body: '', note: '' },
  { name: 'feed-duplicate-key', key: 'pull', method: 'GET', host: 'verre.example', target: '/api/catalog/v1/feed?after=1&after=2', body: '', note: 'signed as sent; the server then refuses the query (400 malformed)' },
  { name: 'open-session', key: 'import', method: 'POST', host: 'verre.example', target: '/api/catalog/v1/import/sessions', body: '{"session":"d-2026-12-04-a","contract":"v1","foldIdentity":"fold1:48ee6fc91dbd9146a23585dd65b65fc4","schemaFingerprint":"0000000000000000000000000000000000000000000000000000000000000000","dryRun":false,"large":false,"expected":{"batches":1,"rows":1,"ops":{"upsert":1,"merge":0,"unmerge":0,"retire":0,"unretire":0,"close":0}}}', note: '' },
  { name: 'batch-utf8-body', key: 'import', method: 'PUT', host: 'verre.example', target: `${S}/batches/1`, body: '{"rows":[{"op":"upsert","type":"producer","id":"V1StGXR8_Z5jdHi6B-myT","seen":0,"name":"Château Grüner № 5"}]}', note: 'the body hash is over the UTF-8 bytes sent' },
  { name: 'finalize', key: 'import', method: 'POST', host: 'verre.example', target: `${S}/finalize`, body: '{"expected":{"batches":1,"rows":1,"ops":{"upsert":1,"merge":0,"unmerge":0,"retire":0,"unretire":0,"close":0}}}', note: '' },
  { name: 'abandon-empty-body', key: 'import', method: 'POST', host: 'verre.example', target: `${S}/abandon`, body: '', note: '' },
]

export function generateVectors() {
  return {
    contract: 'v1',
    about: 'Signing test vectors for the catalogue API (contract v1 § 2). TEST keys only: never configured anywhere.',
    rules: [
      'canonical = METHOD \\n host (the Host header as sent, lower-cased) \\n path and query exactly as sent \\n key id \\n timestamp \\n content sha256 hex; UTF-8; no trailing newline',
      'signature = lowercase hex HMAC-SHA256(key, canonical), the key being the 32 bytes its 64 hex characters encode',
      'headers: X-Catalog-Key-Id, X-Catalog-Timestamp, X-Catalog-Content-SHA256, X-Catalog-Signature',
      'a target or host with a byte outside 0x21..0x7E, a target not starting with /, or zero or several Host headers never verifies',
    ],
    keys: Object.values(KEYS),
    vectors: CASES.map(c => {
      const key = KEYS[c.key]
      const contentSha256 = sha256Hex(c.body)
      const canonical = canonicalString({ method: c.method, host: c.host, target: c.target, keyId: key.id, timestamp: TIMESTAMP, contentSha256 })
      return {
        name: c.name, keyId: key.id, method: c.method, host: c.host, target: c.target, timestamp: TIMESTAMP,
        body: c.body, contentSha256, canonical, signature: signCanonical(Buffer.from(key.secretHex, 'hex'), canonical),
        ...(c.note ? { note: c.note } : {}),
      }
    }),
  }
}

export const vectorsText = () => `${JSON.stringify(generateVectors(), null, 2)}\n`

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const text = vectorsText()
  if (process.argv.includes('--write')) { writeFileSync(VECTORS_PATH, text); console.log(`wrote ${VECTORS_PATH}`) }
  else if (process.argv.includes('--check')) {
    const same = readFileSync(VECTORS_PATH, 'utf8') === text
    console.log(same ? 'vectors file matches a fresh generation' : 'vectors file DIFFERS from a fresh generation')
    process.exit(same ? 0 : 1)
  } else process.stdout.write(text)
}
