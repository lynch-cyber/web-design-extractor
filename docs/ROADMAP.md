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
- [ ] Signed short-lived download URLs; export/job retention sweeper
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

## Milestone 5 — Agent Skills (instructions only today)

- [x] Skill files: extract, analyze, recreate (`skills/`)
- [ ] Skills validated end-to-end against a real MCP server
- [ ] Client setup guides beyond REST (see
      [`CLIENT-SETUP.md`](CLIENT-SETUP.md))

## Production hardening (cross-cutting)

- [ ] Infrastructure egress firewall/proxy for the worker
      (DNS-rebinding TOCTOU mitigation)
- [ ] S3-compatible storage implementation
- [ ] Load/security testing, audit logging
