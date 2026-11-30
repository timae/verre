#!/usr/bin/env node
// CI gate: the POST-READ census (You profile, step 4). Every read of another
// user's posts must go through the post gate (`canViewPosts` /
// `resolveProfileViewer().sees.posts` / `viewerCanSeePosts`,
// lib/profileVisibility.ts): profile tier + Check-Ins Visible To, and the
// place rule (`postPlace`). A read path that skips it leaks a post. This
// gate makes a NEW read path visible: every line that reads feed_items /
// feed_item_likes / feed_item_tags in app/ + lib/ must sit in a file on the
// allow-list below, and each file's count is PINNED, so a new read in an
// already-listed file fails too. Adding or raising an entry is a privacy
// review: name the gate the read goes through.
//
// It matches READS only (writes are not a leak; `DELETE FROM feed_items` is
// skipped, like check-identity-writes.mjs matches writes only):
//  - Prisma:   `feedItem|feedItemLike|feedItemTag . find*|count|aggregate|groupBy`
//  - raw SQL:  `FROM|JOIN [public.]feed_items|feed_item_likes|feed_item_tags`
//  - relation: `feedItems|feedItem|feedItemLikes|feedItemTags: { | true`
//    (an include / select / _count reaching posts through another model)
//
// ⚠️ BLIND SPOT (a grep gate, not a type system): post CONTENT also lives in
// `ratings` / `rating_images` (scores, notes, photos), cravings in
// `bookmarks`, memberships in `session_members`, the per-post choices in
// `moment_privacy` (Only Inside This Moment) and `feed_items.hidden_from_feed`
// (Hide from Feed: a column of a matched table, but a read that forgets it
// keeps the same count); none of those tables is matched (they have many legitimate own-only / in-session readers). Those are
// covered by the REQUIRED gate / tile-list parameters on the profile loaders
// (loadProfile / loadProfileHeaderExtras take the gate, resolveTilePhotos the
// shown tiles; no defaults) and by the leak matrix in
// scripts/tests/you-profile-integration.mts § 11. It pins COUNTS, not reads:
// swapping a gated read for an ungated one in a listed file keeps the count.
// Also evading it: a multi-line SQL `FROM` with the table on the next line, an
// aliased model (`const t = prisma.feedItem; t.findMany()`), a dynamic table
// name. Keep reads in the literal forms so the gate sees them.
//
// Run: node scripts/check-post-reads.mjs   (exits 1 on any violation)

import { execSync } from 'node:child_process'
import { readFileSync, existsSync } from 'node:fs'

// file → [pinned read count, the gate those reads go through]
const ALLOWED = {
  'app/api/feed/route.ts': [4, 'the feed: networkAuthors (canViewPosts) / ?user= gate.sees.posts; the page BY THE IDS of lib/postPrivacy.ts pagePostIds (every per-post exclusion before the LIMIT); likes of the gated page'],
  'lib/profileLoad.ts': [4, 'the web profile posts: only when gate.sees.posts, BY THE IDS of pagePostIds (per-post exclusions before the limit); likes of those posts'],
  'app/api/feed-items/[id]/like/route.ts': [4, 'like POST viewerCanSeePost / DELETE the D11 rule + postShownTo; the count only after the gate'],
  'app/api/feed-items/[id]/crave/route.ts': [1, 'crave from a post: the post read, then viewerCanSeePost before anything else (404)'],
  'app/api/me/bookmarks/route.ts': [1, 'Saved (own data): the post a craving was saved from, only to ask viewerCanSeePosts (its author) + postShownSql (the post) whether its photo and purchase link still show (never on the wire)'],
  'app/api/checkins/route.ts': [3, 'had a sip source: viewerCanSeePost; its link re-read in the gated transaction through the same post: postShownSql + the follow (the preflight ran viewerCanSeePost); the replayed / created envelope: own only (fi.user_id = caller)'],
  'app/api/checkins/[id]/route.ts': [4, 'owner-only edit / delete lookups (wrong owner = 404), the edit\'s own re-read inside its transaction'],
  'lib/outsideView.ts': [1, 'hiddenSessionIds: moment ids only (no post content), for the gated feed / profile authors'],
  'lib/profileLists.ts': [5, 'the post ids of the list rows (and the one impression\'s date): impressions only when gate.sees.posts, the id only while postHiddenSql says shown; a craving\'s (its session or check-in post) only with gate.sees.posts (or your own), the same rule; the post a craving was saved from, only to ask viewerCanSeePosts (author) + postShownSql (post) whether its bottle shows (never on the wire)'],
  'lib/momentDefaults.ts': [2, 'the caller\'s OWN posts only (fi.user_id = caller, no other author): scopeSql (the moments you posted in, for the apply\'s scope of your choices) and previewDefault\'s count of your own check-ins whose Hide from Feed differs'],
  'lib/postPrivacy.ts': [5, 'the per-post rule itself: postShownTo (one post, for viewerCanSeePost), pagePostIds (ids + times only, every exclusion before the LIMIT, for gated authors), ownPostPrivacy (the caller\'s OWN post\'s current switch, fi.user_id = caller, before a show is charged, R10), setMomentChoiceByPost + showMomentChoiceByPost (the caller\'s own moment post as the write\'s source)'],
}

