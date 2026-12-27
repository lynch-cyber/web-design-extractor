# REST API

Async extraction jobs over HTTP. Machine-readable contract:
[`openapi.yaml`](../openapi.yaml) (kept in sync with actual behavior).

Base URL default: `http://127.0.0.1:3000` (`HOST`/`PORT`). The API
process requires `DATABASE_URL` + `REDIS_URL` and a migrated database;
extraction runs in the separate worker process:

```bash
npm run migrate
npm run worker          # terminal 1: BullMQ worker
npm run dev             # terminal 2: API (or: npm run build && npm start)
```

## Authentication

Every `/v1/*` endpoint requires an API key:

```
Authorization: Bearer wde_<prefix>_<secret>
```

Create the first key with the admin CLI (the raw key is printed once;
only its SHA-256 hash is stored — there is no recovery):

```bash
npm run create-api-key -- --owner alice
npm run create-api-key -- --owner alice --label ci --scopes extract:read
npm run create-api-key -- --owner alice --project <project-uuid> --expires-days 90
```

Scopes:

| Scope           | Allows                                                       |
| --------------- | ------------------------------------------------------------ |
| `extract:read`  | Read jobs/pages/assets/screenshots/exports, download exports |
| `extract:write` | Create/cancel extractions, create exports (implies read)     |

