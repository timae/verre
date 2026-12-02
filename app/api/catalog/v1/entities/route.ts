import { ENTITY_IDS_MAX, ENTITY_PAGE_MAX, PARTITION, QueryShape, afterFormat, apiJson, countParam, idFormat, readEntities, servePull } from '@/lib/catalogApi/pull'
import { ENTITY_TYPES, type EntityType } from '@/lib/catalogApi/wire'

// GET /api/catalog/v1/entities (pull key; contract v1 § 7.2):
//   ?type=…&ids=a,b,c                                  up to 500 current states (+ `missing`)
//   ?type=…[&partition=<c>][&after=<id>][&limit=<≤1000>] a keyset page on the primary key
//     (numeric for reports); `next` = the page's last id while the page is full, else null.
export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export function GET(req: Request) {
  return servePull(req, '/api/catalog/v1/entities', ['type', 'ids', 'after', 'limit', 'partition'], async (q) => {
    const type = q.get('type') as EntityType | undefined
    if (!type || !ENTITY_TYPES.includes(type)) throw new QueryShape('type must be producer, wine, year or report')
    const format = idFormat(type)
    const ids = q.get('ids')
    if (ids !== undefined) {
      if (q.has('after') || q.has('limit') || q.has('partition')) throw new QueryShape('ids takes no after, limit or partition')
      // Up to 500 ids AS SENT (a repeat counts), checked before anything is built from them.
      const sent = ids.split(',', ENTITY_IDS_MAX + 1)
      if (sent.length > ENTITY_IDS_MAX || !sent.every(id => format.test(id))) throw new QueryShape(`ids must be 1 to ${ENTITY_IDS_MAX} ${type} ids`)
      return apiJson(await readEntities(type, { ids: [...new Set(sent)] }))
    }
    const after = q.get('after') ?? null
    if (after !== null && !afterFormat(type).test(after)) throw new QueryShape(`after must be a ${type} id`)
    const partition = q.get('partition') ?? null
    if (partition !== null && !PARTITION.test(partition)) throw new QueryShape('partition must be one id character')
    const limit = countParam(q, 'limit', { min: 1, max: ENTITY_PAGE_MAX, fallback: ENTITY_PAGE_MAX })
    return apiJson(await readEntities(type, { after, limit, partition }))
  })
}
