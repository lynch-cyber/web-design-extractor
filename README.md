# Web Design Extractor

Extract. Understand. Rebuild.

Open-source website design intelligence platform for AI coding agents:
render a page, collect its design assets, and package them (manifest +
ZIP + screenshots) so a coding agent can study the design before writing
frontend code.

**Status: Milestones 1–5 complete, OAuth device grant for CLIs, production hardening (v1.1.0).** Core extractor with
bounded same-origin crawl,
visual intelligence (design tokens / layout regions / inferred
component patterns / responsive comparison, all with confidence +
evidence), PostgreSQL persistence, BullMQ async jobs, REST API with
API-key auth, manifest schemaVersion "1.0" + structured ZIP exports
are implemented and integration-tested. The Docker image/compose
stack is verified in CI (2026-12-27): image build, `compose up`
with migrate/api/worker, health/readiness, API-key creation,
default-deny SSRF rejection, and a real extraction through the
containerised worker/Chromium under the compose hardening.
MCP server (Milestone 4): Streamable HTTP at `/mcp` plus a stdio
adapter (`wde-mcp`), same API-key auth/scopes/ownership as REST —
see [`docs/MCP.md`](docs/MCP.md). Agent Skills (Milestone 5):
`extract-website`, `analyze-design`, and `recreate-website` in
[`skills/`](skills/), validated by automated tests against the
real MCP tool registry and REST routes, with per-client setup in
[`docs/CLIENT-SETUP.md`](docs/CLIENT-SETUP.md). See
[`docs/IMPLEMENTATION-STATUS.md`](docs/IMPLEMENTATION-STATUS.md) for
the honest implemented/tested/incomplete/blocked list.

## What works today

- Bounded same-origin crawl with Playwright/Chromium (`quick` = 1
  page, `deep`/`visual` = multi-page up to maxPages/maxDepth;
  logout/checkout/form/external links skipped with recorded reasons):
  gradual auto-scroll (lazy assets captured), network + DOM
  (img/srcset/picture/preload/SVG `<use>`) + computed
  `background-image` discovery, inline `<svg>` saved as files, and
  `url()` / `@font-face` parsing of downloaded stylesheets.
- Streaming asset download through a storage abstraction with
  per-asset and total size limits enforced while streaming, MIME
  signature validation, type classification
  (image/svg/font/stylesheet/video/audio), and cross-page
  deduplication by SHA-256 with per-page provenance.
- Per-page desktop (1440×900) screenshots, plus mobile (390×844)
  per page in `visual`/`quick` mode (first page in `deep`).
- Manifest schemaVersion "1.0" and the structured export ZIP
  (`web-design-extractor-export/` with `pages/page-index.json`,
  `assets/{images,svg,fonts,stylesheets,media}`,
  `screenshots/{desktop,mobile}`, `design-system/*.json` with real
  analyzed tokens), hash-based traversal-safe entry names.
- Async extraction jobs: PostgreSQL persistence (numbered migrations,
  `npm run migrate`), BullMQ queue with a separate worker process
  (`npm run worker`), DB-backed status/progress/warnings/sanitized
  errors, transient-only retries, cancellation, per-job timeout.
- Visual intelligence (no LLM/vision API): design tokens (color
  clusters with semantic names only when evidence supports them —
  a CTA color is `accent`, not `primary`, without a
  `--primary`/`--brand` variable or equivalent proof), typography,
  spacing/radius/shadow scales, observed breakpoints, CSS custom
  properties, layout regions, deduplicated **inferred visual
  pattern** components (never claimed as source components), and
  desktop-vs-mobile responsive changes. Every item carries
  confidence + evidence; raw observations are retained. Mode
  semantics: `visual`/`quick` measure desktop+mobile (quick = 1
  page), `deep` measures desktop per page + mobile on the first
  page. Persisted to PostgreSQL and served via
  `GET /v1/extractions/:id/design` and `.../components`.
- Async REST API: `POST /v1/extractions` → 202, job status/list/
  cancel, paginated pages/assets/screenshots/design/components,
  async ZIP/JSON export +
  owner-scoped download, `/health` + `/ready`. API-key auth
  (hash-only storage, `extract:read`/`extract:write` scopes), per
  owner+IP rate limit, error envelope + request IDs, CORS
  deny-by-default. See [`docs/API.md`](docs/API.md) and
  [`openapi.yaml`](openapi.yaml).
- SSRF guard (default deny): http/https only, no URL credentials, DNS
  resolution with private/reserved/loopback/link-local/CGNAT/multicast
  ranges rejected for IPv4, IPv6 and IPv4-mapped forms, and every
  browser request + redirect hop revalidated. See
  [`docs/SECURITY.md`](docs/SECURITY.md), including the residual
  DNS-rebinding TOCTOU risk.

## Quick start: CLI / library (no services needed)

Requirements: Node.js 22+.

```bash
npm ci
npx playwright install chromium
npm run extract -- https://example.com --out ./output/example
```

This writes `./output/example/` (assets, screenshots, `manifest.json`)
and `./output/example.zip`. Options: `--mode quick|deep|visual`,
`--max-pages <n>`, `--max-depth <n>`, `--crawl-external`,
`--no-external-assets`, `--no-scroll`, `--no-screenshots`,
`--max-asset-mb <n>`, `--max-total-mb <n>`. There is also a
deliberately scary `--allow-private-targets` flag that disables SSRF
target protection for local test fixtures only — never use it against
untrusted URLs.