const PRISMA_READ = /\b(feedItem|feedItemLike|feedItemTag)\s*\.\s*(find\w*|count|aggregate|groupBy)\b/
const SQL_READ = /(?<!DELETE\s+)\b(FROM|JOIN)\s+("?public"?\.)?"?feed_item(s|_likes|_tags)\b/i
const RELATION_READ = /\b(feedItems?|feedItemLikes|feedItemTags)\s*:\s*(\{|true\b)/

const inScope = (f) => (f.startsWith('app/') || f.startsWith('lib/')) && /\.(ts|tsx|mts|mjs|js)$/.test(f)
const files = execSync('git ls-files', { encoding: 'utf8' }).split('\n').map((s) => s.trim()).filter(inScope)
if (files.length === 0) {
  console.error('check-post-reads: ERROR — 0 in-scope files. Run from the repo root.')
  process.exit(1)
}

const hits = new Map()
for (const file of files) {
  if (!existsSync(file)) continue
  readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
    if (/^\s*(\*|\/\*)/.test(line)) return // block-comment lines
    const code = line.replace(/\/\/.*$/, '') // line comments
    if (!PRISMA_READ.test(code) && !SQL_READ.test(code) && !RELATION_READ.test(code)) return
    if (!hits.has(file)) hits.set(file, [])
    hits.get(file).push(`${file}:${i + 1}  ${line.trim()}`)
  })
}

const problems = []
for (const [file, lines] of hits) {
  const pin = ALLOWED[file]
  if (!pin) problems.push(`${file}: ${lines.length} post read(s) in a file not on the allow-list`, ...lines.map((l) => `    ${l}`))
  else if (lines.length !== pin[0]) problems.push(`${file}: ${lines.length} post read(s), pinned at ${pin[0]} (${pin[1]})`, ...lines.map((l) => `    ${l}`))
}
for (const [file, [n]] of Object.entries(ALLOWED)) {
  if (!hits.has(file)) problems.push(`${file}: pinned at ${n} but has no post reads now: lower the pin (or remove the entry)`)
}

if (problems.length === 0) {
  console.log(`check-post-reads: OK — ${[...hits.values()].flat().length} post reads in ${hits.size} allow-listed files (${files.length} files scanned)`)
  process.exit(0)
}
console.error('check-post-reads: FAILED — a read of feed_items / feed_item_likes / feed_item_tags changed.')
console.error('Every post read must go through the post gate (lib/profileVisibility.ts: canViewPosts /')
console.error('gate.sees.posts / viewerCanSeePosts, and postPlace for the place line). If the new read is')
console.error('gated (or own-only), update its pin in scripts/check-post-reads.mjs with the gate it uses.\n')
for (const p of problems) console.error(`  ${p}`)
process.exit(1)
