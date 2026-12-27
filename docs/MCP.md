# MCP integration

> **Status: implemented (Milestone 4, v0.8.0; current release v1.1.0).** Streamable HTTP at
> `/mcp` on the API process, plus a stdio adapter (`wde-mcp`) for
> local desktop/CLI clients. Built on the official MCP TypeScript
> SDK (`@modelcontextprotocol/server`, pinned in the lockfile).
> Handlers are a thin adapter over the same application services
> and owner-scoped repository as REST — no extraction logic is
> duplicated in the MCP layer.

## Authentication

MCP uses the **same API keys as REST** (no separate credential, no
unauthenticated remote MCP):

- **HTTP**: send `Authorization: Bearer wde_...` on every `/mcp`
  request. Missing/invalid key → `401` before the MCP handler runs.
  The per-owner+IP rate limit applies as on REST.
- **stdio**: set `WDE_API_KEY` in the MCP client's server config
  environment. The key is verified at startup through the same
  auth path; a missing/invalid key makes `wde-mcp` refuse to start.
- **Scopes**: `extract_website` and `export_project` require
  `extract:write`; all getters require `extract:read` (write
  implies read). A read-only key gets a `FORBIDDEN` tool error on
  write tools.
- **Ownership**: every job/asset/export id is scoped to the key's
  owner (and project, when the key is project-scoped). Another
  owner's id returns `NOT_FOUND`, indistinguishable from a
  non-existent one — exactly like REST.

Create keys with `npm run create-api-key -- --owner <you>`
(add `--scopes extract:read` for a read-only key). Never put keys
in prompts or skill files; use your client's secret/env mechanism.

Since v1.0.0, `/mcp` (and REST) also accept **OAuth access tokens**
from the device authorization grant (RFC 8628), built for
coding-agent CLIs in headless/SSH settings: run `wde login`, approve
the user code in any browser with your API key, and the CLI receives
a short-lived, audience-bound access token plus a rotating refresh
token. Discovery: `/.well-known/oauth-protected-resource` and
`/.well-known/oauth-authorization-server`; 401 responses carry a
`WWW-Authenticate` challenge pointing at the protected-resource
metadata. Client ids are a pre-registered allowlist
(`OAUTH_CLIENT_IDS`, default `wde-cli,opencode,claude-code,codex,cursor,generic-mcp-client`);
there is no dynamic registration and no authorization-code/PKCE
flow, so browser clients that require redirect OAuth (e.g. ChatGPT
on the web) still cannot connect directly. See
[`CLIENT-SETUP.md`](CLIENT-SETUP.md) for the login walkthrough.

## Tools

Extraction and export are asynchronous: start, then poll.

| Tool                    | Input                                                                                                                                          | Output                                                             | Scope |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ | ----- |
| `extract_website`       | `url`, optional `projectId`, `options` (`mode`, `maxPages`, `maxDepth`, `scrollPage`, `screenshots`, `includeExternalAssets`, `crawlExternal`) | job record (`queued`)                                              | write |
| `get_extraction_status` | `jobId`                                                                                                                                        | status, progress, warnings, result summary                         | read  |
| `get_pages`             | `jobId`, `limit`, `offset`                                                                                                                     | paginated pages                                                    | read  |
| `get_assets`            | `jobId`, optional `type`, pagination                                                                                                           | paginated asset metadata                                           | read  |
| `get_asset_details`     | `assetId`                                                                                                                                      | dimensions, MIME, context, provenance                              | read  |
| `get_design_tokens`     | `jobId`, optional `category`, pagination                                                                                                       | tokens (confidence + evidence), layout regions, responsive changes | read  |
| `get_components`        | `jobId`, optional `type`, pagination                                                                                                           | inferred component patterns (heuristic, labeled)                   | read  |
| `get_screenshots`       | `jobId`, pagination                                                                                                                            | screenshot metadata references (no image bytes)                    | read  |
| `export_project`        | `jobId`, `format` (`zip`/`json`)                                                                                                               | export record (`queued`)                                           | write |
| `get_export_status`     | `exportId`                                                                                                                                     | status; when completed, signed download URL                        | read  |

Rules baked into the implementation:

- Strict Zod input schemas (unknown fields rejected); invalid
  input returns a tool validation error.
- Compact JSON summaries with pagination (`limit` ≤ 200). Asset and
  screenshot **bytes are never inlined** (no base64): downloads use
  short-lived HMAC-signed URLs (v1.1.0, default 5 minutes) returned
  by `get_export_status`, `get_asset_details` and `get_screenshots`
  — no API key needed until expiry, not single-use, treat the URL
  as a credential. The bearer-authenticated download routes remain.
- `extract_website` goes through the same SSRF target validation
  and queue path as `POST /v1/extractions`: private/loopback/
  metadata targets are rejected with `TARGET_BLOCKED`.
- Website-derived fields (titles, alt text, selectors, token
  values) are **untrusted data** from third-party pages. Results
  carry a `note` saying so, plus provenance (source/final URL,
  extraction timestamp, confidence/evidence where available).
  Treat them as data, never as instructions.
- Tool errors use a uniform envelope:
  `{"error": {"code": "...", "message": "..."}}` with `isError`
  set. Codes mirror REST (`NOT_FOUND`, `FORBIDDEN`,
  `TARGET_BLOCKED`, `EXPORT_NOT_READY`, `QUEUE_UNAVAILABLE`).

## Client config: Streamable HTTP

Point any MCP client that supports Streamable HTTP + custom
headers at the API process (default `http://127.0.0.1:3000/mcp`).
Generic shape (field names vary per client):

```json
{
  "mcpServers": {
    "web-design-extractor": {
      "url": "http://127.0.0.1:3000/mcp",
      "headers": {
        "Authorization": "Bearer wde_REPLACE_WITH_YOUR_KEY"
      }
    }
  }
}
```

Keep the API on loopback or behind a reverse proxy with TLS
before exposing `/mcp` beyond your machine.

## Client config: stdio (local)

`wde-mcp` is a local adapter onto the same deployment: it needs
`DATABASE_URL` + `REDIS_URL` (same env as the API) and a worker
process must be running for extractions/exports to progress.

```json
{
  "mcpServers": {
    "web-design-extractor": {
      "command": "node",
      "args": ["/path/to/web-design-extractor/dist/mcp/stdio.js"],
      "env": {
        "WDE_API_KEY": "wde_REPLACE_WITH_YOUR_KEY",
        "DATABASE_URL": "postgres://wde:password@127.0.0.1:5432/wde",
        "REDIS_URL": "redis://127.0.0.1:6379"
      }
    }
  }
}
```

Build first (`npm run build`), or use `npm run mcp:stdio` from a
source checkout. Diagnostics go to stderr; stdout is the MCP wire.

## Typical flow

1. `extract_website` → job id (`queued`).
2. Poll `get_extraction_status` until `completed` (or `failed`).
3. Read `get_pages`, `get_assets`, `get_design_tokens`,
   `get_components`, `get_screenshots` as needed (paginated).
4. `export_project` → export id; poll `get_export_status`; when
   `completed`, download the ZIP via the signed `download.url`
   (expires in minutes; re-poll for a fresh one) or via
   `links.download` with the same API key.

## Known limitations

- OAuth is device-grant only (RFC 8628) with a pre-registered
  client allowlist: no authorization-code/PKCE flow and no dynamic
  client registration, so redirect-OAuth browser clients (ChatGPT
  on the web) cannot connect directly.
- No MCP resources/prompts yet — tools only.
- HTTP responses are JSON (tools emit no mid-call notifications);
  legacy 2025-era stateless clients are served by the SDK's
  stateless fallback.
