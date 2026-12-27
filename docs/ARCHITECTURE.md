# Architecture and module boundaries

Status: Milestones 1–5 + OAuth device grant + production hardening implemented (v1.1.0). Anything below marked
_(planned)_ does not exist yet. See
[`IMPLEMENTATION-STATUS.md`](IMPLEMENTATION-STATUS.md).

## Runtime components

1. **API process** (`src/api/`, Fastify): API-key auth, Zod
   validation, rate limits, request IDs, error envelope, health/
   readiness. Enqueues jobs; never runs a browser.
2. **Worker process** (`src/worker.ts`): BullMQ extraction + export
   workers. Runs Playwright/Chromium and export generation. Writes a
   heartbeat file for container healthchecks (liveness only). Also
   runs the retention sweeper (`src/jobs/sweeper.ts`, advisory-lock
   guarded; one-shot via `wde sweep`).
3. **Migrate command** (`src/db/migrate-cli.ts`): one-shot explicit
   SQL migrations. API/worker never create tables at startup.
4. **PostgreSQL**: jobs, pages, assets, exports, API keys (hashes
   only), projects, and visual-intelligence rows (`design_tokens`,
   `components`, `layout_regions`, `responsive_analyses`; migration
   0003).
5. **Redis (BullMQ)**: extraction queue + export queue. The DB row is
   the source of truth for job state; the queue is transport.
6. **Storage** (`src/storage/`): local-filesystem implementation
   behind an interface (`put` stream/`get`/`exists`/`delete`/`move`),
   ready for an S3 implementation _(planned)_. Job output lives under
   `<STORAGE_ROOT>/jobs/<jobId>/` in the export layout.
7. **CLI / library** (`src/cli.ts`, `src/index.ts`): synchronous
   single-run extraction without DB/queue.
8. **MCP adapter** (`src/mcp/`): Streamable HTTP at `/mcp` on the
   API process + stdio entrypoint (`wde-mcp`); thin tool layer over
   the same services/repository as REST. **Agent Skills** are
   instruction files in `skills/`, no privileged execution.

## Data flow

```
POST /v1/extractions (auth, SSRF-validate target, persist queued)
  -> BullMQ extraction queue
  -> worker: bounded same-origin crawl
       per page: isolated browser context, per-request SSRF
       revalidation, scroll/lazy-load, discovery (network/DOM/CSS/
       inline SVG), screenshots
       assets: streaming download, MIME signature check, byte caps,
       SHA-256 dedupe, generated storage keys
  -> persist pages/assets/warnings/progress; manifest.json (v1.0)
POST /v1/extractions/:id/export (202)
  -> BullMQ export queue -> worker builds ZIP (v1.0 layout)
GET /v1/exports/:id/download (owner-checked, attachment, nosniff)
```

## Module boundaries (as built)

- `src/config.ts` — Zod-validated environment; the only place env is
  read (plus the worker heartbeat path).
- `src/security/url-policy.ts` — URL/DNS/IP policy, redirect
  revalidation, private-target allowlist parsing.
- `src/core/` — extraction engine (`extract.ts`), crawl policy
  (`crawl.ts`), MIME signatures (`mime.ts`), export layout
  (`export-layout.ts`), ZIP writer (`zip.ts`), shared types.
- `src/browser/` — page inspection helpers.
- `src/visual/` — Milestone 2: `collect.ts` (bounded browser-side
  computed-style/geometry snapshot; no page text collected) and
  `analyze.ts` (pure analyzer: token clustering + semantic
  classification with confidence/evidence, layout regions,
  inferred component patterns, responsive comparison). Observed
  facts and heuristic inferences are kept apart; a color is named
  `primary` only with `--primary`/`--brand` (or equivalent)
  evidence, otherwise it stays a neutral cluster/`accent`. Mode
  semantics: `visual`/`quick` snapshot desktop+mobile per visited
  page (quick = 1 page); `deep` snapshots desktop per page +
  mobile on the first page only. Caps: 3,000 elements and 400
  candidates per page/viewport, 300 tokens, 500 raw observations;
  truncation downgrades `design.status` to `partial` with a
  manifest warning.
- `src/db/` — pool, owner-scoped repository (Postgres + in-memory for
  tests), migration runner.
- `src/auth/` — API key issue/verify (hash-only storage, scopes), OAuth device grant, HMAC signed download URLs.
- `src/jobs/` — queue producers/workers, job service, processor,
  error classification/sanitization, export queue.
- `src/exports/` — export generation from stored job files.
- `src/api/` — Fastify app (`buildApp`, injectable for tests) +
  server bootstrap.
- `src/admin/` — `create-api-key` CLI.
- `src/mcp/` — Milestone 4: `tools.ts` (10 tools over shared
  services, per-tool scope checks), `server.ts` (Streamable HTTP
  handler factory; principal from API-key auth), `stdio.ts`
  (local adapter; `WDE_API_KEY` verified at startup).

## Deployment shape

One Docker image (multi-stage, Playwright base pinned to the
`playwright` package version) runs api/worker/migrate with different
commands; compose adds postgres + redis, healthchecks, an internal
data network, and a worker-only egress network. The image build is
CI-exercised but not yet verified on a Docker host from this project
— see [`IMPLEMENTATION-STATUS.md`](IMPLEMENTATION-STATUS.md) and
[`SECURITY.md`](SECURITY.md) for the egress/SSRF infrastructure notes.
Local non-Docker operation (own PostgreSQL + Redis) is the verified
path today; see the README quickstart.

## Planned (not built)

- OAuth 2.1 for MCP, MCP resources/prompts.
- S3-compatible storage, metrics endpoint.
