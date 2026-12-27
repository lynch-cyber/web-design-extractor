# Implementation notes and known gaps

## Milestone 1, first slice (v0.2.0) — implemented and tested

- Core extractor as library (`extractWebsite`) + CLI
  (`npm run extract -- <url> --out <dir>`).
- Playwright/Chromium render with gradual auto-scroll, overall time
  budget, desktop + mobile full-page screenshots.
- Asset discovery from network responses, DOM (`img/source/video/audio`
  src/srcset/poster, stylesheet/icon/preload links), computed
  `background-image`, inline `<svg>` elements, and `url()`/`@import`
  references inside downloaded stylesheets (backgrounds, `@font-face`).
- Downloads with per-asset (25 MB) and total (200 MB) limits, type
  classification, SHA-256 deduplication, hash-based storage names
  (no remote filename ever becomes a filesystem path).
- `manifest.json` + ZIP export (in-repo ZIP writer, no extra dependency;
  entry names are generated and validated against traversal).
- SSRF guard: protocol/credential checks, DNS resolution with
  private/reserved range rejection (IPv4, IPv6, IPv4-mapped, NAT64,
  6to4 embeds, CGNAT, metadata/link-local), per-origin validation cache,
  and revalidation of every browser request and redirect hop. Browser
  redirects are followed manually (`route.fetch` with
  `maxRedirects: 0`) because `route.continue()` does not re-intercept
  redirect hops — this was caught by the integration test.
- `allowPrivateTargets` escape hatch for local fixtures only (boolean or
  `host:port` allowlist); CLI flag is `--allow-private-targets` and
  prints a warning.
- Tests: 57 URL/IP policy unit tests + integration test against a local
  fixture site (lazy load, CSS background, font, inline SVG, srcset,
  dedupe, redirect-to-private probe, manifest/ZIP/screenshots).
- `package-lock.json` committed; Playwright pinned exactly (1.66.1) to
  match the Dockerfile base image.

## Known limitations of the slice

- Single page only; no multi-page crawl, no `robots.txt` handling.
- Asset bytes are re-downloaded with plain fetch (no cookies/session),
  so assets behind auth or strict hotlink protection may fail; failures
  are recorded in the manifest, not hidden.
- Browser response bodies are buffered in memory by the redirect-safe
  request handler; non-document responses larger than the per-asset
  limit are aborted. Streaming media is not supported.
- Color/font output is frequency hints from computed styles, not design
  tokens with confidence/evidence. Component detection does not exist.
- DNS rebinding TOCTOU remains (validate-then-connect race); see
  `docs/SECURITY.md`. Egress firewall/proxy still required for hostile
  multi-tenant deployment.
- Full-page screenshots of extremely tall pages can be very large.

## Milestone 1, Tahap A (v0.3.0) — data & job foundation

Implemented and tested (see test files named below):

- Numbered SQL migrations in `db/migrations/` with an explicit runner
  (`npm run migrate`, `schema_migrations` table, one transaction per
  migration, advisory lock, idempotent re-runs, forward-only rollback
  strategy). `0001_initial_schema.sql` adapts `db/schema.sql`:
  projects, extraction_jobs, pages, assets, design_tokens, components,
  exports, api_keys. UUID PKs, FKs with cascade/set-null, owner/job/
  status/created_at indexes, JSONB options/progress/warnings/result/
  evidence, unique `(job_id, sha256)` asset dedupe.
- Owner model: `owner_id` (TEXT) is the tenant principal, denormalized
  onto every tenant table; `project_id` is optional grouping. The
  repository layer (`src/db/`, `Repository` interface + `PgRepository`
  - `InMemoryRepository` for tests/dev) owner-scopes every method;
    cross-owner ids behave like not-found, including child inserts.
- API keys (`src/auth/api-keys.ts`): `wde_<prefix>_<secret>` format,
  only SHA-256 hash + non-secret prefix stored, scopes, expiry,
  revocation, constant-time verification. `issueApiKey` /
  `authenticateApiKey` are the primitives Tahap B auth should use.
