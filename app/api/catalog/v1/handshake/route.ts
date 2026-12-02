import { apiJson, readHandshakeOnly, servePull } from '@/lib/catalogApi/pull'

// GET /api/catalog/v1/handshake (pull key): the contract version, the fold identity and the
// schema fingerprint, computed fresh (contract v1 § 3; lib/catalogApi/handshake.ts).
export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export function GET(req: Request) {
  return servePull(req, '/api/catalog/v1/handshake', [], async () => apiJson(await readHandshakeOnly()))
}
