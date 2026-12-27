# Implementation status

Honest status per milestone (brief §14): **implemented**, **tested**,
**incomplete**, or **blocked**. The full brief is in
[`CODING-AGENT-BRIEF.md`](CODING-AGENT-BRIEF.md); detailed per-stage
notes are in [`IMPLEMENTATION-NOTES.md`](IMPLEMENTATION-NOTES.md).

Current version: **1.1.0** — Milestones 1–5 (brief scope) complete,
plus OAuth device grant for coding-agent CLIs (v1.0.0) and
production hardening (v1.1.0: signed download URLs, retention
sweeper, egress guidance, compose log/resource limits);
Docker runtime verified in CI (2026-12-27).

## Milestone 1 — Reliable extraction engine

### Implemented and tested

- **Core extractor** (library + CLI): Playwright/Chromium render,
  gradual auto-scroll (lazy assets), discovery from network, DOM
  (`img`/srcset/`<picture>`/poster/preload/SVG `<use>`), computed
  `background-image`, inline `<svg>`, and CSS `url()`/`@font-face`.
- **Bounded same-origin crawl**: `quick` = 1 page, `deep`/`visual` =
  multi-page up to `maxPages`/`maxDepth` (server caps
  `MAX_JOB_PAGES`/`MAX_CRAWL_DEPTH`); logout/checkout/delete/form/
  external links skipped with recorded reasons; forms never submitted,
  nothing clicked; query-variant crawl traps bounded.
- **Asset downloading**: streaming through a storage abstraction
  (local filesystem; S3-ready interface), per-asset/total byte caps
  enforced while streaming, MIME signature validation
  (recognized signature wins over declared type; HTML-as-asset and
  similar rejected with warnings), SHA-256 dedupe across pages with
  per-page provenance, hash-based generated storage keys.
- **Screenshots**: desktop 1440×900 per page; mobile 390×844 per page
  in `visual`/`quick`, first page in `deep`.
- **Manifest schemaVersion "1.0"** and structured export ZIP
  (`web-design-extractor-export/` with `pages/page-index.json`,
  `assets/{images,svg,fonts,stylesheets,media}`,
  `screenshots/{desktop,mobile}`, `design-system/*.json` — real
  Milestone 2 tokens since v0.7.0; pre-M2 jobs keep honest
  placeholders).
  Page text is stored as untrusted data (prompt-injection boundary).
- **Persistence**: PostgreSQL with numbered, explicit migrations
  (`db/migrations/`, `npm run migrate`, advisory lock, idempotent,
  forward-only rollback). Owner-scoped repository; cross-owner ids
  behave as not-found. API keys stored as SHA-256 hashes only.
- **Async jobs**: BullMQ extraction + export queues, separate worker
  process, DB-backed status/progress/warnings/sanitized errors,
  transient-only retries with backoff, cancellation, per-job timeout,
  worker concurrency.
- **REST API** (`openapi.yaml`, [`API.md`](API.md)):
  `POST /v1/extractions` → 202, status/list/cancel, paginated
  pages/assets/screenshots, async export (202) + owner-scoped
  download, `/health` + `/ready` (DB, both queues, worker count).
  API-key auth with `extract:read`/`extract:write` scopes, per
  owner+IP rate limit, error envelope + request IDs, CORS
  deny-by-default, helmet/nosniff, secrets redacted from logs.
- **SSRF guard (default deny)**: http/https only, no URL credentials,
  DNS resolution with private/reserved/loopback/link-local/CGNAT/
  multicast/metadata ranges rejected (IPv4, IPv6, mapped/NAT64/6to4),
  every browser request and redirect hop revalidated, asset downloads
  revalidated per hop. Private targets only via an explicit
  `host[:port]` allowlist (`ALLOW_PRIVATE_TARGETS`, tests only).
- **Developer experience**: `.env.example` (complete vs
  `src/config.ts`), Prettier (`npm run format` / `format:check`), CI
  workflow (install, format check, typecheck, tests, build, Docker
  build + compose config validation), end-to-end smoke script with
  real processes (`npm run build && npm run smoke`).
- **Tests**: unit + integration against embedded PostgreSQL, Valkey
  (Redis protocol), and deterministic local fixture sites (single-page,
  multi-page + SPA + external CDN, oversized/invalid-MIME/malicious-
  filename/prompt-injection cases). Final Tahap D verification
  (2026-12-27): `npm ci` clean, format check clean, typecheck clean,
  build clean, **126/126 tests passing** (13 files, 0 skipped), and
  `npm run smoke` passing all 32 real-process checks (migrate ->
  create-api-key -> API + worker -> 202 -> completed with 5 visited /
  22 skipped pages, 18 assets, 6 screenshots -> export 202 ->
  86,377-byte ZIP with 34 entries -> manifest schemaVersion "1.0";
  default-deny 403 for non-allowlisted private targets).

### Implemented but not runtime-verified (blocked on infrastructure)

