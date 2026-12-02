# ── Verre v3 — Next.js 16 ─────────────────────────────────────
# Layer order is the build's speed (docs/dev/deployment.md § The image):
# what rarely changes first, so a source-only push reuses both installs and
# never re-exports or re-pushes them. The context is filtered by .dockerignore.
FROM node:24-alpine AS builder
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
# Turns off Turbopack's build cache (next.config.ts): nothing reads it here,
# and writing it costs time and build-cache space.
ENV VERRE_IMAGE_BUILD=1
# Copy the root manifests AND every workspace package manifest before `npm ci`
# so the install is workspace-aware and links node_modules/@verre/* . If the
# workspace manifest isn't present at install time, `npm ci` silently skips the
# symlink (exits 0) and the later `next build` fails with "Module not found:
# @verre/core". One COPY per workspace package: a `packages/*/package.json`
# glob can't preserve per-package dirs. When you add a second packages/*
# member, add its manifest COPY line here too.
COPY package*.json ./
COPY packages/core/package.json ./packages/core/
# npm's download cache (~200 MB) is removed in the same step: it would ride in
# the layer and crowd the build cache.
RUN npm ci --no-audit --no-fund && rm -rf /root/.npm
# The client generates into node_modules from the schema alone, so a source
# change doesn't re-run it.
COPY prisma.config.ts ./
COPY prisma/schema.prisma ./prisma/schema.prisma
RUN npx prisma generate
COPY . .
RUN npm run build && rm -rf .next/cache

FROM node:24-alpine AS runner
ENV NODE_ENV=production PORT=8080 HOSTNAME=0.0.0.0

# Migration tooling at /migrate, from its OWN manifest and lock (deploy/migrate/,
# derived from the root lock and checked by scripts/check-migrate-lock.mjs):
# the Prisma CLI for the deploy job and the `db execute` crons, dotenv for
# prisma.config.ts, the S3 client for the geo refresh. Installed before the app
# copies, so the layer stays cached across source changes. The CLI's schema
# engine is a native binary fetched by a postinstall: the `ls` fails the build
# if it is missing, instead of the deploy job.
WORKDIR /migrate
COPY deploy/migrate/package.json deploy/migrate/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && rm -rf /root/.npm \
 && ls node_modules/@prisma/engines/schema-engine-* >/dev/null
# Prisma 7 reads the datasource URL and the migrations path from
# prisma.config.ts, so the CLI needs the file in its cwd (.deploio.yaml cd's
# into /migrate and calls the CLI's JS entry directly).
COPY prisma.config.ts ./
COPY prisma ./prisma
# The geo refresh (a scheduled job, and the app's cold-start seed, lib/geoData.ts).
COPY scripts ./scripts

# App runtime: lean Next.js standalone bundle with only the deps it uses.
WORKDIR /app
COPY --from=builder /app/.next/standalone ./
COPY --from=builder /app/.next/static ./.next/static
COPY --from=builder /app/public ./public
# 🔒 The catalogue API's raw-target preload (docs/dev/catalog-import.md): the traced
# standalone tree never includes it, so it is copied by name, and the server starts
# with it (CMD below). Without it every catalogue route answers 401.
COPY --from=builder /app/lib-node/raw-target.cjs ./lib-node/raw-target.cjs

EXPOSE 8080
CMD ["node", "--require", "./lib-node/raw-target.cjs", "server.js"]