- Job queue (`src/jobs/`): BullMQ producer + separate worker process
  (`npm run worker`, `src/worker.ts`) calling the existing core
  extractor; in-memory queue adapter with identical semantics for
  tests/no-Redis dev. DB row is the source of truth for
  queued/running/completed/failed/cancelled, progress, warnings and
  sanitized errors (fixed code+message, never stack/path/credentials).
  Retries only for classified transient failures (network/browser/
  timeout), exponential backoff, per-job timeout and worker
  concurrency from config. Cancellation: DB flag polled by the
  processor, aborting the engine via a new optional `AbortSignal` in
  `ExtractOptions` that closes the browser immediately. Results
  (page, assets, screenshots, manifest/ZIP storage keys, warnings)
  persist to DB + `<STORAGE_ROOT>/jobs/<jobId>/`.
- `createExtractionJob` (`src/jobs/service.ts`) is the single job
  creation entry point for Tahap B: SSRF-validates, persists `queued`,
  enqueues, and marks the row failed if enqueueing fails.
- Config (`src/config.ts`): Zod-validated env; `ALLOW_PRIVATE_TARGETS`
  accepts only an explicit `host[:port]` allowlist (blanket values
  rejected), default remains deny. See `.env.example`.
- Tests: unit (config, API keys, error sanitization/classification,
  processor + in-memory queue incl. retry/cancel/timeout) and
  integration against real PostgreSQL (embedded-postgres binaries;
  root sandboxes run them as the `postgres` user from a temp copy),
  real Redis protocol (Valkey 8.0.1 via redis-memory-server — the
  `redis` flavor's download host was unreachable from the dev
  sandbox; first run compiles from source, then cached), and the
  local fixture site with the real engine. `TEST_DATABASE_URL` /
  `TEST_REDIS_URL` override the embedded servers;
  `WDE_SKIP_REDIS_TEST=1` skips the BullMQ suite explicitly.

## Milestone 1, Tahap B (v0.4.0) — REST async + auth

Implemented and tested (`test/api.test.ts` in-memory/inject +
`test/api.integration.test.ts` on real PostgreSQL):

- `buildApp(deps)` (`src/api/app.ts`) separate from listening
  (`src/api/server.ts`: config, PgRepository, BullMQ producer,
  graceful shutdown, HOST default 127.0.0.1). Endpoints: `GET /health`,
  `GET /ready` + `/health/ready` (database ping, queue ping, connected
  BullMQ worker count; zero workers = `degraded` 200, DB/queue down =
  503), `POST /v1/extractions` → 202 via `createExtractionJob`,
  `GET /v1/extractions` (list, status filter), `GET .../:id`,
  `POST .../:id/cancel`, `GET .../pages|assets|screenshots`
  (limit/offset pagination, asset `type` filter incl. `screenshot`),
  `POST .../export`, `GET /v1/exports/:id`,
  `GET /v1/exports/:id/download`.
- Auth on all `/v1/*`: `Authorization: Bearer`, hash/revocation/expiry
  via `authenticateApiKey`; scopes `extract:read` / `extract:write`
  (write implies read; read-only key gets 403 on writes); cross-owner
  or cross-project ids are 404; malformed UUIDs are validated in the
  API layer (400, never a pg 500). First key via
  `npm run create-api-key -- --owner <id> [--project] [--scopes]
[--label] [--expires-days]` — raw key printed once, hash only stored.
- Rate limit per owner+IP (`RATE_LIMIT_MAX`/`RATE_LIMIT_WINDOW_SECONDS`),
  error envelope `{error:{code,message,requestId}}`, `x-request-id`
  header, strict Zod body/query/params, 64 KiB body limit, CORS
  deny-by-default (`CORS_ALLOWED_ORIGINS` exact origins), helmet +
  nosniff, auth header redacted from logs, internal storage keys never
  serialized.
- Exports (`src/api/exports.ts`): generated **synchronously** in the
  POST request from the job's stored files (ZIP of manifest+assets+
  screenshots, or manifest JSON), recorded queued→running→completed/
  failed with SHA-256/size/expiry (`EXPORT_TTL_HOURS`); download is
  owner-checked, storage-key resolution is anti-traversal against
  `STORAGE_ROOT`, always attachment + nosniff + no-store. Async export
  generation for large jobs is Tahap C.
- `openapi.yaml` and `docs/API.md` synced with actual behavior,
  including the honest note that `options.mode`/`maxPages` are stored
  but not yet honored (`scrollPage`/`screenshots` are).

