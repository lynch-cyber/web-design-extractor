# Web Design Extractor — multi-stage image (Tahap D).
#
# One image serves every Node process; docker-compose.yml picks the
# command per service:
#   api     -> node dist/api/server.js        (default CMD)
#   worker  -> node dist/worker.js
#   migrate -> node dist/db/migrate-cli.js    (one-shot, explicit)
#
# The runtime base is the official Playwright image, pinned to the
# exact `playwright` version in package.json (1.66.1) so the bundled
# Chromium always matches the library. Bump both together.
#
# STATUS: authored and statically validated (YAML/env/port/healthcheck
# consistency) on a machine without Docker; the image build itself is
# exercised by CI (.github/workflows/ci.yml), not yet by a local
# `docker build`. See docs/IMPLEMENTATION-STATUS.md.

# ---------- build stage: compile TypeScript ----------
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
# --ignore-scripts: dev-only native test helpers (embedded-postgres,
# redis-memory-server) must not download/compile anything here; the
# build only needs tsc + @types.
RUN npm ci --ignore-scripts
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

# ---------- runtime stage: Playwright + production deps only ----------
FROM mcr.microsoft.com/playwright:v1.66.1-noble AS runtime
ENV NODE_ENV=production \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
    HOST=0.0.0.0 \
    PORT=3000 \
    STORAGE_ROOT=/app/storage \
    HOME=/tmp
WORKDIR /app

COPY package.json package-lock.json ./
# Production dependencies only, lockfile-exact. Browsers come from the
# base image (/ms-playwright), never downloaded at install time.
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
# Compiled code + the SQL migrations the migrate command applies.
# Nothing else: no src/, test/, docs/, or .env in the image.
COPY --from=build /app/dist ./dist
COPY db/migrations ./db/migrations

# Job output lives on the `storage` volume (compose). Create the mount
# point owned by the non-root runtime user so a fresh named volume
# inherits writable ownership.
RUN mkdir -p /app/storage && chown -R pwuser:pwuser /app
USER pwuser

EXPOSE 3000

# API liveness. The worker service overrides this in compose with a
# heartbeat-file check (it serves no HTTP).
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/api/server.js"]
