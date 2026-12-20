// Node-runtime-only instrumentation. Split out from instrumentation.ts (which
// is analyzed for BOTH the Node and Edge runtimes) so the Node-only imports it
// pulls in — lib/geoData.ts → node:fs / node:path / node:child_process — are
// never traced into the Edge bundle. Without this split the build fails with
// `UnhandledSchemeError: Reading from "node:fs"`, because webpack bundles a
// dynamically-imported module for every runtime instrumentation runs in,
// regardless of the runtime guard. instrumentation.ts only imports THIS file
// inside its `NEXT_RUNTIME === 'nodejs'` branch, so webpack keeps it Node-only.
//
// See https://nextjs.org/docs/app/api-reference/file-conventions/instrumentation
// (conditional-import-by-runtime pattern).
import { ensureGeoData } from '@/lib/geoData'
import { scheduleNativeSessionPrune } from '@/lib/nativeSessionPrune'
import { apiKeys } from '@/lib/catalogApi/auth'
import { pullLimitPerMinute } from '@/lib/catalogApi/pull'

export async function register() {
  // CATALOG_API_KEYS validated at boot: a bad value is logged and the catalogue API runs
  // with NO keys (every route 401), never a crash of the app (lib/catalogApi/auth.ts).
  const keys = apiKeys()
  if (keys.error) console.error(`[catalog-api] CATALOG_API_KEYS ignored, the catalogue API answers 401: ${keys.error}`)
  const pull = pullLimitPerMinute()
  if (pull.error) console.error(`[catalog-api] CATALOG_PULL_LIMIT_PER_MINUTE ignored, the pull keeps ${pull.max} a minute per key: ${pull.error}`)
  await ensureGeoData()
  scheduleNativeSessionPrune()
}
