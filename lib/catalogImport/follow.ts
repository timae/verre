import type { Prisma } from '@prisma/client'
import { withSessionLocks } from '@/lib/sessionMutation'
import { bumpLineupRevision, refreshSnapshots } from '@/lib/occurrences'
import { refreshCravingLabels } from '@/lib/cravings'
import { productsLedBy } from '@/lib/catalogWrite'
import type { Touched } from '@/lib/catalogImport/plan'
import { ClosureMoved } from '@/lib/catalogImport/state'

// Bottles and saves follow (build plan § 7; contract § 5.2 "Bottles follow"). Inside the batch's
// transaction, under the EXCLUSIVE gate (nothing links, copies, saves or moves a bottle meanwhile):
//   BEFORE the writes (`prepareFollow`): what the batch touches (the planner's `touched`), closed
//     over aliases in the state before the batch (an alias resolves to what it points at, so its
//     bottles read through to the touched entry; a merge or unmerge in the batch only moves
//     entities the planner already lists), the wines led by a touched producer or an alias of it,
//     then the bottles linked to those wines or years, their moments locked (`withSessionLocks`,
//     code order) and the bottles locked FOR UPDATE in id order, then the saves (own links in the
//     closures, legacy unlinked cravings through their bottle).
//   AFTER the writes (`applyFollow`): every bottle's copied details from its entry as it now
//     resolves (`refreshSnapshots`, never the stored link), every save's label
//     (`refreshCravingLabels`), and EVERY moment holding an affected bottle gets its line-up
//     revision bumped, changed text or not (the projection after COMMIT re-reads the record).
// A year move needs nothing of its own: the year keys' ON UPDATE CASCADE moved the bottles' and
// saves' pair in the year's own statement; they are here through the year.

type Tx = Prisma.TransactionClient

export type Follow = { bottles: string[]; sessions: number[]; codes: string[]; saves: number[] }

// The aliases pointing (through each other) at these ids, and the ids themselves (10 hops, the
// read limit). Two spelled-out statements so the reads census sees both tables.
async function aliasClosure(tx: Tx, table: 'wine_products' | 'wine_vintages', ids: string[]): Promise<string[]> {
  if (!ids.length) return []
  const rows = table === 'wine_products'
    ? await tx.$queryRaw<{ id: string }[]>`
        WITH RECURSIVE back(id, depth) AS (
          SELECT id, 0 FROM wine_products WHERE id = ANY(${ids}::text[])
          UNION
          SELECT t.id, b.depth + 1 FROM back b JOIN wine_products t ON t.links_to = b.id WHERE b.depth < 10
        ) SELECT DISTINCT id FROM back ORDER BY id`
    : await tx.$queryRaw<{ id: string }[]>`
        WITH RECURSIVE back(id, depth) AS (
          SELECT id, 0 FROM wine_vintages WHERE id = ANY(${ids}::text[])
          UNION
          SELECT t.id, b.depth + 1 FROM back b JOIN wine_vintages t ON t.links_to = b.id WHERE b.depth < 10
        ) SELECT DISTINCT id FROM back ORDER BY id`
  return rows.map(r => r.id)
}

export async function prepareFollow(tx: Tx, touched: Touched): Promise<Follow> {
  const led = await productsLedBy(tx, touched.producers)
  const wines = await aliasClosure(tx, 'wine_products', [...new Set([...touched.wines, ...led])])
  const years = await aliasClosure(tx, 'wine_vintages', touched.years)
  if (!wines.length && !years.length) return { bottles: [], sessions: [], codes: [], saves: [] }
  const where = (a: string) => `(${a}.product_id = ANY($1::text[]) OR ${a}.vintage_id = ANY($2::text[]))`
  // The moments first (their advisory locks before any row lock, like every session writer),
  // then the bottles, read again under their locks: a different set means a hand fix moved one
  // meanwhile (busy).
  const moments = await tx.$queryRawUnsafe<{ id: number; code: string | null }[]>(
    `SELECT DISTINCT s.id, s.code FROM wines w JOIN sessions s ON s.id = w.session_id WHERE ${where('w')} ORDER BY s.id`, wines, years)
  const codes = moments.map(m => m.code).filter((c): c is string => !!c).sort()
  if (codes.length) await withSessionLocks(tx, codes)
  const bottles = await tx.$queryRawUnsafe<{ id: string; session_id: number | null }[]>(
    `SELECT w.id, w.session_id FROM wines w WHERE ${where('w')} ORDER BY w.id FOR UPDATE`, wines, years)
  const sessions = [...new Set(bottles.map(b => b.session_id).filter((s): s is number => s !== null))].sort((a, b) => a - b)
  if (sessions.join() !== moments.map(m => m.id).join()) throw new ClosureMoved('a bottle moved between moments while the batch was locking it')
  const saves = await tx.$queryRawUnsafe<{ id: number }[]>(
    `SELECT b.id FROM bookmarks b
      WHERE ${where('b')} OR (b.product_id IS NULL AND b.wine_id = ANY($3::text[]))
      ORDER BY b.id FOR UPDATE`, wines, years, bottles.map(b => b.id))
  return { bottles: bottles.map(b => b.id), sessions, codes, saves: saves.map(s => s.id) }
}

export async function applyFollow(tx: Tx, f: Follow): Promise<void> {
  await refreshSnapshots(tx, f.bottles)
  await refreshCravingLabels(tx, f.saves)
  for (const s of f.sessions) await bumpLineupRevision(tx, s)
}
