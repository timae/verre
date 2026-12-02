import type { Prisma } from '@prisma/client'
import { prisma } from '@/lib/prisma'
import {
  createProducer,
  createProduct,
  createVintage,
  validateYear,
  denyCatalogRef,
  assertAbv,
  CatalogValidationError,
  publishSearchWords,
} from '@/lib/catalogWrite'
import { takeCatalogGate } from '@/lib/catalogLock'

// ── The add-flow BRANCH DISPATCHER — the five RFC branches ─────────────────
//
// Lives in lib/ rather than inside the route file for two reasons: Next.js
// rejects non-HTTP-method exports from a route module (verified — `tsc` fails
// with "Property 'mintEntries' is incompatible with index signature"), and the
// integration suite must drive the REAL dispatcher. A branch-selection defect
// (a malformed `productId` falling through branch 2 and MINTING new rows
// instead of returning 400) survived a fully-green suite precisely because
// nothing exercised this logic. `app/api/catalog/entries/route.ts` is now a
// thin auth / rate-limit / JSON wrapper around this.

type MintResult = { producerId: string; productId: string; vintageId: string | null }

// `tx`: the caller's transaction (catalogue model change step 4: a new bottle
// and the entry it mints commit together, so a failed or retried add never
// leaves a stray entry behind; only staff can tidy one). Without it the mint
// runs in its own, under the catalogue gate (lib/catalogLock.ts; throws
// CatalogGateBusy, the route's 503).
export async function mintEntries(body: Record<string, unknown>, userId: number, tx?: Prisma.TransactionClient): Promise<MintResult> {
  if (tx) return mintIn(body, userId, tx)
  // Our own transaction: its new search words are ours to publish after the
  // COMMIT (the caller's transaction publishes them otherwise, lib/catalogWrite.ts).
  let own: Prisma.TransactionClient | null = null
  const minted = await prisma.$transaction(async t => { own = t; await takeCatalogGate(t); return mintIn(body, userId, t) }, { timeout: 10_000 })
  void publishSearchWords(own)
  return minted
}

