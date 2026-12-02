import { serveImport } from '@/lib/catalogApi/importRoute'
import { abandonSession } from '@/lib/catalogImport/session'

// POST /api/catalog/v1/import/sessions/{session}/abandon (contract v1 § 4.1).
export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export function POST(req: Request) {
  return serveImport(req, 'abandon', (auth, t) => abandonSession(auth, t.session))
}
