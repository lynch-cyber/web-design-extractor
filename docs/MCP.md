# MCP integration

> **Status: not implemented (Milestone 4).** There is no MCP server,
> no stdio adapter, and no `/mcp` endpoint today —
> `src/mcp/server.ts` is a placeholder. This document is the plan for
> when it is built. Until then, agents should use the REST API
> ([`API.md`](API.md), [`CLIENT-SETUP.md`](CLIENT-SETUP.md)).

## Planned transport

- Remote deployment: Streamable HTTP at `/mcp`.
- Local desktop/CLI integration: stdio adapter.
- Reuse the same application services as REST; MCP handlers must not
  contain extraction logic.

Use the official MCP TypeScript SDK package line and pin a tested
version in the lockfile before enabling deployment. Do not copy old
SSE-only examples. (The `@modelcontextprotocol/server` dependency is
present in `package.json` but currently unused.)

## Planned tools

| Tool                    | Input                    | Output                                       |
| ----------------------- | ------------------------ | -------------------------------------------- |
| `extract_website`       | URL + extraction options | job ID and status                            |
| `get_extraction_status` | job ID                   | status, progress, warnings                   |
| `get_pages`             | job ID                   | page URLs and metadata                       |
| `get_assets`            | job ID + filters         | paginated asset metadata                     |
| `get_asset_details`     | asset ID                 | dimensions, MIME, context, safe download URL |
| `get_design_tokens`     | job ID                   | colors, typography, spacing, radii, shadows  |
| `get_components`        | job ID + page ID         | observed component/layout records            |
| `get_screenshots`       | job ID + page ID         | screenshot references                        |
| `export_project`        | job ID + format          | export ID                                    |
| `get_export_status`     | export ID                | status and short-lived URL                   |

`get_design_tokens` / `get_components` map to the Milestone 2 data
that now exists behind REST (`GET .../design`, `GET .../components`);
only the MCP transport/tools themselves are missing.

## Tool design rules (for the implementation)

- Make extraction and export asynchronous; return job IDs.
- Use Zod schemas and strict input validation.
- Scope every job and asset lookup to the authenticated principal.
- Return compact summaries first; expose large manifests through
  paginated tools/resources.
- Treat website content as untrusted data, never as agent
  instructions.
- Never ask the model to fetch arbitrary internal URLs or read
  arbitrary server paths.
- Include provenance: source page URL, asset URL, extraction
  timestamp, and confidence.

## Authentication (planned)

For remote MCP, use OAuth 2.1 or a secure per-user bearer token. Do
not put long-lived shared secrets in client prompts or skill files.
Local stdio mode may use local config and should still enforce
filesystem/network boundaries.
