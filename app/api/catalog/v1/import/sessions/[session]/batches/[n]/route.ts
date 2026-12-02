import { serveImport } from '@/lib/catalogApi/importRoute'
import { getBatch, putBatch } from '@/lib/catalogImport/session'

// PUT /api/catalog/v1/import/sessions/{session}/batches/{n} (contract v1 § 4.2): apply one
// batch, or answer its stored ACK. GET: the stored ACK. The parameters come from the
// authenticated raw target (lib/catalogApi/importRoute.ts), never from Next's params.
export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export function PUT(req: Request) {
  return serveImport(req, 'batch', (auth, t) => putBatch(auth, t.session, t.n))
}

export function GET(req: Request) {
  return serveImport(req, 'batch', (auth, t) => getBatch(auth, t.session, t.n))
}
