import { apiError } from '@/lib/catalogApi/errors'
import { FEED_PAGE_MAX, apiJson, countParam, readFeed, servePull } from '@/lib/catalogApi/pull'

// GET /api/catalog/v1/feed?after=<n>&limit=<≤1000> (pull key; contract v1 § 7.1): the
// entries numbered above `after`, each with its entity's current state (null when gone),
// `upTo` and `next` from one snapshot. A cursor below the retention → 410 cursor_expired.
export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export function GET(req: Request) {
  return servePull(req, '/api/catalog/v1/feed', ['after', 'limit'], async (q) => {
    const after = countParam(q, 'after', { min: 0, max: Number.MAX_SAFE_INTEGER, fallback: 0 })
    const limit = countParam(q, 'limit', { min: 1, max: FEED_PAGE_MAX, fallback: FEED_PAGE_MAX })
    const page = await readFeed(after, limit)
    return page.expired ? apiError('cursor_expired') : apiJson(page.body)
  })
}
