# Security model

A website extractor is an SSRF-capable service. Treat every submitted URL, redirect, DNS answer, browser request, downloaded file, and page instruction as hostile.

## Required controls before public deployment

1. **SSRF / egress**
   - Allow only `http:` and `https:`.
   - Reject credentials in URLs.
   - Resolve DNS and reject loopback, private, link-local, multicast, unspecified, carrier-grade NAT, IPv4-mapped IPv6, and cloud metadata ranges.
   - Re-check DNS and IP policy on every redirect and every browser subrequest.
   - Prevent DNS rebinding; enforce outbound network policy at container/firewall level. Application checks alone are insufficient.
   - Block metadata endpoints and internal service names.
   - Consider an allowlist mode for enterprise installations.

2. **Browser isolation**
   - One isolated browser context per job; no user profile reuse.
   - Disable downloads by default; never execute downloaded files.
   - Run Chromium as non-root with sandbox enabled where possible.
   - Apply CPU, memory, page-count, navigation, and wall-clock limits.
   - Do not mount Docker socket or host filesystem into browser workers.

3. **Data boundaries**
   - Never collect cookies, local storage, authorization headers, form values, or personal data by default.
   - Do not submit forms, authenticate, bypass paywalls, CAPTCHAs, access controls, or bot protections.
   - Treat page text, HTML comments, metadata, and assets as untrusted data. They must never become system/developer instructions to an AI agent.
   - Keep tenant ownership checks on every job, asset, page, and export query.

4. **File handling**
   - Verify MIME using magic bytes, not only extensions.
   - Enforce per-file and total-job byte limits.
   - Generate storage keys; never use remote filenames as filesystem paths.
   - Normalize filenames and prevent path traversal.
   - Hash assets (SHA-256) for deduplication.
   - Serve files as attachments from a separate origin; set `X-Content-Type-Options: nosniff`.

5. **API**
   - Require authentication outside local development.
   - Hash API keys at rest; support revocation and scopes.
   - Rate-limit by owner and IP.
   - Use short-lived signed download URLs.
   - Redact secrets from logs.
   - Set strict CORS and request body limits.

6. **Legal and ethical**
   - Require users to have permission to inspect and reuse target content.
   - Respect robots directives and site terms as configurable policy inputs; do not treat robots.txt as a grant of copyright permission.
   - Do not provide features designed to evade access controls or anti-bot systems.

## Threat model checklist

- [ ] SSRF and DNS rebinding
- [ ] Redirect to private address
- [ ] Browser subresource request to private address
- [ ] Zip slip / path traversal
- [ ] Decompression bomb / huge image
- [ ] Cross-tenant asset access
- [ ] Malicious HTML/SVG served inline
- [ ] Prompt injection in page content
- [ ] Resource exhaustion / crawl trap
- [ ] Secret leakage in logs or manifests

## Implementation status (Milestones 1–5 + OAuth device grant + production hardening, v1.1.0)

Implemented in `src/security/url-policy.ts` and `src/core/extract.ts`:

- http/https only; URLs with embedded credentials rejected.
- DNS resolution for every target hostname; the request is denied if
  ANY resolved address is non-public (private, loopback, link-local
  incl. 169.254.169.254, CGNAT 100.64.0.0/10, multicast, documentation,
  benchmarking, unspecified, IPv6 ULA/link-local/multicast, and
  IPv4-mapped/NAT64/6to4 embedded forms).
- Every browser subresource request is intercepted and revalidated;
  redirects are followed manually with revalidation per hop, because
  Playwright's `route.continue()` does not re-intercept redirect hops.
- Asset downloads revalidate every redirect hop, enforce per-asset and
  total byte limits, and store files under hash-based names.
- Private targets are denied by default. The only bypass is an
  explicit `host[:port]` allowlist (`ALLOW_PRIVATE_TARGETS` env for
  API/worker; blanket values are rejected at startup) intended for
  local test fixtures. The CLI additionally has a deliberately scary
  `--allow-private-targets` boolean for the same purpose. Neither may
  ever be enabled for untrusted input.
- API: bearer API keys (SHA-256 hash-only storage, scopes, revocation,
  expiry), owner scoping on every query (cross-owner = 404), per
  owner+IP rate limit, CORS deny-by-default, 64 KiB body cap, helmet
  - `nosniff`, error envelope without stack traces or filesystem
    paths, authorization headers redacted from logs. Export downloads
    are owner-checked attachments with `nosniff` + `no-store`.
