import { serveImport } from '@/lib/catalogApi/importRoute'
import { openSession } from '@/lib/catalogImport/session'

// POST /api/catalog/v1/import/sessions (an import key; import-dry for a dry run only;
// contract v1 § 4.1): open a delivery, or answer the session an exact retry opened.
export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export function POST(req: Request) {
  return serveImport(req, 'open', (auth) => openSession(auth))
}
