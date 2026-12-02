#!/usr/bin/env node
// ── check-schema.yml group gate ─────────────────────────────────────────────
//
// check-schema.yml runs its suites as a matrix of groups: every suite step
// carries `if: matrix.group == '<group>'`. A misspelt group is valid YAML and
// valid Actions syntax, so the step is skipped in EVERY group and the `check`
// job stays green: a suite that silently never runs. This gate fails instead.
//
// WHAT IT CHECKS, on the `suites` job:
//   - every step is either a SETUP step (the list below, run in every group)
//     or has exactly `if: matrix.group == '<group>'` for a group of the matrix
//     (nothing else in the condition: `&& github.event_name == 'push'` would
//     drop the suite from every PR);
//   - no step may `continue-on-error` (a failing suite would leave its group green);
//   - every group has at least one suite step;
//   - the ORDER PINS: a step that needs another step's output shares its group
//     and runs after it (the built server's suites after the build);
//   - the `check` job still gates on the matrix (`needs: suites`, `always()`,
//     its test of `needs.suites.result`).
//
// Dependency-free (the root install has no YAML parser): it reads the file by
// its indentation, which actionlint and GitHub would reject if it changed.
// Usage: node scripts/check-ci-groups.mjs [workflow file]
import { readFileSync } from 'node:fs'

const file = process.argv[2] ?? '.github/workflows/check-schema.yml'
const SETUP = new Set([
  'actions/checkout@v7', 'CI groups are well-formed', 'actions/setup-node@v7', 'Runner image',
  'Restore node_modules', 'npm ci', 'Save node_modules', 'Generate the Prisma client',
  'Create the integration-test database', 'Apply the full migration chain',
])
// [step that writes, steps that read it]: matched on the `run:` command.
const ORDER = [['npm run build', ['usernames-web.mts', 'moment-link-web.mts', 'catalog-import-sender.mts']]]

const lines = readFileSync(file, 'utf8').split('\n')
const fails = []
const jobBlock = name => {
  const start = lines.indexOf(`  ${name}:`)
  if (start < 0) return null
  const end = lines.findIndex((l, i) => i > start && /^ {2}[a-z]/.test(l))
  return lines.slice(start, end < 0 ? lines.length : end)
}
const suites = jobBlock('suites')
if (!suites) { console.error(`✗ ${file}: no \`suites\` job`); process.exit(1) }
const groups = (suites.map(l => /^ {8}group: \[(.*)\]$/.exec(l)).find(Boolean)?.[1] ?? '').split(',').map(g => g.trim()).filter(Boolean)
if (!groups.length || new Set(groups).size !== groups.length) fails.push(`the matrix groups are missing or repeated: [${groups}]`)

// Each step: its top-level keys (the first line of each) and its whole text (a `run: |` block included).
const steps = []
let inSteps = false
for (const l of suites) {
  if (/^ {4}steps:$/.test(l)) { inSteps = true; continue }
  if (/^ {4}[a-z]/.test(l)) { inSteps = false; continue }
  if (!inSteps) continue
  if (/^ {6}- /.test(l)) steps.push({ keys: {}, text: [] })
  if (!steps.length) continue
  if (!/^\s*#/.test(l)) steps.at(-1).text.push(l)
  const kv = /^(?: {6}- | {8})([a-z-]+): ?(.*)$/.exec(l)
  if (kv) steps.at(-1).keys[kv[1]] ??= kv[2]
}
for (const s of steps) {
  s.text = s.text.join('\n')
  s.label = s.keys.name ?? s.keys.uses ?? s.keys.run
  const cond = s.keys.if ?? ''
  const named = [...cond.matchAll(/matrix\.group == '([^']*)'/g)].map(m => m[1])
  if ((cond.match(/matrix\.group/g) ?? []).length !== named.length) fails.push(`${s.label}: spell the group as matrix.group == '<group>' (${cond})`)
  for (const g of named) if (!groups.includes(g)) fails.push(`${s.label}: no group '${g}' in the matrix [${groups}]`)
  if (named.length > 1) fails.push(`${s.label}: names ${named.length} groups; a suite step runs in exactly one`)
  s.group = named[0]
  if (s.group && !SETUP.has(s.label) && cond !== `matrix.group == '${s.group}'`) fails.push(`${s.label}: a suite step's condition is exactly matrix.group == '${s.group}', nothing more (${cond})`)
  if (!s.group && !SETUP.has(s.label)) fails.push(`${s.label}: names no group (it would run in all ${groups.length}); add if: matrix.group == '<group>', or list it as a setup step in scripts/check-ci-groups.mjs`)
}
for (const g of groups) if (!steps.some(s => s.group === g && !SETUP.has(s.label))) fails.push(`group '${g}' has no suite step`)
for (const l of suites) if (/^\s+(- )?continue-on-error:/.test(l)) fails.push(`continue-on-error in the suites job: a failing suite would leave its group green (${l.trim()})`)

for (const [writer, readers] of ORDER) {
  const w = steps.findIndex(s => s.text.includes(writer))
  if (w < 0) { fails.push(`order pin: no step runs \`${writer}\``); continue }
  for (const r of readers) {
    const i = steps.findIndex(s => s.text.includes(r))
    if (i < 0) fails.push(`order pin: no step runs ${r}`)
    else if (steps[i].group !== steps[w].group || i < w) fails.push(`${steps[i].label} (group '${steps[i].group}') reads what \`${writer}\` makes: it must run after it, in its group ('${steps[w].group}')`)
  }
}

const check = jobBlock('check')
const checkHas = re => check?.some(l => re.test(l))
if (![/^ {4}needs: suites$/, /^ {4}if: always\(\)$/, /^ {10}RESULT: \$\{\{ needs\.suites\.result \}\}$/, /^ {10}test "\$RESULT" = success$/].every(checkHas))
  fails.push('the `check` job must keep `needs: suites`, `if: always()` and its test that needs.suites.result is success')

if (fails.length) { console.error(`✗ ${file}:\n  ${fails.join('\n  ')}`); process.exit(1) }
const counts = groups.map(g => `${g} ${steps.filter(s => s.group === g && !SETUP.has(s.label)).length}`).join(', ')
console.log(`✓ ${file}: ${steps.length} steps, every suite step in one group (${counts}), order pins hold`)
