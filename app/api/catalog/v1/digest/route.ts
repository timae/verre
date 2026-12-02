import { apiJson, readDigest, servePull } from '@/lib/catalogApi/pull'

// GET /api/catalog/v1/digest (pull key; contract v1 § 7.2, appendix B wd1): the per-table,
// per-partition digest and `upTo` from one snapshot (55 s transaction, 50 s statements).
export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export function GET(req: Request) {
  return servePull(req, '/api/catalog/v1/digest', [], async () => apiJson(await readDigest()), { digest: true })
}
