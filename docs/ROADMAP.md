# Roadmap

Milestone numbering follows the brief
([`CODING-AGENT-BRIEF.md`](CODING-AGENT-BRIEF.md)). Honest per-item
status lives in [`IMPLEMENTATION-STATUS.md`](IMPLEMENTATION-STATUS.md).

## Milestone 1 — Reliable extraction engine (v0.6.0)

- [x] Core extractor library + CLI (render, scroll, discovery,
      streaming downloads, dedupe, screenshots, manifest + ZIP)
- [x] SSRF guard: default-deny DNS/IP policy, per-request and
      per-redirect revalidation
- [x] PostgreSQL persistence with explicit numbered migrations,
      owner-scoped repository, hash-only API keys
- [x] BullMQ async jobs + worker (retries, cancellation, timeout,
      concurrency), async exports
- [x] REST API: 202 create, status/list/cancel, paginated
      pages/assets/screenshots, export + download, health/readiness,
      auth + scopes, rate limit, CORS deny-by-default, OpenAPI
- [x] Bounded same-origin crawl with skipped-link reasons
- [x] Manifest schemaVersion "1.0" + structured ZIP layout
- [x] Deterministic fixture test suite (embedded Postgres/Valkey)
- [x] Dockerfile (multi-stage) + compose stack + CI + formatter
- [x] Docker build/compose smoke verified in GitHub Actions CI
      (2026-12-27; no Docker on the dev machine)
- [x] Signed short-lived download URLs; export/job retention sweeper (v1.1.0)
- [ ] Metrics endpoint (queue depth, duration, failure rate, bytes)

## Milestone 2 — Visual intelligence (v0.7.0)

- [x] Design tokens (color, typography, spacing, radius, shadow,
      breakpoints, CSS custom properties) with confidence + evidence;
      semantic color names only with supporting evidence
- [x] Layout-region and component heuristics (inferred visual
      patterns, deduplicated with counts)
- [x] Responsive comparison (desktop vs mobile, observed changes)
- [x] Design/components REST endpoints over that data
- [x] Persisted (migration 0003) + manifest/ZIP design-system JSON

## Milestone 3 — REST API

- [x] Core extraction/export API (delivered with Milestone 1)
- [x] Design/components endpoints (delivered with Milestone 2)

## Milestone 4 — MCP server (v0.8.0)

- [x] Streamable HTTP transport (`/mcp`) + 10 brief §8 tools over
      shared services, strict Zod inputs, paginated compact output
- [x] stdio adapter for local clients (`wde-mcp`)
- [x] Auth: same Bearer API keys + scopes + owner scoping as REST;
      no unauthenticated remote MCP (OAuth 2.1 not implemented)

## Milestone 5 — Agent Skills (v0.9.0)

- [x] Skill files: extract, analyze, recreate (`skills/`), real
      working guides mapped to the 10 MCP tools + REST fallback,
      with rights/safety boundaries
- [x] Automated skill validation (`test/skills.test.ts`):
      frontmatter, trigger descriptions, tool/endpoint existence
      against the real registry/routes, secret-pattern scan
- [x] Skills workflow validated end-to-end against the real MCP
      stdio server process in `npm run smoke` (fixture extraction
      -> design/components -> export); not tested inside real
      ChatGPT/Claude Code/Cursor apps
- [x] Per-client setup guides: Claude Code, Codex, Cursor,
      ChatGPT (web limitation documented), generic MCP clients,
      skill installation (see [`CLIENT-SETUP.md`](CLIENT-SETUP.md))

## OAuth device grant for coding-agent CLIs (v1.0.0)

- [x] RFC 8628 device authorization grant: device_authorization /
      verification page / token / revocation endpoints, discovery
      metadata (RFC 8414/9728), `WWW-Authenticate` challenge
- [x] Pre-registered client allowlist (no dynamic registration);
      approval with the owner's API key, scopes capped by that key
- [x] Opaque hashed tokens: short-lived audience-bound access
      tokens, rotating refresh tokens with family revocation on
      reuse; REST + MCP accept API key or OAuth token
- [x] `wde login` / `wde logout` CLI helper for CLIs without native
      device-grant support
- [ ] Authorization-code + PKCE flow (browser clients / ChatGPT
      web) — deliberately out of scope for this release

## Production hardening (v1.1.0)

- [x] HMAC-signed short-lived download URLs (exports/assets,
      MCP-returned), `WDE_SIGNING_SECRET` required in production
- [x] Retention sweeper (worker-periodic + `wde sweep`): expired
      exports, old terminal extractions + files, stale OAuth rows
- [x] Egress firewall guidance documented (operator-applied;
      compose alone does not enforce it) + compose log rotation /
      resource limits on data services
- [ ] Infrastructure egress firewall/proxy actually deployed
      (DNS-rebinding TOCTOU mitigation) — operator responsibility
- [ ] S3-compatible storage implementation
- [ ] Load/security testing, audit logging
