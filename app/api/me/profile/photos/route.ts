import { NextRequest, NextResponse } from 'next/server'
import { resolveUser } from '@/lib/resolveUser'
import { checkRate, formatWait } from '@/lib/rateLimit'
import { isTileKey, isPickable, listPickablePage, readPins, type PhotoCursor } from '@/lib/profileTiles'

const noStore = { 'Cache-Control': 'private, no-store' }
const PAGE = 60

// GET /api/me/profile/photos?pool=impressions|moments|cravings[&paged=1[&cursor=…]]
// — the tile cover picker: every pickable photo (own, blind-safe), newest
// first, 60 a page; `next` = the next page's cursor, null at the end. The
// cursor is the last photo of the page (its time in µs and its url),
// base64url'd so it's opaque on the wire; plain, not sealed (lib/keyCursor.ts:
// the route reads only the caller's own pool, so it names nothing of anyone
// else's). The tile's OWN
// upload is in no pool, so the first page leads with it; a pinned pool photo
// keeps its place. `pin` (first page only, else null) = the current pin while
// it is still pickable or is the tile's own upload; null when none is set or
// the pin was re-hidden (the picker can't offer it).
// Without `paged` (the app before paging): the old answer, the latest ≤ 60 with
// the pin first, no `next`.
export async function GET(req: NextRequest) {
  const session = await resolveUser(req)
  if (!session?.user) return NextResponse.json({ error: 'auth required' }, { status: 401, headers: noStore })
  const userId = Number(session.user.id)
  const q = req.nextUrl.searchParams
  const pool = q.get('pool')
  if (!isTileKey(pool)) return NextResponse.json({ error: 'invalid pool' }, { status: 400, headers: noStore })
  const paged = q.get('paged') === '1'
  const rawCursor = q.get('cursor')
  const after = rawCursor === null ? null : paged ? openCursor(rawCursor) : null
  if (rawCursor !== null && !after) return NextResponse.json({ error: 'invalid cursor' }, { status: 400, headers: noStore })

  const rl = await checkRate(`rl:profile-photos:${userId}:1m`, 60, 60)
  if (!rl.allowed) {
    return NextResponse.json(
      { error: `Too many requests. Try again in ${formatWait(rl.retryAfter)}.`, retryAfter: rl.retryAfter },
      { status: 429, headers: { ...noStore, 'Retry-After': String(rl.retryAfter) } },
    )
  }

  const [rows, pins] = await Promise.all([listPickablePage(pool, userId, PAGE + 1, after), after ? null : readPins(userId)])
  const photos = rows.slice(0, PAGE).map(r => r.url)
  const next = rows.length > PAGE ? Buffer.from(`${rows[PAGE - 1].atUs} ${rows[PAGE - 1].url}`).toString('base64url') : null
  if (!pins) return NextResponse.json({ photos, pin: null, next }, { headers: noStore })
  const { url: pinned, own } = pins[pool]
  const pin = pinned && (own || photos.includes(pinned) || (await isPickable(pool, userId, pinned))) ? pinned : null
  if (!paged) return NextResponse.json({ photos: pin ? [pin, ...photos.filter(u => u !== pin)].slice(0, PAGE) : photos, pin }, { headers: noStore })
  return NextResponse.json({ photos: own && pin ? [pin, ...photos] : photos, pin, next }, { headers: noStore })
}

function openCursor(raw: string): PhotoCursor | null {
  if (raw.length > 4096) return null
  const text = Buffer.from(raw, 'base64url').toString('utf8')
  const sp = text.indexOf(' ')
  const atUs = text.slice(0, sp), url = text.slice(sp + 1)
  if (sp < 0 || !/^-?\d{1,19}$/.test(atUs) || !url || url.includes('\0')) return null
  if (BigInt.asIntN(64, BigInt(atUs)) !== BigInt(atUs)) return null // past bigint: the cast would 500
  return { atUs, url }
}