async function mintIn(body: Record<string, unknown>, userId: number, tx: Prisma.TransactionClient): Promise<MintResult> {
  // `year` is read THREE ways and the distinction is load-bearing (see header):
  //   absent  → link at product grain, no vintage row
  //   null    → the NV row
  //   number  → that vintage
  const hasYear = 'year' in body
  const rawYear = body.year
  if (hasYear && rawYear !== null && typeof rawYear !== 'number') {
    throw new CatalogValidationError('year must be a number or null')
  }
  const year = hasYear ? validateYear((rawYear as number | null) ?? null) : undefined

  // 🔒 `vintageGrapes` is read by PRESENCE, exactly like `year` above, and for
  // the same reason: absent and empty mean different things.
  //   absent  → INHERIT the product's grapes (the untouched-form path)
  //   []      → this vintage genuinely has none listed
  //   [...]   → this vintage's own composition
  //
  // 🔒 PRESENCE IS THE SIGNAL: sending the field at all sets the override. The
  // intended client sends it only when a human actually edited the value, so
  // `grapes_override` means "someone deliberately disagreed with the inherited
  // value" rather than "the form was submitted".
  //
  // ⚠️ There is deliberately NO equality belt. An earlier version normalized an
  // override equal to the product's grapes back to inherit; it was removed
  // because `[]` is truthy in JS (so an explicit "genuinely none" over an empty
  // product was silently downgraded — measured) and because discarding an
  // explicit write that matches TODAY's product value lets a later product edit
  // silently rewrite that vintage. A client that posts unconditionally is a
  // client to fix or version, not a reason to reinterpret an explicit write.
  //
  // ⚠️ NOTE the intended UI (product grapes shown with a "change" affordance)
  // IS NOT BUILT. No catalog UI exists yet; this describes the contract clients
  // must honour, not current behaviour.
  //
  // ⚠️ Distinct from `body.grapes`, which describes the PRODUCT (what the wine
  // is) and is unchanged. A taster adding a new wine is describing the wine; a
  // taster adding a vintage to an existing wine is describing that year's bottle.
  const hasVintageGrapes = 'vintageGrapes' in body
  if (hasVintageGrapes && !Array.isArray(body.vintageGrapes)) {
    throw new CatalogValidationError('vintageGrapes must be an array')
  }
  // 🔒 REJECT, never silently drop. Without `year` no vintage row is minted at
  // all (the unknown-year case links at product grain), so a supplied override
  // had nowhere to go — measured: the request succeeded with `vintageId: null`
  // and zero vintage rows, discarding what the user typed. Element validation
  // happens in `normalizeVintageGrapes`, which REJECTS rather than coercing,
  // because at this grain an empty array is an assertion.
  if (hasVintageGrapes && !hasYear) {
    throw new CatalogValidationError('vintageGrapes requires year (a vintage-grain override needs a vintage)')
  }
  const vintageGrapes = hasVintageGrapes ? (body.vintageGrapes as string[]) : undefined

  // 🔒 The typed abv (the bottle's alcohol, optional) lands on the VINTAGE this
  // request mints when it names a year or NV, else on the product (ruled
  // 2026-11-20, Simon: never a wrong number for another year). Validated by
  // the mint helpers (normalizeAbv → 400). Never written onto an EXISTING
  // entry: that would be an edit of a shared entry (spec § 3), so a branch-2
  // add that finds its vintage already there leaves it as it is.
  const abv = body.abv === undefined || body.abv === null || body.abv === '' ? null : body.abv as number
  // Validated whether or not a row is minted (review r1: a garbage abv answered
  // 200 when the year already existed, 400 when it did not).
  assertAbv(abv)

  // 🔒 REJECT MALFORMED IDs BEFORE BRANCH SELECTION, not by skipping them.
  //
  // The branches key on "is this a non-empty string", so a PRESENT-but-
  // malformed id silently failed the test and fell THROUGH to a different
  // branch: `{ productId: 123, producer: {…}, product: {…} }` skipped branch 2
  // (link a vintage to this product) and instead MINTED a brand-new producer
  // and product. A client bug therefore created duplicate catalog identity
  // instead of getting a 400 — and catalog rows are permanent (one ID for
  // life), so the duplicate has to be merged away by a curator afterwards.
  //
  // Same class as the `resolveCatalogLink` type coercion: a present field with
  // the wrong type is an error, never an omission.
  for (const field of ['productId', 'producerId'] as const) {
    const v = body[field]
    if (v !== undefined && (typeof v !== 'string' || !v)) {
      throw new CatalogValidationError(`${field} must be a non-empty string when present`)
    }
  }
  // 🔒 Likewise the collaborator list: silently FILTERING malformed entries
  // meant a caller asking for three collaborators could get a product with one
  // and no indication the other two were dropped. A collaboration's producer
  // set is identity (the merge-suggestion rule compares the COMPLETE effective
  // producer set), so a silently-shrunk set is a wrong entry, not a partial one.
  if (body.collaboratorIds !== undefined && !Array.isArray(body.collaboratorIds)) {
    throw new CatalogValidationError('collaboratorIds must be an array')
  }
  const collaboratorIds: string[] = Array.isArray(body.collaboratorIds) ? body.collaboratorIds : []
  if (collaboratorIds.some(v => typeof v !== 'string' || !v)) {
    throw new CatalogValidationError('collaboratorIds must all be non-empty strings')
  }
  // The same bound as a delivery's producer set (catalogue import interpretation 32: at most
  // 20 links, the lead included), so no stored entry is larger than the pull is sized for.
  if (new Set(collaboratorIds).size > 19) throw new CatalogValidationError('at most 19 collaborating producers')

  // ── Branch 2: existing product, missing vintage ──────────────────────────
  // No new product or producer. The vintage is minted directly under the
  // chosen product (RFC § Vintage curation is lightweight) — the
  // (product_id, year) UNIQUE NULLS NOT DISTINCT constraint is what prevents
  // duplicates at this grain, including a second NV row.
  if (typeof body.productId === 'string' && body.productId) {
    if (!hasYear) {
      throw new CatalogValidationError('year is required when adding a vintage to a product')
    }
    const product = await tx.wineProduct.findUnique({
      where: { id: body.productId },
      select: {
        id: true,
        status: true,
        scope: true,
        producers: { where: { role: 'lead' }, select: { producerId: true } },
      },
    })
    if (!product) throw denyCatalogRef(`unknown productId ${body.productId}`)
    // Minting a child under a tombstone or a junk verdict would attach new data
    // to an entry that has already been merged away or removed from the public
    // catalog. Both resolve badly forever after.
    if (product.status === 'linked' || product.status === 'rejected') {
      throw denyCatalogRef(`product is ${product.status}, cannot take new vintages`)
    }
    if (product.scope !== 'shared') throw denyCatalogRef(`product scope is ${product.scope}`)
    // Surfacing the existing row rather than raising is deliberate: two tasters
    // adding the same vintage concurrently is an ordinary race, not an error,
    // and both should end up linked to the same row. This is NOT find-or-create
    // on a fuzzy match — the caller explicitly chose this product and this
    // exact year, so there is no identity judgement being made, and
    // (product_id, year) UNIQUE NULLS NOT DISTINCT means exactly one row can
    // satisfy it.
    //
    // 🔒 The check-then-insert is serialised by a transaction-scoped advisory
    // lock on (product, year): the caller's transaction may be a bottle add, so
    // a lost race can no longer be caught and re-read (a 23505 aborts the whole
    // transaction). The second writer waits, then sees the first's committed
    // row (READ COMMITTED: a fresh snapshot per statement). Taken after any
    // session lock and never before one, so it cannot invert an order.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`vintage:${product.id}:${year ?? 'nv'}`}))`
    const existing = await tx.wineVintage.findFirst({
      where: { productId: product.id, year: year ?? null },
      select: { id: true, status: true },
    })
    // An existing year merged away or rejected is not a link target.
    if (existing && (existing.status === 'linked' || existing.status === 'rejected')) {
      throw denyCatalogRef(`vintage is ${existing.status}`)
    }
    // BRANCH 2 — adding a vintage under an EXISTING product. The product's
    // grapes already exist, so anything the user typed here is about THIS
    // YEAR'S bottle: it lands on the vintage as an override.
    const vintage = existing ?? await createVintage(product.id, year ?? null, userId, abv, tx, { grapes: vintageGrapes })
    return {
      producerId: product.producers[0]?.producerId ?? '',
      productId: product.id,
      vintageId: vintage.id,
    }
  }

  // Branches 3 and 4 both mint a product, so both need its fields.
  const productInput = body.product
  if (!productInput || typeof productInput !== 'object' || Array.isArray(productInput)) {
    throw new CatalogValidationError('product is required')
  }
  const productFields = productInput as Record<string, unknown>
  // Captured into a typed local rather than cast at the use site: the check IS
  // the narrowing, and a cast there would silently survive the check being
  // removed later.
  const productName = productFields.name
  if (typeof productName !== 'string') {
    throw new CatalogValidationError('product name is required')
  }
  // 🔒 A new wine needs producer + name + TYPE (spec § 2, ruled 2026-11-18):
  // the picker's red / white / rosé set `colour`, sparkling sets `sparkling`.
  // Either is enough (a sparkling rosé is valid when a client says both); a
  // wrong value is still the helpers' 400. Wine only: another category's
  // kinds are its own (none exist yet).
  // Normalised as createProduct stores it (trimmed, '' = wine) BEFORE the type
  // rule (Codex r2: ' wine ' skipped the rule, then was stored as 'wine').
  const category = typeof productFields.category === 'string' ? (productFields.category.trim() || undefined) : undefined
  if ((category ?? 'wine') === 'wine' && (productFields.colour === undefined || productFields.colour === null) && productFields.sparkling !== true) {
    throw new CatalogValidationError('type is required: red, white, rosé or sparkling')
  }
  // One place for the typed abv (top level, beside `year`): see `abv` above.
  if (productFields.abv !== undefined) {
    throw new CatalogValidationError('abv goes at the top level, beside year')
  }

  // ── Branches 3, 4 and 5 ──────────────────────────────────────────────────
  //
  // 🔒 ONE TRANSACTION for the whole mint, and not only because the product and
  // its lead link MUST commit together (the deferred trigger raises
  // `has no lead producer` at COMMIT otherwise — prisma/CLAUDE.md). It also
  // means branch 4 cannot half-apply: a producer minted with no product is an
  // orphan nobody will ever review or clean up, since the review queue's unit
  // is the producer/product grain.
  {
    let producerId: string

    if (typeof body.producerId === 'string' && body.producerId) {
      // Branch 3 — existing producer chosen explicitly.
      const producer = await tx.producer.findUnique({
        where: { id: body.producerId },
        select: { id: true, status: true },
      })
      if (!producer) throw denyCatalogRef(`unknown producerId ${body.producerId}`)
      if (producer.status === 'linked' || producer.status === 'rejected') {
        throw denyCatalogRef(`producer is ${producer.status}, cannot take new products`)
      }
      producerId = producer.id
    } else {
      // Branch 4 — nothing matched, so producer and product are BOTH minted
      // distinct. No lookup of the supplied name against existing producers
      // happens here, deliberately: the caller has already seen the fuzzy
      // suggestions and chosen to create anyway. Re-matching server-side would
      // override that human decision, which is auto-dedup by another name.
      const producerInput = body.producer
      if (!producerInput || typeof producerInput !== 'object' || Array.isArray(producerInput)) {
        throw new CatalogValidationError('producer or producerId is required')
      }
      const fields = producerInput as Record<string, unknown>
      if (typeof fields.name !== 'string') {
        throw new CatalogValidationError('producer name is required')
      }
      const created = await createProducer(
        {
          name: fields.name,
          country: fields.country,
          region: fields.region,
          website: fields.website,
        },
        userId,
        tx,
      )
      producerId = created.id
    }

    // Branch 5 rides here: collaboratorIds are set AT CREATION alongside the
    // lead. A collaboration is one product with 2+ producer links — not a
    // merge, and not something added afterwards.
    if (collaboratorIds.length) {
      const found = await tx.producer.findMany({
        where: { id: { in: collaboratorIds }, status: { notIn: ['linked', 'rejected'] } },
        select: { id: true },
      })
      if (found.length !== new Set(collaboratorIds).size) {
        throw denyCatalogRef('unknown or unlinkable collaborator producer')
      }
    }

    const product = await createProduct(
      {
        name: productName,
        producerId,
        category,
        // 🔒 RAW, like abv below: createProduct is the single validator and
        // throws CatalogValidationError (→ 400). Narrowing here is how a
        // non-string `style` once became NULL and bypassed it with a 200, and
        // a missing key must stay `undefined` (default), not become null.
        style: productFields.style,
        colour: productFields.colour,
        sparkling: productFields.sparkling,
        // Passed through unvalidated on purpose: normalizeAbv in catalogWrite
        // is the single place that decides what a valid ABV is, and it throws
        // CatalogValidationError (→ 400) for anything else. On the product only
        // when no vintage is minted (the year-unknown case).
        abv: hasYear ? null : abv,
        grapes: productFields.grapes,
        region: productFields.region,
        country: productFields.country,
      },
      userId,
      collaboratorIds,
      tx,
    )

    // `year` absent → product-grain link, no vintage row (the unknown-year
    // case). Present (including null, the NV row) → mint it.
    // BRANCHES 3/4 — a BRAND-NEW product (and possibly producer). Nothing
    // existed to inherit from, so `body.grapes` went onto the PRODUCT above
    // (what the wine is). `vintageGrapes` is still honoured if the client sent
    // it — a user who explicitly said "this year differs" is not overridden by
    // the branch they happened to take — but it normally will not be present,
    // so the ordinary new-wine path leaves the flag false by ABSENCE, not by
    // any equality check (there is none; see the header).
    const vintage = hasYear
      ? await createVintage(product.id, year ?? null, userId, abv, tx, { grapes: vintageGrapes })
      : null
    return { producerId, productId: product.id, vintageId: vintage?.id ?? null }
  }
}