## Milestone 1, Tahap C (v0.5.0) — crawl, manifest/ZIP v1.0, hardening

Implemented and tested (`test/crawl-manifest.integration.test.ts`
against a multi-page + SPA + external-CDN fixture,
`test/crawl-mime-storage.test.ts` unit tests, updated
`test/api.test.ts` export lifecycle):

- Bounded same-origin crawl in the engine (`src/core/crawl.ts` policy
  - BFS in `extractWebsite`); the processor now honors
    `mode`/`maxPages`/`maxDepth`/`crawlExternal`/
    `includeExternalAssets`, capped server-side by `MAX_JOB_PAGES` /
    `MAX_CRAWL_DEPTH`. Mode semantics: `quick` = exactly 1 page,
    desktop+mobile screenshots; `deep` = crawl, desktop screenshot per
    page + mobile for the first page (time/bytes bound); `visual` =
    crawl, desktop+mobile per page. Default depth 2. URL normalization
    drops fragments/default ports/trailing slashes and folds
    `index.html`, but preserves the query string verbatim (variants).
    Logout/signout/delete/remove/purchase/checkout/buy/payment/
    unsubscribe links (incl. compound segments like `delete-account`
    and `?action=delete`), form actions, mailto/tel/javascript/data
    links and asset-file links are never followed; forms are never
    submitted and nothing is clicked. Crawl traps are bounded by
    maxPages + depth + a per-path query-variant cap (10). External
    crawling is opt-in (`crawlExternal`); external CDN assets on
    same-origin pages are captured by default
    (`includeExternalAssets`). Every skipped link is recorded with a
    reason in the manifest and as a `pages` row with
    `status='skipped'`/`skip_reason` (migration
    `0002_crawl_pages.sql`, additive; API page objects gained
    `status`/`depth`/`skipReason`). Total job timeout and total asset
    bytes bound the whole crawl. SSRF policy is revalidated per
    browser request, redirect hop and asset download, unchanged.
- Discovery completed per brief §5.3: `picture source[srcset]`,
  `link[rel=preload][as=font]`, SVG `<use href>` sprites, plus the
  existing img/srcset/poster/stylesheet/icon/computed-background/
  inline-SVG/CSS `url()`/network sources. Assets dedupe across
  pages by SHA-256; provenance (source page, discovery method,
  selector/property, alt text as untrusted data) is kept per asset
  in the manifest and in `assets.source_context`.
- Manifest `schemaVersion: "1.0"` (brief §5.6):
  `{schemaVersion, job{id,targetUrl,finalUrl,mode,maxPages,maxDepth,
startedAt,completedAt}, pages[], assets[], screenshots[],
design{tokens:[],components:[],layoutRegions:[]}, warnings[]}`.
  `design.status` is `"not-implemented"`; the only design data is
  `design.observations` — raw color/font frequency counts, clearly
  labelled, no fabricated token names. Page title/meta/alt text is
  stored verbatim under `untrustedText`/provenance (prompt-injection
  boundary). Legacy convenience fields (`title`, `finalUrl`,
  `summary`, `failedAssets`, `designHints`, `blockedRequests`) are
  retained for existing consumers.
- ZIP export layout per brief: `web-design-extractor-export/`
  with `manifest.json`, `pages/page-index.json`,
  `assets/{images,svg,fonts,stylesheets,media}`,
  `screenshots/{desktop,mobile}`,
  `design-system/{colors,typography,spacing,shadows,tokens}.json`
  (honest not-implemented placeholders + raw observations). The job
  folder uses the same layout without the root prefix; pre-1.0 job
  folders are mapped into it at export time. File names are
  hash-prefixed with a sanitized base name; ZIP entry names are
  validated (traversal/absolute/backslash rejected, tested).
- Streaming downloads + storage abstraction (`src/storage/`):
  `Storage` interface (`put` stream/`get`/`exists`/`delete`/`move`),
  local-filesystem implementation ready for S3. Asset bytes stream
  to a temp key with per-file and per-job-total caps enforced
  _while streaming_ (committed + in-flight accounting); partials are
  deleted on abort/overflow, then renamed to the hash-based final
  key or dropped as duplicates. Storage keys are generated, never
  remote paths; resolution is anti-traversal. (Playwright still
  buffers browser response bodies for the redirect-safe request
  handler; oversized non-document responses are aborted there.)