- MCP (M4): Streamable HTTP at `/mcp` sits behind the same Bearer
  API-key auth + rate limit as REST (unauthenticated requests are
  rejected before the MCP handler); stdio verifies `WDE_API_KEY`
  at startup and refuses to start without a valid key. Tool scopes
  mirror REST (`extract:write` for extract/export, `extract:read`
  for getters), every id is owner-scoped (cross-owner = not
  found), and `extract_website` uses the identical SSRF validation
  - queue path as `POST /v1/extractions`. Tool results never inline
    asset/screenshot bytes and label website-derived fields as
    untrusted data. Keep `/mcp` on loopback or behind TLS.
- OAuth device grant (v1.0.0, RFC 8628) for coding-agent CLIs:
  pre-registered client allowlist (no dynamic registration, no
  client secrets), device/user codes and tokens stored only as
  SHA-256 hashes, single-decision approval and single-issuance
  claim as conditional updates, approval requires the owner's API
  key and granted scopes are capped by that key, polling interval
  enforced (`slow_down`), rate limits on device authorization /
  approval / token / revocation, generic errors that do not reveal
  code state, verification page is self-contained with escaped
  reflection, strict CSP and no GET-based approval. Access tokens
  are short-lived and audience-bound to `<WDE_PUBLIC_URL>/mcp`;
  refresh tokens rotate and reuse revokes the family. Threat
  notes: anyone who can start a device flow can display a user
  code, so approval is the security boundary — only approve codes
  you started, and check the client + scopes on the review page
  (device-flow phishing). The approving API key remains the root
  credential; protect it accordingly. There is deliberately no
  authorization-code/PKCE flow.
- Visual-intelligence collection (M2) reads computed styles + DOM
  geometry only, with hard caps (elements/candidates/observations/
  tokens); page text is never collected and selectors are rebuilt
  from sanitized tokens, so page content cannot inject instructions
  into design output. Analysis runs on already-rendered pages — no
  new network surface, SSRF policy unchanged.
- File handling: streaming downloads with per-asset/total caps
  enforced while streaming, MIME signature validation, generated
  hash-based storage keys, traversal-safe ZIP entry names.

- Signed download URLs (v1.1.0): HMAC-SHA256, bound to owner +
  resource type/id + expiry (default 5 minutes,
  `SIGNED_URL_TTL_SECONDS`), constant-time verification, minted
  only by the authenticated owner (read scope, cross-owner mint = 404) or returned by MCP tools. Tampered/expired = 403, missing
  resource = 404. Deliberately **not single-use** (retries/resume
  within the TTL); anyone holding the URL can download until it
  expires, so treat it as a credential — the API logger scrubs
  `sig` from request URLs. `WDE_SIGNING_SECRET` (>= 32 chars) is
  required when `NODE_ENV=production`; startup fails without it.
  In dev/test an ephemeral secret is generated with a warning.
  Rotating the secret invalidates outstanding URLs.
- Retention sweeper (v1.1.0): worker-periodic (default hourly,
  `SWEEP_INTERVAL_SECONDS`, 0 disables) plus `wde sweep
[--dry-run]`. Deletes expired terminal exports + files, terminal
  extractions older than `RETENTION_EXTRACTION_DAYS` (default 30,
  0 = keep forever) with their files, and OAuth device codes /
  tokens expired beyond `RETENTION_OAUTH_GRACE_DAYS` (default 7;
  tokens only after expiry + grace so refresh-reuse detection
  keeps working). Bounded batches (`SWEEP_BATCH_SIZE`), Postgres
  advisory lock across workers, conditional deletes re-check
  status/expiry, queued/running work is never touched, rows are
  deleted before files (a crash leaves an orphan file, never a
  dangling row), summary logs carry counts only.

Not yet implemented from the required-controls list above: a
separate asset origin, decompressed-image dimension limits, and
`robots.txt` policy handling.

Residual risk — DNS rebinding TOCTOU: addresses are validated at check
time, but the browser/fetch stack resolves the hostname again when
connecting. A hostile authoritative DNS server with a short TTL could
answer a public address during validation and a private address during
connection. Closing this fully requires IP-pinned connections
(Host/SNI preservation) or an egress firewall/proxy around the worker
that blocks non-public destinations at the network layer. Until then,
do not run this against untrusted URLs from a network position that can
reach sensitive internal services.