```ts
import { extractWebsite } from "web-design-extractor";

const { manifest, zipPath } = await extractWebsite("https://example.com", {
  outDir: "./output/example",
});
```

## Quick start: API + worker (local, no Docker)

Requirements: Node.js 22+, your own PostgreSQL and Redis.

```bash
npm ci
npx playwright install chromium
cp .env.example .env        # set DATABASE_URL / REDIS_URL to yours
set -a; . ./.env; set +a    # load env into this shell

npm run migrate                              # explicit SQL migrations
npm run create-api-key -- --owner alice      # raw key printed once
npm run build
npm run start:worker &                       # BullMQ worker process
npm start                                    # API on 127.0.0.1:3000
```

Then, in another shell:

```bash
export WDE_KEY=wde_...    # the key printed above
curl -s -X POST http://127.0.0.1:3000/v1/extractions \
  -H "Authorization: Bearer $WDE_KEY" \
  -H 'content-type: application/json' \
  -d '{"url":"https://example.com","options":{"mode":"deep","maxPages":5}}'
# -> 202 {"id":"<job-id>","status":"queued",...}

curl -s http://127.0.0.1:3000/v1/extractions/<job-id> \
  -H "Authorization: Bearer $WDE_KEY"        # poll until completed

curl -s -X POST http://127.0.0.1:3000/v1/extractions/<job-id>/export \
  -H "Authorization: Bearer $WDE_KEY" \
  -H 'content-type: application/json' -d '{"format":"zip"}'
# -> 202 {"id":"<export-id>","status":"queued",...}

curl -s http://127.0.0.1:3000/v1/exports/<export-id> \
  -H "Authorization: Bearer $WDE_KEY"        # poll until completed
curl -s -o export.zip \
  http://127.0.0.1:3000/v1/exports/<export-id>/download \
  -H "Authorization: Bearer $WDE_KEY"
```

No PostgreSQL/Redis handy? `npm run build && npm run smoke` runs the
whole flow end-to-end against embedded PostgreSQL + Valkey and a
local fixture site, with real API/worker processes.

## Quick start: Docker Compose

> Verified in CI on 2026-12-27 (GitHub Actions): the full stack
> comes up healthy and completes a real extraction through the
> containerised worker/Chromium under the compose hardening
> (`cap_drop: ALL`, `no-new-privileges`, read-only rootfs). See
> [`docs/SECURITY.md`](docs/SECURITY.md) for the deployment notes
> and the egress-firewall requirement for production.

```bash
cp .env.example .env   # set a real POSTGRES_PASSWORD first
docker compose up --build
docker compose run --rm api node dist/admin/create-api-key.js --owner alice
```

This starts postgres + redis, runs migrations as an explicit one-shot
`migrate` service (API/worker wait for it to complete), then the API
(published on `127.0.0.1:${API_PORT:-3000}` only) and the worker.

## Tests

```bash
npm run format:check
npm run typecheck
npm test          # unit + integration (embedded Postgres/Valkey, fixture)
npm run build
npm run smoke     # real-process end-to-end + default-deny checks
```

Integration tests serve deterministic local fixture sites (single-page
lazy/CSS/font/inline-SVG/srcset/dedupe/redirect-probe, a multi-page +
SPA + external-CDN crawl fixture, and a visual fixture with a known
palette/typography/spacing/breakpoint) and assert capture, crawl
bounds, skipped-page reasons, manifest/ZIP v1.0 structure, design
tokens/regions/components/responsive changes with evidence, and that
blocked targets are never reached.

Production hardening (v1.1.0): short-lived HMAC-signed download
URLs for exports/assets (`POST .../download-url`, also returned by
MCP tools; `WDE_SIGNING_SECRET` required in production) and a
retention sweeper in the worker (expired exports, terminal
extractions older than `RETENTION_EXTRACTION_DAYS`, stale OAuth
rows; `wde sweep [--dry-run]` one-shot). See
[`docs/SECURITY.md`](docs/SECURITY.md) for the egress-firewall
guidance that must accompany any hosted deployment.

## Not yet implemented

- Redirect-based OAuth (authorization code + PKCE) for MCP: auth
  is API keys plus the OAuth device grant for coding-agent CLIs
  (`wde login`, RFC 8628). ChatGPT on the web, which requires
  redirect OAuth, cannot connect directly — see
  [`docs/CLIENT-SETUP.md`](docs/CLIENT-SETUP.md).
- MCP resources/prompts (tools only).
- Metrics endpoint, `robots.txt` handling, S3 storage backend
  (local filesystem only today).

Contracts and plans: [`openapi.yaml`](openapi.yaml),
[`docs/API.md`](docs/API.md),
[`docs/IMPLEMENTATION-STATUS.md`](docs/IMPLEMENTATION-STATUS.md),
[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md),
[`docs/ROADMAP.md`](docs/ROADMAP.md),
[`docs/CODING-AGENT-BRIEF.md`](docs/CODING-AGENT-BRIEF.md). Agent
Skills live in [`skills/`](skills/); contributing guide:
[`CONTRIBUTING.md`](CONTRIBUTING.md).

## Security

A website extractor is an SSRF-capable service. Do not expose an
unauthenticated extractor to untrusted networks, and do not run it
against untrusted URLs from a network position that can reach
sensitive internal services until infrastructure egress controls are
in place. Read [`docs/SECURITY.md`](docs/SECURITY.md) before deploying
anything.

## License

MIT. See [`LICENSE`](LICENSE).