- **Docker**: multi-stage `Dockerfile` (build stage `npm ci` + `tsc`;
  runtime Playwright image pinned to package.json's playwright
  1.66.1, `npm ci --omit=dev`, non-root `pwuser`, only `dist/` +
  `db/migrations/`, HEALTHCHECK, API default CMD; worker/migrate use
  the same image with different commands) and `docker-compose.yml`
  (api + worker + migrate + postgres + redis, healthchecks,
  `depends_on` healthy/completed conditions, `cap_drop: ALL`,
  `no-new-privileges`, read-only rootfs, loopback-only API port,
  internal data network, explicit one-shot migrate service).
  **Verified in CI (2026-12-27, GitHub Actions run #35)**: the
  development machine has no Docker, so verification runs in CI —
  image build, non-root runtime contents check, `docker compose up`
  (postgres/redis healthy, migrate completes, api/worker start),
  `/health` + `/ready`, API-key creation in the container,
  default-deny rejection (403) of a private target, and a real
  extraction of https://example.com completed by the containerised
  worker/Chromium under `cap_drop: ALL` + `no-new-privileges` +
  read-only rootfs. The code never passes `--no-sandbox`; see
  [`SECURITY.md`](SECURITY.md).

### Incomplete within Milestone 1 scope

- Signed/short-lived export download URLs (download requires the API
  key on every request — safe default; brief §11 wants short-lived
  links for sharing).
- Retention/cleanup jobs for expired exports and abandoned jobs
  (expiry is recorded and enforced on download; files are not yet
  swept).
- Metrics endpoint (queue depth, job duration, failure rate, browser
  crashes, bytes) — structured logs + `/ready` exist; Prometheus-style
  metrics do not.
- `robots.txt` handling (not fetched or enforced; legal/terms
  responsibility stays with the operator — see SECURITY.md).

## Milestone 2 — Visual intelligence

### Implemented and tested (v0.7.0)

- **Collector** (`src/visual/collect.ts`): bounded browser snapshot
  per page/viewport (3,000 elements, 400 candidates, capped inline
  CSS) of computed styles + DOM geometry. Page text is never
  collected; selectors are rebuilt from sanitized tag/id/class
  tokens, so prompt-injection text cannot leak into design output
  (asserted in tests).
- **Analyzer** (`src/visual/analyze.ts`, pure, no LLM/vision API):
  color normalization + near-duplicate clustering, semantic color
  classification (background/surface/text/border/accent/semantic)
  only with supporting evidence — `primary` requires a
  `--primary`/`--brand` variable (confidence 0.9) or primary/brand
  CTA class (0.76); otherwise the CTA color is `accent` (0.66) and
  unclassified colors stay neutral `color-N` clusters. Typography,
  spacing, radius and shadow scales; breakpoints from observed
  media queries only; CSS custom properties with original
  names/values. Raw aggregated observations are retained
  (`design.observations.raw`, capped at 500 with a warning).
- **Layout regions** (header/navigation/hero/main/grid/list/cards/
  form/cta/footer/dialog-when-visible) with selector, bounding box,
  layout properties, page, viewport, confidence, evidence.
- **Component patterns** (button/card/navbar/hero/form/footer/input/
  badge) deduplicated by signature with occurrence counts and
  examples, always `inferred: true`, label "inferred visual
  pattern" — never claimed as source components.
- **Responsive analysis**: desktop-vs-mobile navigation visibility,
  region presence, grid column counts, visible component counts,
  heading/body font sizes, mobile horizontal overflow — observed
  changes only.
- **Mode semantics**: `visual`/`quick` snapshot desktop+mobile per
  visited page (quick = 1 page); `deep` snapshots desktop per page
  - mobile on the first page. Truncation/collection failure
    downgrades `design.status` to `partial` with manifest warnings.
- **Persistence + API**: migration `0003_visual_intelligence.sql`
  (counts/examples/inferred flag, `layout_regions`,
  `responsive_analyses`); owner-scoped repository methods;
  `GET /v1/extractions/:id/design` (category filter + pagination,
  regions, responsive) and `GET .../components` (type filter +
  pagination), auth + cross-owner 404; `openapi.yaml` in sync.
  Manifest `design.{tokens,components,layoutRegions,responsive}`
  and ZIP `design-system/*.json` carry the real analysis; CLI
  prints a design summary.
- **Tests**: deterministic visual fixture (known palette/typography/
  spacing/radius/shadow, CSS variables, 768px breakpoint hiding nav
  and collapsing the grid) + analyzer unit tests (no-primary-
  without-evidence, clustering, CSS parsing) + API owner-scoping
  tests. Final M2 verification (2026-12-27): `npm ci` clean,
  format check clean, typecheck clean, build clean, **134/134 tests
  passing** (15 files, 0 skipped; the 126 M1 tests included), and
  `npm run smoke` passing all 38 real-process checks including
  design/components REST + real tokens in the export ZIP. CLI
  (`npm run extract`, tsx) verified against the visual fixture.

### Known heuristic limits

- Semantic classification is inference from computed styles/DOM:
  confidence is calibrated, not proof. Unusual layouts (canvas,
  shadow DOM, heavy transforms) will under-report regions/components.
- Colors are clustered by RGB distance; perceptual (Lab) clustering
  is future work. Breakpoints inside cross-origin stylesheets that
  fail to download are missed.
- No screenshot pixel analysis; responsive comparison uses DOM
  measurements + screenshot metadata only.

## Milestone 3 — REST API

Implemented as part of Milestone 1's vertical slice, plus
design/components read endpoints with Milestone 2 (see above).

## Milestone 4 — MCP server

### Implemented and tested (v0.8.0)

- **Transports**: Streamable HTTP at `/mcp` on the API process
  (official `@modelcontextprotocol/server` SDK, `createMcpHandler`;
  legacy 2025-era stateless clients served) and a stdio adapter
  (`src/mcp/stdio.ts`, bin `wde-mcp`) for local clients.
- **Tools** (brief §8, exactly 10): `extract_website`,
  `get_extraction_status`, `get_pages`, `get_assets`,
  `get_asset_details`, `get_design_tokens`, `get_components`,
  `get_screenshots`, `export_project`, `get_export_status`.
  Handlers (`src/mcp/tools.ts`) call the same services/repository
  as REST and return the same serializer shapes; no extraction
  logic is duplicated. Strict Zod inputs, paginated compact JSON,
  no inlined asset/screenshot bytes.
- **Auth**: same Bearer API keys as REST over HTTP (401 before the
  MCP handler; rate limit applies); stdio verifies `WDE_API_KEY`
  at startup and refuses to start without a valid key. Scopes
  enforced per tool (`extract:write` for extract/export,
  `extract:read` for getters); every id owner-scoped, cross-owner
  = `NOT_FOUND`. `extract_website` uses the identical SSRF
  validation + queue path as `POST /v1/extractions`.
- **Tests** (`test/mcp.integration.test.ts`): real MCP
  client↔server over the SDK in-memory transport + HTTP inject —
  exact tool list, input validation, full
  extract→status→pages/assets/design/components/screenshots→export
  flow, ownership boundary, read-only scope, SSRF rejection,
  unauthenticated HTTP rejection.
- Guide: [`MCP.md`](MCP.md).

### Incomplete / honest limits

- No OAuth 2.1; bearer API keys are the auth model.
- No MCP resources/prompts; tools only.
- stdio mode needs the same DATABASE_URL/REDIS_URL + a running
  worker; it is an adapter onto the deployment, not standalone.

## Milestone 5 — Agent Skills

### Implemented and tested (v0.9.0)

- **Three skills** in `skills/` (`extract-website`,
  `analyze-design`, `recreate-website`, skill version 1.0.0):
  real working guides mapped exactly to the 10 MCP tools plus
  REST fallback — async workflow, mode choice, confidence/evidence
  discipline, audit report format, recreation workflow with
  visual verification, and explicit rights/safety boundaries
  (authorization, no login/paywall/CAPTCHA bypass, untrusted
  website content, extraction ≠ reuse rights). Valid Agent Skills
  frontmatter; no secrets or hard-coded credentials; connection
  setup documented separately in
  [`CLIENT-SETUP.md`](CLIENT-SETUP.md).
- **Automated validation** (`test/skills.test.ts`): frontmatter
  parses with required fields and spec constraints, directory
  name = skill name, trigger descriptions present, every MCP tool
  named in the skills exists in the real registry (and all 10 are
  covered), every REST endpoint named exists in `src/api/app.ts`,
  rights/safety boundaries present in each skill, secret-pattern
  scan clean.
- **End-to-end proof**: `npm run smoke` drives the real MCP stdio
  server process (`dist/mcp/stdio.js`) through the workflow the
  skills teach — initialize, tools/list (10 tools),
  `extract_website` on the fixture, poll to completed,
  `get_design_tokens`, `get_components`, `export_project`,
  `get_export_status` completed.
- **Per-client setup guides** ([`CLIENT-SETUP.md`](CLIENT-SETUP.md)):
  Claude Code, Codex, Cursor, ChatGPT, generic MCP clients, and
  skill installation, checked against official client docs
  (2026-12-27) with links.

### Incomplete / honest limits

- **Not tested inside real client applications** (ChatGPT, Claude
  Code, Cursor) — unavailable in the dev environment. Config
  formats follow official docs; the MCP workflow is verified
  locally over stdio + HTTP inject.
- **ChatGPT on the web cannot connect directly**: it requires
  OAuth or no authentication for custom MCP servers and cannot
  send a static API-key header; WDE has no OAuth 2.1 yet. The
  ChatGPT desktop app / Codex path (shared config) works.

## Security blockers before public deployment

See [`SECURITY.md`](SECURITY.md). In short:

1. **DNS-rebinding TOCTOU** remains: validation and connection resolve
   separately. Needs IP-pinned connections or infrastructure egress
   filtering.
2. **Egress enforcement is infrastructure, not code**: compose gives
   the worker an egress network plus the internal data network (it
   needs DB+Redis); a production deployment must add firewall/proxy
   rules blocking non-public destinations from the worker.
3. **Docker runtime verified in CI** (above); a production host
   still needs the egress firewall in item 2.
4. Signed download URLs and the retention sweeper shipped in
   v1.1.0 (see SECURITY.md); the egress firewall in item 2 remains
   operator-applied infrastructure, with guidance now documented.
