import { apiJson, countParam, readPurged, servePull } from '@/lib/catalogApi/pull'

// GET /api/catalog/v1/purged[?after=<n>] (pull key; contract v1 § 7.2): every id purged on
// prod with the number of its `delete` (0 = before the journal); with `after`, only numbers
// above it. Kept permanently.
export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export function GET(req: Request) {
  return servePull(req, '/api/catalog/v1/purged', ['after'], async (q) => {
    const after = q.has('after') ? countParam(q, 'after', { min: 0, max: Number.MAX_SAFE_INTEGER, fallback: 0 }) : null
    return apiJson(await readPurged(after))
  })
}