Missing/malformed/revoked/expired key → `401 UNAUTHORIZED`.
Insufficient scope → `403 FORBIDDEN`. Resources owned by someone else
(or outside a project-scoped key's project) → `404 NOT_FOUND`,
indistinguishable from non-existent. Malformed UUIDs in paths → `400`.

Requests are rate-limited per owner + IP (`RATE_LIMIT_MAX` per
`RATE_LIMIT_WINDOW_SECONDS`, default 120/60s) → `429 RATE_LIMITED`.
CORS is deny-by-default; set `CORS_ALLOWED_ORIGINS` to exact origins
to allow browser callers. Request bodies are capped at 64 KiB.

## Errors

Every error uses the same envelope, and every response carries an
`x-request-id` header matching `requestId`:

```json
{
  "error": {
    "code": "TARGET_BLOCKED",
    "message": "Target URL was rejected by the network policy.",
    "requestId": "req_..."
  }
}
```

Codes: `INVALID_REQUEST` (400), `UNAUTHORIZED` (401), `FORBIDDEN`
(403), `TARGET_BLOCKED` (403, SSRF policy), `NOT_FOUND` (404),
`EXPORT_NOT_READY` (409), `EXPORT_EXPIRED` / `EXPORT_UNAVAILABLE`
(410), `PAYLOAD_TOO_LARGE` (413), `RATE_LIMITED` (429),
`EXPORT_FAILED` / `INTERNAL_ERROR` (500), `QUEUE_UNAVAILABLE` (503).

## Health

```bash
curl http://127.0.0.1:3000/health   # liveness, no auth
curl http://127.0.0.1:3000/ready    # database + queue + worker count
```

`/ready` (alias `/health/ready`) returns 200 when the database and
queue answer; `status: "degraded"` means zero workers are connected
(jobs queue but nothing processes them), 503 means not ready.

## Create extraction → 202

```bash
export WDE_API_KEY='wde_...'   # from create-api-key, shown once

curl -i -X POST http://127.0.0.1:3000/v1/extractions \
  -H "Authorization: Bearer $WDE_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"url":"https://example.com/","options":{"scrollPage":true,"screenshots":true}}'
```

Returns `202 Accepted` with the job (`id`, `status: "queued"`,
`links.self/pages/assets/screenshots`, `Location` header). Poll the
job until `status` is `completed`, `failed`, or `cancelled`.

Options (all honored): `mode` — `quick` extracts exactly one page,
`deep` crawls with a desktop screenshot per page (mobile for the
first page), `visual` crawls with desktop+mobile per page;
`maxPages` (1–`MAX_JOB_PAGES`, default 5) and `maxDepth`
(0–`MAX_CRAWL_DEPTH`, default 2) bound the same-origin crawl;
`crawlExternal: true` opts in to following links to other origins
(default same-origin only; logout/delete/purchase/checkout/form
actions and non-http links are never followed and are recorded as
skipped pages with reasons); `includeExternalAssets` (default true)
captures CDN-hosted assets; `scrollPage`/`screenshots` as before.
Unknown fields are rejected (strict schemas). `projectId` (optional
UUID) groups the job under a project owned by the key's owner.

## Read job, pages, assets, screenshots

```bash
curl http://127.0.0.1:3000/v1/extractions/<job-id> \
  -H "Authorization: Bearer $WDE_API_KEY"

curl 'http://127.0.0.1:3000/v1/extractions?status=completed&limit=20&offset=0' \
  -H "Authorization: Bearer $WDE_API_KEY"

curl 'http://127.0.0.1:3000/v1/extractions/<job-id>/assets?type=image&limit=50&offset=0' \
  -H "Authorization: Bearer $WDE_API_KEY"

curl http://127.0.0.1:3000/v1/extractions/<job-id>/pages \
  -H "Authorization: Bearer $WDE_API_KEY"

curl http://127.0.0.1:3000/v1/extractions/<job-id>/screenshots \
  -H "Authorization: Bearer $WDE_API_KEY"
```

Pagination is limit/offset everywhere (`limit` 1–200, default 50);
list responses are `{ data, pagination: { limit, offset, total } }`.
Asset `type` filter: `image|svg|font|stylesheet|script|video|audio|
other|screenshot`. Internal storage keys/paths are never returned.

## Design + components (Milestone 2)

```bash
curl "http://127.0.0.1:3000/v1/extractions/<job-id>/design?category=color" \
  -H "Authorization: Bearer $WDE_API_KEY"

curl "http://127.0.0.1:3000/v1/extractions/<job-id>/components?type=card" \
  -H "Authorization: Bearer $WDE_API_KEY"
```

`GET .../design` returns paginated design tokens (filter
`category=color|typography|spacing|radius|shadow|breakpoint|css-variable`)
plus layout regions, responsive (desktop vs mobile) changes, and the
design summary. `GET .../components` returns paginated inferred
component patterns (filter `type=button|card|navbar|hero|form|footer|input|badge`).
Every token/region/component carries `confidence` (0–1) and
`evidence` (`source`, `pageUrl`, `selector`, `property`): read
confidence as calibration, not decoration — observed facts (CSS
variables, breakpoints, computed scales) score near 1, semantic
classification (surface/accent/hero/card) scores lower, and a color
is only named `primary` with explicit `--primary`/`--brand`
evidence. Components are always `inferred: true` with label
"inferred visual pattern" — they are heuristic readings of the
rendered DOM, never the site's original framework components.
Both endpoints require `extract:read` and are owner-scoped
(cross-owner job ids are 404).

## Cancel

```bash
curl -X POST http://127.0.0.1:3000/v1/extractions/<job-id>/cancel \
  -H "Authorization: Bearer $WDE_API_KEY"
```

Idempotent: queued jobs cancel immediately, running jobs are flagged
for the worker, terminal jobs are returned unchanged (200).

## Export + download

```bash
curl -X POST http://127.0.0.1:3000/v1/extractions/<job-id>/export \
  -H "Authorization: Bearer $WDE_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"format":"zip"}'

curl http://127.0.0.1:3000/v1/exports/<export-id> \
  -H "Authorization: Bearer $WDE_API_KEY"

curl -OJ http://127.0.0.1:3000/v1/exports/<export-id>/download \
  -H "Authorization: Bearer $WDE_API_KEY"
```

Export generation is **asynchronous**: the POST returns `202` with a
`queued` export, a worker generates it, and you poll
`GET /v1/exports/<id>` until `completed` (then `links.download`
appears). `zip` contains the manifest schemaVersion "1.0" layout
under `web-design-extractor-export/` (`manifest.json`,
`pages/page-index.json`, `assets/{images,svg,fonts,stylesheets,
media}`, `screenshots/{desktop,mobile}`,
`design-system/{colors,typography,spacing,shadows,tokens}.json` —
design-system files contain the real Milestone 2 tokens with
confidence + evidence; jobs that predate M2 keep honest
`not-implemented` placeholders).
`json` is the manifest alone. Only completed jobs can be exported
(else `409 EXPORT_NOT_READY`). Exports expire after `EXPORT_TTL_HOURS`
(default 24; download then returns `410 EXPORT_EXPIRED`). Downloads
are always `Content-Disposition: attachment` with
`X-Content-Type-Options: nosniff` and `Cache-Control: private,
no-store`, owner-checked on every request — including ZIPs containing
SVG/active content.

Signed download URLs (v1.1.0): `POST /v1/exports/:id/download-url`
and `POST /v1/assets/:id/download-url` (owner-authenticated,
`extract:read`; cross-owner = 404) mint a short-lived HMAC-signed
URL (default 5 minutes, `SIGNED_URL_TTL_SECONDS`) for
`GET /v1/exports/:id/download?exp=&sig=` /
`GET /v1/assets/:id/download?exp=&sig=`, usable without a bearer
credential until expiry. The signature binds owner + resource +
expiry; tampered/expired = 403. Not single-use — treat the URL as
a credential. MCP tools return these URLs directly.