- MIME signature validation (`src/core/mime.ts`): PNG/JPEG/GIF/
  WebP/AVIF/ICO/BMP, SVG, WOFF/WOFF2/TTF/OTF, MP4/WebM/MP3/OGG/WAV
  signatures. Policy: a recognized signature wins over the declared
  Content-Type (asset reclassified + `ASSET_MIME_MISMATCH` warning);
  HTML served as an asset, SVG without `<svg>`, fonts/images with
  unrecognized signatures and binary CSS are rejected
  (`ASSET_MIME_INVALID` warning); unknown video/audio containers are
  accepted as declared.
- Async exports: `POST /v1/extractions/:id/export` → `202` queued,
  generated by the export queue (`src/jobs/export-queue.ts`, BullMQ
  `<QUEUE_NAME>-exports` + in-memory adapter, same pattern as
  extraction; worker process runs both). `GET /v1/exports/:id` and
  download shapes unchanged. Transient generation failures retry
  with backoff; missing job files fail final. Readiness now also
  reports `checks.exportQueue`.

## Milestone 1, Tahap D (v0.6.0) — Docker, docs, CI, verification

Implemented (runtime Docker verification blocked, see below):

- Multi-stage `Dockerfile`: build stage `npm ci` + `tsc`; runtime
  stage official Playwright image pinned to package.json's
  playwright 1.66.1, `npm ci --omit=dev`, non-root `pwuser`, only
  `dist/` + `db/migrations/` copied, HEALTHCHECK on `/health`, API
  default CMD; worker/migrate reuse the image with different
  commands. `.dockerignore` excludes node_modules/dist/output/
  storage/.env/caches.
- `docker-compose.yml`: api + worker + one-shot `migrate` +
  postgres + redis; healthchecks for every long-running service
  (api `/health`, worker heartbeat file — process liveness only,
  postgres `pg_isready`, redis `ping`); `depends_on` healthy /
  migrate-completed conditions; `cap_drop: ALL`,
  `no-new-privileges`, read-only rootfs + bounded `/tmp`, pids/CPU/
  memory limits, `shm_size` for Chromium; API published on
  127.0.0.1 only; internal `data` network, worker-only `egress`
  network; named volumes pgdata/redisdata/storage. Env is
  interpolated per-variable from `.env` (no `env_file` injection, so
  `POSTGRES_PASSWORD` never enters the worker); the old hardcoded
  dev password and initdb `schema.sql` shortcut are gone —
  migrations run explicitly via the `migrate` service.
- Worker heartbeat (`src/worker.ts`): touches
  `WORKER_HEARTBEAT_FILE` (default `/tmp/wde-worker-heartbeat`) every
  15 s for the container healthcheck.
- Docs: brief copied verbatim to `docs/CODING-AGENT-BRIEF.md`;
  new `docs/IMPLEMENTATION-STATUS.md` (implemented/tested/
  incomplete/blocked per milestone) and `docs/CLIENT-SETUP.md`
  (REST today, MCP honestly absent); `ARCHITECTURE.md`, `ROADMAP.md`,
  `SECURITY.md`, `MCP.md` rewritten to not claim unbuilt features;
  README quickstarts (CLI, local API+worker without Docker, Docker
  marked unverified); `CONTRIBUTING.md`; `.env.example` completed
  against `src/config.ts` including compose-only variables.
- CI (`.github/workflows/ci.yml`): `npm ci`, format check,
  typecheck, full tests, build, real-process smoke; separate Docker
  job: compose config validation, image build, non-root/content
  checks, compose up + health/ready + create-key + default-deny +
  real extraction smoke.
- Prettier adopted repo-wide (`npm run format` / `format:check`;
  the verbatim brief is excluded). This mechanically reformatted
  existing sources; behaviour is covered by the full test suite.
- `scripts/smoke-e2e.ts` (`npm run smoke`): real-process end-to-end
  verification (embedded Postgres/Valkey + crawl fixture -> migrate
  -> create-api-key -> API + worker processes -> 202 -> completed ->
  pages/assets/screenshots -> export 202 -> download ZIP -> v1.0
  layout/manifest assertions, plus default-deny 403 checks).
  `scripts/validate-docker-static.py`: 122-check static consistency
  validation for Dockerfile/compose/CI/env (no Docker required).

