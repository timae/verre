// § 24 of catalog-schema-integration.mjs: the catalogue import's schema (20261201090000 to
// 20261201090300, and the generation of 20261201090600), what `migrate diff` and the CHECK snapshot can't see: the report
// resolution and its guard, the audit actor, the import records, the journal's guards
// (a key never changes, a scope never changes, a year moves only between shared wines, a
// shared wine or year never points at a private one),
// TRUNCATE refused, and `updated_at` moving only with an exported field. What the journal
// WRITES is the feed suite's (scripts/tests/catalog-feed-integration.mts).
//
// Fixtures carry the `test_` prefix (reset() clears them); the import records can't be
// deleted, so their ids are unique per run and every real session opened here is closed or
// rolled back.

export async function catalogImportSchemaSection({ prisma, ok, rejects, accepts, raw, makeProduct }) {
  const q = async sql => { try { return await raw(sql) } catch (e) { return { error: String(e.message).split('\n').pop() } } }
  const one = async sql => { const r = await q(sql); return Array.isArray(r) ? r[0] : r }

  await prisma.$executeRawUnsafe(`INSERT INTO users (id,name,email,updated_at,created_at) VALUES
    (900980,'Ia','ia@example.invalid',now(),now()), (900981,'Ib','ib@example.invalid',now(),now())`)
  await prisma.$executeRawUnsafe(`INSERT INTO producers (id,name,status) VALUES
    ('test_pI1','I One','confirmed'), ('test_pI2','I Two','confirmed'), ('test_pIfree','I Free','confirmed')`)
  await makeProduct('test_wI1', 'test_pI1')
  await makeProduct('test_wI2', 'test_pI1')
  await prisma.$transaction(async tx => {
    await tx.$executeRawUnsafe(`INSERT INTO wine_products (id,name,scope,status) VALUES ('test_wIown','I Owned','owned','provisional')`)
    await tx.$executeRawUnsafe(`INSERT INTO product_producers (product_id,producer_id,role) VALUES ('test_wIown','test_pI1','lead')`)
  })
  await prisma.$executeRawUnsafe(`INSERT INTO wine_vintages (id,product_id,year,status) VALUES
    ('test_vI1','test_wI1',2015,'confirmed'), ('test_vIfree','test_wI1',2016,'confirmed'), ('test_vIown','test_wIown',2017,'provisional')`)

  console.log('\n24a. TRUNCATE is refused on the six journalled tables (it would bypass the journal)')
  for (const t of ['producers', 'wine_products', 'wine_vintages', 'product_producers', 'product_eans', 'catalog_review_items']) {
    await rejects(`TRUNCATE ${t} CASCADE`, `TRUNCATE ${t} CASCADE`, 'would bypass the catalogue change journal')
  }
  await rejects('TRUNCATE catalog_purged', 'TRUNCATE catalog_purged', 'append-only')
  await rejects('TRUNCATE catalog_feed', 'TRUNCATE catalog_feed', 'append-only')
  await rejects('DELETE FROM catalog_feed', 'DELETE FROM catalog_feed WHERE n = (SELECT max(n) FROM catalog_feed)', 'append-only')
  await rejects('UPDATE catalog_feed', `UPDATE catalog_feed SET op = 'update' WHERE n = (SELECT max(n) FROM catalog_feed)`, 'append-only')
  await rejects('DELETE FROM catalog_purged', `DELETE FROM catalog_purged WHERE entity_id LIKE 'test_%'`, 'append-only')
  for (const t of ['catalog_import_sessions', 'catalog_import_batches', 'catalog_import_reserved_ids']) {
    await rejects(`TRUNCATE ${t} CASCADE`, `TRUNCATE ${t} CASCADE`, 'append-only')
  }

  console.log('\n24b. A key never changes; a scope never changes; a year moves only between shared wines')
  // Each guard on an UNREFERENCED row (test_pIfree, test_vIfree, a product with no year): a
  // foreign key can't refuse first and mask a missing guard.
  await rejects('a producer id change', `UPDATE producers SET id='test_pIfree2' WHERE id='test_pIfree'`, 'a catalogue id never changes')
  await rejects('a year id change', `UPDATE wine_vintages SET id='test_vIfree2' WHERE id='test_vIfree'`, 'a catalogue id never changes')
  await rejects('a wine id change (ON UPDATE of its lead row is NO ACTION: the guard fires first)',
    `UPDATE wine_products SET id='test_wI2b' WHERE id='test_wI2'`, 'a catalogue id never changes')
  // created_at is on the pull but journals nothing: it never changes.
  for (const [t, i] of [['producers', 'test_pIfree'], ['wine_products', 'test_wI2'], ['wine_vintages', 'test_vIfree']]) {
    await rejects(`a ${t} creation time changed`, `UPDATE ${t} SET created_at = created_at - interval '1 day' WHERE id='${i}'`, "creation time never changes")
  }
  await rejects('shared to owned', `UPDATE wine_products SET scope='owned' WHERE id='test_wI2'`, "a wine's scope never changes")
  await rejects('owned to shared', `UPDATE wine_products SET scope='shared' WHERE id='test_wIown'`, "a wine's scope never changes")
  await rejects('a year moved to an owned wine', `UPDATE wine_vintages SET product_id='test_wIown' WHERE id='test_vIfree'`, 'a year moves only between shared wines')
  await rejects('a year moved off an owned wine', `UPDATE wine_vintages SET product_id='test_wI2' WHERE id='test_vIown'`, 'a year moves only between shared wines')
  await accepts('a year moved between shared wines', `UPDATE wine_vintages SET product_id='test_wI2' WHERE id='test_vIfree'`)
  // The two year keys cascade the move (20261201090400): the bottle and the save that name
  // the year follow it in the same statement; deleting a named year still fails (NO ACTION).
  await prisma.$executeRawUnsafe(`INSERT INTO wines (id,name,category,product_id,vintage_id) VALUES ('test_wineI','I bottle','wine','test_wI1','test_vI1')`)
  await prisma.$executeRawUnsafe(`INSERT INTO bookmarks (user_id,product_id,vintage_id) VALUES (900980,'test_wI1','test_vI1')`)
  await accepts('a named year moved', `UPDATE wine_vintages SET product_id='test_wI2' WHERE id='test_vI1'`)
  const moved = await one(`SELECT (SELECT product_id FROM wines WHERE id='test_wineI') AS w,
    (SELECT product_id FROM bookmarks WHERE user_id=900980 AND vintage_id='test_vI1') AS b`)
  ok(moved?.w === 'test_wI2' && moved.b === 'test_wI2', `🔒 the bottle and the save follow the moved year (ON UPDATE CASCADE) (${JSON.stringify(moved)})`)
  await rejects('a named year deleted', `DELETE FROM wine_vintages WHERE id='test_vI1'`, '_vintage_id_product_id_fkey')
  await prisma.$executeRawUnsafe(`UPDATE wine_vintages SET product_id='test_wI1' WHERE id='test_vI1'`)
  await prisma.$executeRawUnsafe(`DELETE FROM bookmarks WHERE user_id=900980`)
  await prisma.$executeRawUnsafe(`DELETE FROM wines WHERE id='test_wineI'`)
  // Nothing private to one user is ever exported (contract § 7.3): a shared wine or year never
  // points at a private one; a private one may point at a shared one (it is never exported).
  await rejects('a shared wine merged into an owned one', `UPDATE wine_products SET status='linked', links_to='test_wIown' WHERE id='test_wI2'`, 'a shared wine never points at a private one')
  await rejects('a shared year merged into a year of an owned wine', `UPDATE wine_vintages SET status='linked', links_to='test_vIown' WHERE id='test_vIfree'`, 'a shared year never points at a private one')
  await rejects('a shared wine INSERTED pointing at an owned one',
    `INSERT INTO wine_products (id,name,scope,status,links_to) VALUES ('test_wIbad','I Bad','shared','linked','test_wIown')`, 'a shared wine never points at a private one')
  await accepts('an owned wine merged into a shared one', `UPDATE wine_products SET status='linked', links_to='test_wI2' WHERE id='test_wIown'`)
  await prisma.$executeRawUnsafe(`UPDATE wine_products SET status='provisional', links_to=NULL WHERE id='test_wIown'`)

  console.log('\n24c. updated_at moves only with an exported field')
  const stamp = async (t, id) => (await one(`SELECT updated_at::text AS u FROM ${t} WHERE id='${id}'`))?.u
  const cases = [
    ['producers', 'test_pI2', `added_by = 900980, curated_by = 900981`, `website = 'https://i-two.example'`],
    ['wine_products', 'test_wI1', `added_by = 900980, curated_by = 900981`, `vinification = 'Steel'`],
    ['wine_vintages', 'test_vI1', `added_by = 900980, curated_by = 900981`, `grapes = '{Riesling}', grapes_override = true`],
  ]
  for (const [t, id, bookkeeping, exported] of cases) {
    const before = await stamp(t, id)
    await prisma.$executeRawUnsafe(`UPDATE ${t} SET ${bookkeeping} WHERE id='${id}'`)
    const afterBk = await stamp(t, id)
    await prisma.$executeRawUnsafe(`UPDATE ${t} SET updated_at = '2001-01-01T00:00:00Z' WHERE id='${id}'`)
    const afterHand = await stamp(t, id)
    await prisma.$executeRawUnsafe(`UPDATE ${t} SET ${exported} WHERE id='${id}'`)
    const afterEx = await stamp(t, id)
    ok(before && afterBk === before && afterHand === before && afterEx && afterEx > before,
      `${t}: a bookkeeping update and a hand-set updated_at keep it; an exported change moves it (${[before, afterBk, afterHand, afterEx].join(' / ')})`)
  }
  const locked = await q(`SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'curator_locked'`)
  ok(Array.isArray(locked) && locked[0].n === 0, 'curator_locked is gone from every table (20261201090500)')
  const fns = await q(`SELECT count(*)::int AS n FROM pg_proc WHERE proname = 'catalog_touch_updated_at'`)
  ok(Array.isArray(fns) && fns[0].n === 0, 'the old catalog_touch_updated_at is gone (every update stamped it)')

  console.log('\n24d. Alcohol reports: the resolution, and the guard (open, close once, never rewritten)')
  const rid = async () => (await one(`SELECT id FROM catalog_review_items WHERE entity_id='test_vI1' AND reason='user-abv' AND resolved_at IS NULL`))?.id
  await rejects('an alcohol report inserted closed', `INSERT INTO catalog_review_items (entity_type,entity_id,reason,abv,reported_by,resolved_at,resolution)
    VALUES ('vintage','test_vI1','user-abv',12.5,900980,now(),'staff')`, 'an alcohol report starts open')
  await rejects('an alcohol report inserted with a note', `INSERT INTO catalog_review_items (entity_type,entity_id,reason,abv,reported_by,note)
    VALUES ('vintage','test_vI1','user-abv',12.5,900980,'x')`, 'an alcohol report starts open')
  await accepts('an alcohol report inserted open', `INSERT INTO catalog_review_items (entity_type,entity_id,reason,abv,reported_by)
    VALUES ('vintage','test_vI1','user-abv',12.5,900980)`)
  const r1 = await rid()
  await rejects('its value changed', `UPDATE catalog_review_items SET abv = 13 WHERE id=${r1}`, 'never change')
  await rejects('its year changed', `UPDATE catalog_review_items SET entity_id = 'test_vIfree' WHERE id=${r1}`, 'never change')
  await rejects('its reason changed', `UPDATE catalog_review_items SET reason = 'user-mint', abv = NULL WHERE id=${r1}`, 'never change')
  await rejects('its creation time changed', `UPDATE catalog_review_items SET created_at = now() - interval '1 day' WHERE id=${r1}`, 'never change')
  await rejects('an open report given a note', `UPDATE catalog_review_items SET note = 'x' WHERE id=${r1}`, 'an open alcohol report has no note')
  await rejects('closed without a resolution', `UPDATE catalog_review_items SET resolved_at = now() WHERE id=${r1}`, 'catalog_review_items_resolution_pair_check')
  await rejects('a resolution on an open report', `UPDATE catalog_review_items SET resolution = 'staff' WHERE id=${r1}`, 'catalog_review_items_resolution_pair_check')
  await rejects('an unknown resolution', `UPDATE catalog_review_items SET resolved_at = now(), resolution = 'maybe' WHERE id=${r1}`, 'catalog_review_items_resolution_check')
  await accepts('closed with its resolution and a note', `UPDATE catalog_review_items SET resolved_at = now(), resolution = 'not-taken', note = 'label says 12' WHERE id=${r1}`)
  await rejects('a closed report reopened', `UPDATE catalog_review_items SET resolved_at = NULL, resolution = NULL, note = NULL WHERE id=${r1}`, 'a closed alcohol report never changes')
  await rejects('a closed report re-closed (another time)', `UPDATE catalog_review_items SET resolved_at = now() - interval '1 hour' WHERE id=${r1}`, 'a closed alcohol report never changes')
  await rejects('a closed report given another resolution', `UPDATE catalog_review_items SET resolution = 'staff' WHERE id=${r1}`, 'a closed alcohol report never changes')
  await rejects('a closed report given another note', `UPDATE catalog_review_items SET note = 'y' WHERE id=${r1}`, 'a closed alcohol report never changes')
  await accepts('a closed report\'s resolver can still be set (by hand)', `UPDATE catalog_review_items SET resolved_by = 900981 WHERE id=${r1}`)
  await accepts('…and its reporter and resolver deleted (SET NULL passes the guard)', `DELETE FROM users WHERE id IN (900980, 900981)`)
  const kept = await one(`SELECT reported_by, resolved_by, resolution, note FROM catalog_review_items WHERE id=${r1}`)
  ok(kept?.reported_by === null && kept.resolved_by === null && kept.resolution === 'not-taken' && kept.note === 'label says 12',
    `…the report stays, closed, value-free of people (${JSON.stringify(kept)})`)
  await accepts('another reason is not guarded (a user-mint item inserted resolved, with its resolution)',
    `INSERT INTO catalog_review_items (entity_type,entity_id,reason,resolved_at,resolution) VALUES ('vintage','test_vI1','user-mint',now(),'staff')`)
  await prisma.$executeRawUnsafe(`INSERT INTO catalog_review_items (entity_type,entity_id,reason,abv) VALUES ('vintage','test_vIfree','user-abv',11)`)
  await prisma.$executeRawUnsafe(`UPDATE wine_vintages SET abv = 11.5 WHERE id='test_vIfree'`)
  const settled = await one(`SELECT resolution, resolved_by FROM catalog_review_items WHERE entity_id='test_vIfree' AND reason='user-abv'`)
  ok(settled?.resolution === 'value-set' && settled.resolved_by === null, `the settle trigger closes with 'value-set' (${JSON.stringify(settled)})`)

  await rejects('an alcohol report on a year private to one user', `INSERT INTO catalog_review_items (entity_type,entity_id,reason,abv) VALUES ('vintage','test_vIown','user-abv',11)`, 'an alcohol report is on a shared year')
  await rejects('an alcohol report on no year at all', `INSERT INTO catalog_review_items (entity_type,entity_id,reason,abv) VALUES ('vintage','test_vNone','user-abv',11)`, 'an alcohol report is on a shared year')

  console.log('\n24e. The audit actor: kinds, the import trio, retire and unretire')
  const audit = (cols, vals) => `INSERT INTO catalog_audit (entity_type,entity_id,action${cols}) VALUES ('producer','test_pI2'${vals})`
  await rejects('an unknown actor kind', audit(',actor_kind', ",'confirm','robot'"), 'catalog_audit_actor_kind_check')
  await rejects('an import row without its batch position', audit(',actor_kind,import_session,import_batch', ",'confirm','import','s1',1"), 'catalog_audit_import_check')
  await rejects('import fields on a non-import row', audit(',actor_kind,import_session,import_batch,import_pos', ",'confirm','staff','s1',1,0"), 'catalog_audit_import_check')
  await rejects('ONE import field on a non-import row', audit(',actor_kind,import_pos', ",'confirm','staff',0"), 'catalog_audit_import_check')
  await rejects('ONE import field on a row with no actor kind', audit(',import_session', ",'confirm','s1'"), 'catalog_audit_import_check')
  await rejects('import fields on a row with no actor kind (NULL-safe)', audit(',import_session,import_batch,import_pos', ",'confirm','s1',1,0"), 'catalog_audit_import_check')
  await accepts('an import row with session, batch and position', audit(',actor_kind,import_session,import_batch,import_pos', ",'confirm','import','s1',1,0"))
  await accepts('a row from before (no actor kind, no import fields)', audit('', ",'confirm'"))
  await accepts('retire', audit(',actor_kind', ",'retire','staff'"))
  await accepts('unretire', audit(',actor_kind', ",'unretire','system'"))

  console.log('\n24f. The import records: id format, state and close agree, one real session open, never deleted')
  const run = `test.${Date.now().toString(36)}`
  const sess = (id, dry, extra = '') => `INSERT INTO catalog_import_sessions (id,dry_run,large,expected,open_sha,key_id,pin_contract,pin_fold,pin_fingerprint,pin_generation${extra ? ',' + extra.split('|')[0] : ''})
    VALUES ('${id}',${dry},false,'{}','${'a'.repeat(64)}','k1','v1','fold1:x','sf1:x','gen1:x'${extra ? ',' + extra.split('|')[1] : ''})`
  await rejects('a session without its generation pin', `INSERT INTO catalog_import_sessions (id,dry_run,large,expected,open_sha,key_id,pin_contract,pin_fold,pin_fingerprint)
    VALUES ('${run}.g',true,false,'{}','${'a'.repeat(64)}','k1','v1','fold1:x','sf1:x')`, 'pin_generation')
  await rejects('a session id with a slash', sess(`${run}/x`, true), 'catalog_import_sessions_id_check')
  await rejects('an empty session id', sess('', true), 'catalog_import_sessions_id_check')
  await rejects('closed without its close fields', sess(`${run}.c`, true, `state|'closed'`), 'catalog_import_sessions_close_check')
  await rejects('an expiry with a close sha', sess(`${run}.e`, true, `state,close_action,closed_at,close_sha|'abandoned','expiry',now(),'${'b'.repeat(64)}'`), 'catalog_import_sessions_close_check')
  await rejects('closed with NO close action (NULL must not pass)', sess(`${run}.n`, true, `state,closed_at,close_sha,result|'closed',now(),'${'b'.repeat(64)}','{}'`), 'catalog_import_sessions_close_check')
  await rejects('a finalize without its stored answer', sess(`${run}.f`, true, `state,close_action,closed_at,close_sha|'closed','finalize',now(),'${'b'.repeat(64)}'`), 'catalog_import_sessions_result_check')
  await rejects('an expiry whose answer is not an object', sess(`${run}.x`, true, `state,close_action,closed_at,result|'abandoned','expiry',now(),'[]'`), 'catalog_import_sessions_result_check')
  await accepts('a dry-run session', sess(`${run}.d1`, true))
  await accepts('a second dry-run session while one is open', sess(`${run}.d2`, true))
  let second = null
  try {
    await prisma.$transaction(async tx => {
      await tx.$executeRawUnsafe(sess(`${run}.r1`, false))
      try { await tx.$executeRawUnsafe(sess(`${run}.r2`, false)); second = 'accepted' } catch (e) { second = String(e.message).includes('catalog_import_sessions_one_open_real') ? 'refused' : String(e.message).split('\n').pop() }
      throw new Error('rollback')
    })
  } catch { /* rolled back on purpose */ }
  ok(second === 'refused', `a second REAL session while one is open is refused by the partial unique (${second})`)
  await rejects('a batch numbered 0', `INSERT INTO catalog_import_batches (session_id,n,body_sha,outcome,rows_total,op_counts,ack_expires_at)
    VALUES ('${run}.d1',0,'${'c'.repeat(64)}','dry-run-ok',0,'{}',now())`, 'catalog_import_batches_n_check')
  await rejects('a batch of an unknown session', `INSERT INTO catalog_import_batches (session_id,n,body_sha,outcome,rows_total,op_counts,ack_expires_at)
    VALUES ('${run}.none',1,'${'c'.repeat(64)}','dry-run-ok',0,'{}',now())`, 'catalog_import_batches_session_id_fkey')
  await accepts('a sealed batch', `INSERT INTO catalog_import_batches (session_id,n,body_sha,outcome,rows_total,op_counts,ack_expires_at)
    VALUES ('${run}.d1',1,'${'c'.repeat(64)}','dry-run-ok',0,'{}',now())`)
  await accepts('an expired ACK body NULLed (the slot stays)', `UPDATE catalog_import_batches SET ack = NULL WHERE session_id='${run}.d1'`)
  await rejects('a batch deleted', `DELETE FROM catalog_import_batches WHERE session_id='${run}.d1'`, 'append-only')
  await rejects('a session deleted', `DELETE FROM catalog_import_sessions WHERE id='${run}.d2'`, 'append-only')
  await accepts('a reserved id', `INSERT INTO catalog_import_reserved_ids (id,reason) VALUES ('${run}.res','restore drill')`)
  await rejects('a reserved id deleted', `DELETE FROM catalog_import_reserved_ids WHERE id='${run}.res'`, 'append-only')
  for (const id of [`${run}.d1`, `${run}.d2`]) {
    await prisma.$executeRawUnsafe(`UPDATE catalog_import_sessions SET state='abandoned', close_action='expiry', closed_at=now(), result='{}' WHERE id='${id}'`)
  }

  console.log('\n24g. The generation (amendment A1): one row, never deleted, a random token changed only by the bump, which waits on the gate')
  await rejects('a second generation row', `INSERT INTO catalog_generation (one,token,reason) VALUES (false,'${'0'.repeat(32)}','x')`, 'catalog_generation_one_check')
  await rejects('the generation row deleted', 'DELETE FROM catalog_generation', 'append-only')
  await rejects('the generation truncated', 'TRUNCATE catalog_generation', 'append-only')
  await rejects('a token that is not 32 hex digits', `UPDATE catalog_generation SET token = '${'Z'.repeat(32)}'`, 'catalog_generation_token_check')
  await rejects('a bump without a reason', `SELECT catalog_generation_bump('  ')`, 'name the reason')
  const g0 = await one('SELECT token FROM catalog_generation')
  await accepts('a bump', `SELECT catalog_generation_bump('schema 24g drill')`)
  const g1 = await one(`SELECT token, reason, changed_at > now() - interval '1 minute' AS fresh FROM catalog_generation`)
  ok(g1.token !== g0.token && /^[0-9a-f]{32}$/.test(g1.token) && g1.reason === 'schema 24g drill' && g1.fresh, 'the bump: a new random token, its reason and time recorded')
  // Admission, then the gate EXCLUSIVE (a batch's order): every import request in flight commits
  // before it, and an app transaction holding the gate shared makes it wait too.
  for (const [lock, who] of [['pg_try_advisory_xact_lock(1986224500, 2)', 'an import request holds admission'], ['pg_advisory_xact_lock_shared(1986224500, 1)', 'an app transaction holds the gate shared']]) {
    let r = null
    await prisma.$transaction(async held => {
      await held.$executeRawUnsafe(`SELECT ${lock}`)
      try {
        await prisma.$transaction(async tx => {
          await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '300ms'`)
          await tx.$executeRawUnsafe(`SELECT catalog_generation_bump('waits')`)
        })
        r = 'went through'
      } catch (e) { r = /lock timeout|55P03/.test(String(e.message)) ? 'waited' : String(e.message).split('\n').pop() }
    }, { timeout: 10_000 })
    ok(r === 'waited', `while ${who}, the bump waits (${r})`)
  }
}
