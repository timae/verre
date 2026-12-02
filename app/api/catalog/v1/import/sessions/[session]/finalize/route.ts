import { serveImport } from '@/lib/catalogApi/importRoute'
import { finalizeSession } from '@/lib/catalogImport/session'

// POST /api/catalog/v1/import/sessions/{session}/finalize (contract v1 § 4.4).
export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export function POST(req: Request) {
  return serveImport(req, 'finalize', (auth, t) => finalizeSession(auth, t.session))
}