Blocked / not verified: this machine has no Docker
(`docker: command not found`), so `docker build` and
`docker compose up` were NOT run locally. Static validation + CI
configuration are what exist; Chromium sandbox behaviour under the
compose hardening is unverified until a real Docker run.

## Not implemented yet

- Docker build/compose runtime smoke on a real Docker host (above).
- MCP server (`src/mcp/server.ts` is a placeholder), Agent Skills are
  instructions only and assume a configured API/MCP that does not exist
  yet.
- Signed/short-lived download URLs (download currently requires the
  API key on every request, which is the safe default).

## Milestone 2 (v0.7.0) — Visual intelligence

Implemented per brief §6: bounded visual snapshot collector
(`src/visual/collect.ts`) + pure analyzer (`src/visual/analyze.ts`),
integrated into the extraction engine (all modes; visual/quick
desktop+mobile per page, deep desktop per page + mobile first
page), persisted via migration 0003 + owner-scoped repository,
served by `GET /v1/extractions/:id/design|components`, and written
to manifest `design.*` + ZIP `design-system/*.json`. Semantic color
names require evidence (`primary` only with `--primary`/`--brand`
proof); components are inferred visual patterns with counts;
responsive changes are observed DOM-measurement differences.
Deterministic visual fixture + analyzer unit tests + API tests
added; smoke extended with design/components REST checks and a
printed example token. Final verification: npm ci, format check,
typecheck and build clean; 134/134 tests passing (15 files);
smoke 38/38; Docker static validation 122/122. Docker runtime
remains unverified (no Docker on this machine), unchanged from
Milestone 1. Note: running the engine from TypeScript sources
(tsx CLI/dev worker) needed an in-page `__name` shim for
esbuild keepNames helpers inside page.evaluate callbacks.

## Milestone 4 (v0.8.0) — MCP server

Implemented per brief §8 on the official
`@modelcontextprotocol/server` SDK (2.6.0, API verified from the
installed type definitions: `McpServer.registerTool`,
`createMcpHandler` fetch handler with authInfo pass-through,
`serveStdio`, `InMemoryTransport`). Streamable HTTP at `/mcp` on
the Fastify app behind the same Bearer API-key auth hook + rate
limit as REST; stdio adapter (`wde-mcp`) verifies `WDE_API_KEY` at
startup and refuses to start without a valid key. Exactly the 10
brief tools, thin handlers over the same services/repository and
shared serializers (`src/api/serializers.ts`, extracted from
`app.ts` so REST/MCP shapes cannot drift); per-tool scope checks;
owner-scoped ids (cross-owner = NOT_FOUND); `extract_website`
reuses `createExtractionJob` (same SSRF validation + queue).
Integration tests use a real JSON-RPC client over the SDK
in-memory transport plus HTTP inject (tool list, validation, full
flow, ownership, read-only scope, SSRF, unauthenticated HTTP).
OAuth 2.1 and MCP resources/prompts are not implemented.

## Milestone 5 (v0.9.0) — Agent Skills

The three skills were rewritten from stubs into working guides
(skill version 1.0.0) mapped exactly to the 10 MCP tools plus REST
fallback, with rights/safety boundaries in each. `test/skills.test.ts`
validates frontmatter/trigger descriptions, checks every named MCP
tool against the real registry and every named REST endpoint
against the routes in `src/api/app.ts`, requires the safety
boundaries, and scans for secret-like patterns. `npm run smoke`
gained an MCP stdio phase driving the real `dist/mcp/stdio.js`
process through the taught workflow (initialize, tools/list,
extract fixture, poll, design/components, export). Per-client
setup guides (Claude Code, Codex, Cursor, ChatGPT, generic) were
checked against official client documentation on 2026-12-27.
Honest limits: not tested inside real ChatGPT/Claude Code/Cursor
apps; ChatGPT on the web requires OAuth/no-auth for custom MCP
servers and cannot send a static API-key header, so it cannot
connect to WDE directly until OAuth 2.1 exists.
