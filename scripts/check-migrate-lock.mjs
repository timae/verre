// The image's /migrate tooling installs from its OWN manifest and lock
// (deploy/migrate/, docs/dev/deployment.md § The image): the Prisma CLI for
// the deploy job and the `db execute` crons, dotenv for prisma.config.ts, the S3
// client for the geo refresh. That lock must never resolve a package the app's
// own lock doesn't: a separate resolution could pick other transitives than the
// ones CI tested.
//
//   node scripts/check-migrate-lock.mjs           check (CI, no install needed)
//   node scripts/check-migrate-lock.mjs --write   derive the slim manifest's versions and its lock from the root lock
//
// The check fails unless every package in the slim lock sits at the SAME path in
// the root lock with the same name, version and integrity (so the tree is the
// one the root install resolved), none is marked dev (`npm ci --omit=dev` would
// skip it), the slim manifest pins exactly the root lock's top-level version of
// each dependency and carries every root override that names a package in its
// tree, and the lock's root entry matches the manifest. It runs its own negative
// control first.
import { readFileSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'

const ROOT = join(import.meta.dirname, '..')
const DIR = join(ROOT, 'deploy/migrate')
const read = p => JSON.parse(readFileSync(p, 'utf8'))
const nameOf = (path, entry) => entry.name ?? path.slice(path.lastIndexOf('node_modules/') + 'node_modules/'.length)

const sorted = o => JSON.stringify(Object.entries(o ?? {}).sort(([a], [b]) => a.localeCompare(b)))
// An override's key is a package name, optionally with a version range after it.
const overrideName = key => key.match(/^(@[^/@]+\/[^@]+|[^@]+)/)?.[1]

function check({ lock: rootLock, overrides }, manifest, slimLock) {
  const errors = []
  for (const [dep, version] of Object.entries(manifest.dependencies)) {
    const top = rootLock.packages[`node_modules/${dep}`]?.version
    if (version !== top) errors.push(`deploy/migrate/package.json pins ${dep}@${version}, the root lock installs ${top ?? 'nothing'}`)
  }
  const head = slimLock.packages['']
  if (sorted(head?.dependencies) !== sorted(manifest.dependencies)) errors.push('the slim lock is stale: its root entry does not match deploy/migrate/package.json')
  const names = new Set()
  for (const [path, e] of Object.entries(slimLock.packages)) {
    if (path === '') continue
    if (!path.startsWith('node_modules/') || e.link) { errors.push(`unexpected entry ${path} (a workspace or link)`); continue }
    if (!e.integrity) { errors.push(`${path} has no integrity`); continue }
    if (e.dev) errors.push(`${path} is marked dev: \`npm ci --omit=dev\` would skip it`)
    names.add(nameOf(path, e))
    const r = rootLock.packages[path]
    if (!r || r.link || nameOf(path, r) !== nameOf(path, e) || r.version !== e.version || r.integrity !== e.integrity) errors.push(`${path} (${nameOf(path, e)}@${e.version}) is not at the same path in the root lock with the same version and integrity`)
  }
  for (const [key, value] of Object.entries(overrides ?? {})) {
    if (names.has(overrideName(key)) && JSON.stringify(manifest.overrides?.[key]) !== JSON.stringify(value)) errors.push(`the root override "${key}" applies to /migrate's tree: copy it into deploy/migrate/package.json "overrides", then --write`)
  }
  return errors
}

function derive() {
  const rootLock = read(join(ROOT, 'package-lock.json'))
  const manifest = read(join(DIR, 'package.json'))
  for (const dep of Object.keys(manifest.dependencies)) {
    const top = rootLock.packages[`node_modules/${dep}`]?.version
    if (!top) throw new Error(`the root lock installs no ${dep}`)
    manifest.dependencies[dep] = top
  }
  writeFileSync(join(DIR, 'package.json'), JSON.stringify(manifest, null, 2) + '\n')
  // The root lock as the starting point, minus the workspaces and their links,
  // so npm keeps every version it can and only prunes.
  const packages = { '': { name: manifest.name, version: manifest.version, dependencies: manifest.dependencies } }
  for (const [path, e] of Object.entries(rootLock.packages)) if (path.startsWith('node_modules/') && !e.link) packages[path] = e
  writeFileSync(join(DIR, 'package-lock.json'), JSON.stringify({ ...rootLock, name: manifest.name, version: manifest.version, packages }, null, 2) + '\n')
  const npm = spawnSync('npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: DIR, stdio: 'inherit' })
  if (npm.status !== 0) throw new Error(`npm install --package-lock-only exited ${npm.status}`)
}

// Negative control: each failure class must be caught on a mutated copy.
function selfTest(root, manifest, slimLock) {
  const clone = () => structuredClone(slimLock)
  const some = Object.keys(slimLock.packages).find(p => p.startsWith('node_modules/'))
  const cases = {
    'changed integrity': () => { const l = clone(); l.packages[some].integrity = 'sha512-x'; return [manifest, l] },
    'changed version': () => { const l = clone(); l.packages[some].version = '0.0.0-x'; return [manifest, l] },
    'package missing from the root lock': () => { const l = clone(); l.packages['node_modules/not-in-root-x'] = { version: '1.0.0', integrity: 'sha512-y' }; return [manifest, l] },
    'workspace entry': () => { const l = clone(); l.packages['apps/x'] = { version: '1.0.0' }; return [manifest, l] },
    'manifest pin off the root lock': () => { const m = structuredClone(manifest); m.dependencies.prisma = '0.0.1'; return [m, slimLock] },
    'stale lock head': () => { const l = clone(); l.packages[''].dependencies = {}; return [manifest, l] },
    'package at another path': () => { const l = clone(); l.packages[`node_modules/x-moved/${some}`] = l.packages[some]; return [manifest, l] },
    'dev flag': () => { const l = clone(); l.packages[some].dev = true; return [manifest, l] },
  }
  for (const [label, make] of Object.entries(cases)) {
    if (check(root, ...make()).length === 0) throw new Error(`negative control: "${label}" was not caught`)
  }
  const overridden = { ...root, overrides: { ...root.overrides, [nameOf(some, slimLock.packages[some])]: '0.0.1' } }
  if (check(overridden, manifest, slimLock).length === 0) throw new Error('negative control: "root override not carried" was not caught')
  if (check(root, manifest, slimLock).length !== 0) return
  const reordered = structuredClone(manifest)
  reordered.dependencies = Object.fromEntries(Object.entries(manifest.dependencies).reverse())
  if (check(root, reordered, slimLock).length !== 0) throw new Error('negative control: a reordered manifest was refused')
}

if (process.argv.includes('--write')) derive()
// Overrides live in the root manifest; the lock doesn't record them.
const root = { lock: read(join(ROOT, 'package-lock.json')), overrides: read(join(ROOT, 'package.json')).overrides }
const manifest = read(join(DIR, 'package.json'))
const slimLock = read(join(DIR, 'package-lock.json'))
selfTest(root, manifest, slimLock)
const errors = check(root, manifest, slimLock)
if (errors.length) {
  console.error(errors.map(e => `✗ ${e}`).join('\n'))
  console.error('\nRe-derive it: node scripts/check-migrate-lock.mjs --write (docs/dev/deployment.md § The image)')
  process.exit(1)
}
console.log(`✓ deploy/migrate lock: ${Object.keys(slimLock.packages).length - 1} packages, each at the same path in the root lock with the same version and integrity`)