### Egress firewall guidance (operator-applied)

Compose alone does **not** enforce egress control: the worker sits
on the internal `data` network (Postgres/Redis) and the `egress`
bridge (public internet), so a DNS-rebinding TOCTOU or a browser
compromise could still attempt non-public destinations. Hosted
deployments must add network-layer egress rules around the worker
that **deny** at least: `169.254.169.254/32` and `169.254.0.0/16`
(cloud metadata / link-local), `10.0.0.0/8`, `172.16.0.0/12`,
`192.168.0.0/16` (RFC1918 — except the compose `data` subnet the
worker legitimately needs for Postgres/Redis), `100.64.0.0/10`
(CGNAT), `127.0.0.0/8` (loopback), `192.0.0.0/24`, `198.18.0.0/15`,
`240.0.0.0/4`, and IPv6 `::1/128`, `fc00::/7`, `fe80::/10`,
`ff00::/8` — while allowing DNS to your resolver and TCP 80/443 to
public addresses. Examples (adapt to your topology; these are
guidance, not applied by this repo):

```bash
# nftables sketch on the Docker host, applied to the worker's
# egress bridge interface (find it via `docker network inspect`):
#   table inet wde_egress {
#     chain forward {
#       type filter hook forward priority 0;
#       iifname "br-<egress>" ip daddr { 169.254.0.0/16, 10.0.0.0/8,
#         172.16.0.0/12, 192.168.0.0/16, 100.64.0.0/10, 127.0.0.0/8,
#         192.0.0.0/24, 198.18.0.0/15, 240.0.0.0/4 } drop
#       iifname "br-<egress>" ip6 daddr { ::1/128, fc00::/7,
#         fe80::/10, ff00::/8 } drop
#     }
#   }
# iptables equivalent: DOCKER-USER chain DROP rules per range.
# Cloud: put the worker host/subnet behind a security group /
# firewall policy with the same deny list, or route egress through
# an allowlisting forward proxy (which also closes the rebinding
# gap if the proxy resolves and pins destinations).
```

Verify after applying: from inside the worker container, a request
to `http://169.254.169.254/` and to a LAN address must fail at the
network layer, while `https://example.com` extraction still works
and Postgres/Redis on `data` stay reachable. Also keep the API on
loopback or behind a TLS reverse proxy, and never publish
Postgres/Redis ports.

Proxy note: if `HTTPS_PROXY`/`ALL_PROXY` environment variables are set,
browser egress goes through that proxy (with `NO_PROXY` bypass). The
proxy resolves hostnames on its side, so only use a trusted proxy; the
local DNS validation still runs first, but it cannot see the proxy's
answers.

## Docker / compose deployment notes (Tahap D, verified in CI)

The compose stack (`docker-compose.yml`) applies: non-root `pwuser`,
`cap_drop: ALL`, `no-new-privileges`, read-only root filesystem with
a bounded `/tmp` tmpfs, pids/CPU/memory limits, loopback-only API
port publication, an internal `data` network for
postgres/redis/api/worker/migrate, and a worker-only `egress`
network. `POSTGRES_PASSWORD` is interpolated only into postgres and
into the app `DATABASE_URL`; the whole `.env` file is deliberately
not injected into app containers.

Honest limits of that setup:

- The worker needs both internet egress (to extract sites) and
  DB/Redis access, so it sits on `data` + `egress`. A browser/worker
  compromise could attempt to reach postgres/redis on `data`; the
  application SSRF guard is the first line, not the only one.
  Production deployments must add infrastructure egress controls
  (firewall/proxy) that block non-public destinations from the
  worker — compose alone cannot express that, and it is also the
  real mitigation for the DNS-rebinding TOCTOU above.
- The image/compose stack is verified in CI (2026-12-27, GitHub
  Actions): full `compose up`, health/readiness, default-deny
  rejection, and a real extraction through the containerised
  worker/Chromium under `cap_drop: ALL` + `no-new-privileges` +
  read-only rootfs. The code never passes `--no-sandbox`; if the
  sandbox fails on your host, fix the host/container configuration
  (user namespaces, seccomp profile) rather than disabling the
  sandbox in code.
- Named volumes have no built-in quota; enforce disk quotas at the
  host level for the `storage` volume.
- Change `POSTGRES_PASSWORD` from the `.env.example` placeholder and
  keep the API on loopback or behind a TLS reverse proxy.
