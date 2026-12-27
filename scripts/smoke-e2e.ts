/**
 * End-to-end smoke test with REAL processes (Tahap D verification).
 *
 *   npm run build && npm run smoke
 *
 * Boots embedded PostgreSQL + Valkey (same helpers as the integration
 * tests; TEST_DATABASE_URL / TEST_REDIS_URL override), serves the
 * deterministic multi-page crawl fixture, then drives the production
 * entry points as separate processes:
 *
 *   migrate (dist) -> create-api-key (dist) -> API (dist) + worker (dist)
 *   -> POST /v1/extractions (202) -> poll completed
 *   -> GET pages/assets/screenshots/design/components (M2)
 *   -> POST export (202) -> poll completed -> GET download ZIP
 *   -> verify ZIP v1.0 layout + manifest schemaVersion
 *   -> MCP stdio (dist/mcp/stdio.js): initialize -> tools/list
 *      -> extract_website -> poll -> design/components -> export
 *      (the workflow the Agent Skills teach, Milestone 5)
 *   -> OAuth device grant: device_authorization -> approve with the
 *      API key -> token -> MCP tools/list with the access token ->
 *      revoke -> token rejected (v1.0.0)
 *   -> signed download URL: mint -> download without key -> tamper
 *      rejected -> `wde sweep --dry-run` (v1.1.0)
 *
 * Also proves default-deny: private targets that are NOT on the
 * explicit ALLOW_PRIVATE_TARGETS host:port allowlist (only the two
 * fixture origins are) are rejected with 403 TARGET_BLOCKED.
 *
 * The smoke API key is generated per run, never printed, and dies with
 * the embedded database. Exit code 0 = every assertion passed.
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { inflateRawSync } from "node:zlib";
import { startCrawlFixture } from "../test/fixture.js";
import { startTestPostgres } from "../test/helpers/test-postgres.js";
import { startTestRedis } from "../test/helpers/test-redis.js";

const execFileAsync = promisify(execFile);
const root = process.cwd();

let checks = 0;
function assert(condition: unknown, label: string): asserts condition {
  checks += 1;
  if (!condition) throw new Error(`SMOKE FAIL: ${label}`);
  console.log(`  ok ${checks}. ${label}`);
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Minimal ZIP central-directory reader (list + extract one entry). */
function readZip(buf: Buffer): Map<string, Buffer> {
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("not a ZIP (no end-of-central-directory)");
  const count = buf.readUInt16LE(eocd + 10);
  let offset = buf.readUInt32LE(eocd + 16);
  const entries = new Map<string, Buffer>();
  for (let n = 0; n < count; n += 1) {
    if (buf.readUInt32LE(offset) !== 0x02014b50)
      throw new Error("corrupt ZIP central directory");
    const method = buf.readUInt16LE(offset + 10);
    const compressedSize = buf.readUInt32LE(offset + 20);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const localOffset = buf.readUInt32LE(offset + 42);
    const name = buf.subarray(offset + 46, offset + 46 + nameLen).toString();
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const compressed = buf.subarray(dataStart, dataStart + compressedSize);
    entries.set(
      name,
      method === 8 ? inflateRawSync(compressed) : Buffer.from(compressed),
    );
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

async function main(): Promise<void> {
  for (const entry of [
    "dist/api/server.js",
    "dist/worker.js",
    "dist/mcp/stdio.js",
  ]) {
    if (!existsSync(path.join(root, entry))) {
      throw new Error(`${entry} missing — run "npm run build" first`);
    }
  }

  console.log("[smoke] starting embedded PostgreSQL + Valkey + fixture…");
  const pg = await startTestPostgres();
  const redis = await startTestRedis();
  const fixture = await startCrawlFixture();
  const storageRoot = await mkdtemp(path.join(tmpdir(), "wde-smoke-"));
  const apiPort = await freePort();
  const base = `http://127.0.0.1:${apiPort}`;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: "development",
    HOST: "127.0.0.1",
    PORT: String(apiPort),
    DATABASE_URL: pg.connectionString,
    REDIS_URL: redis.url,
    STORAGE_ROOT: storageRoot,
    QUEUE_NAME: `smoke-${Date.now()}`,
    RATE_LIMIT_MAX: "1000",
    // Shared signing secret so API-minted URLs verify (v1.1.0);
    // smoke-only throwaway, dies with the embedded database.
    WDE_SIGNING_SECRET: "smoke-only-signing-secret-0123456789abcdef",
    PUBLIC_BASE_URL: base,
    // Explicit allowlist: ONLY the two fixture origins may be private.
    ALLOW_PRIVATE_TARGETS: `${fixture.origin},${fixture.cdnOrigin}`,
  };

  const children: ChildProcess[] = [];
  const logs: string[] = [];
  const spawnLogged = (label: string, file: string): ChildProcess => {
    const child = spawn("node", [file], { cwd: root, env });
    child.stdout?.on("data", (d: Buffer) => logs.push(`[${label}] ${d}`));
    child.stderr?.on("data", (d: Buffer) => logs.push(`[${label}] ${d}`));
    children.push(child);
    return child;
  };

  try {
    console.log("[smoke] migrate (dist/db/migrate-cli.js)…");
    const migrate = await execFileAsync("node", ["dist/db/migrate-cli.js"], {
      cwd: root,
      env,
    });
    console.log(migrate.stdout.trim().replace(/^/gm, "  "));
    assert(/applied|up to date/.test(migrate.stdout), "migrations applied");

    console.log("[smoke] create-api-key (dist)…");
    const keyOut = await execFileAsync(
      "node",
      ["dist/admin/create-api-key.js", "--owner", "smoke-owner"],
      { cwd: root, env },
    );
    const apiKey = keyOut.stdout
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l.startsWith("wde_"));
    assert(apiKey, "API key issued (value not printed)");
    const auth = { authorization: `Bearer ${apiKey}` };

    console.log("[smoke] starting worker + API processes…");
    spawnLogged("worker", "dist/worker.js");
    spawnLogged("api", "dist/api/server.js");

    let health: { status?: string; version?: string } = {};
    for (let i = 0; i < 60; i += 1) {
      try {
        const res = await fetch(`${base}/health`);
        if (res.ok) {
          health = (await res.json()) as typeof health;
          break;
        }
      } catch {
        /* not up yet */
      }
      await sleep(500);
    }
    assert(
      health.status === "ok",
      `GET /health ok (version ${health.version})`,
    );

    let ready: { status?: string; checks?: { workers?: number } } = {};
    for (let i = 0; i < 60; i += 1) {
      const res = await fetch(`${base}/ready`).catch(() => null);
      if (res?.ok) {
        ready = (await res.json()) as typeof ready;
        if ((ready.checks?.workers ?? 0) >= 1) break;
      }
      await sleep(500);
    }
    assert(
      ready.status === "ready" && (ready.checks?.workers ?? 0) >= 1,
      `GET /ready ready with ${ready.checks?.workers} worker(s) connected`,
    );

    // Default-deny: private targets NOT on the allowlist -> 403.
    for (const target of [
      "http://127.0.0.1:9/admin",
      "http://169.254.169.254/latest/meta-data/",
    ]) {
      const res = await fetch(`${base}/v1/extractions`, {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ url: target }),
      });
      const body = (await res.json()) as { error?: { code?: string } };
      assert(
        res.status === 403 && body.error?.code === "TARGET_BLOCKED",
        `default-deny: POST ${target} -> 403 TARGET_BLOCKED`,
      );
    }

    console.log(`[smoke] POST extraction for fixture ${fixture.baseUrl}`);
    const createRes = await fetch(`${base}/v1/extractions`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({
        url: fixture.baseUrl,
        options: { mode: "deep", maxPages: 5, maxDepth: 2 },
      }),
    });
    const created = (await createRes.json()) as {
      id?: string;
      status?: string;
    };
    assert(
      createRes.status === 202 && created.id,
      `POST /v1/extractions -> 202 (status ${created.status})`,
    );
    const jobId = created.id as string;

    let job: { status?: string; error?: unknown; warnings?: unknown[] } = {};
    const deadline = Date.now() + 240_000;
    while (Date.now() < deadline) {
      const res = await fetch(`${base}/v1/extractions/${jobId}`, {
        headers: auth,
      });
      job = (await res.json()) as typeof job;
      if (["completed", "failed", "cancelled"].includes(job.status ?? ""))
        break;
      await sleep(1_000);
    }
    assert(
      job.status === "completed",
      `job completed (warnings: ${job.warnings?.length ?? 0})`,
    );

    const getList = async (suffix: string) => {
      const res = await fetch(
        `${base}/v1/extractions/${jobId}/${suffix}?limit=200`,
        { headers: auth },
      );
      assert(res.ok, `GET /v1/extractions/:id/${suffix} -> ${res.status}`);
      return (await res.json()) as {
        data: Record<string, unknown>[];
        pagination: { total: number };
      };
    };
    const pages = await getList("pages");
    const visited = pages.data.filter((p) => p.status === "visited");
    const skipped = pages.data.filter((p) => p.status === "skipped");
    assert(
      visited.length >= 3,
      `pages: ${pages.pagination.total} total, ${visited.length} visited, ${skipped.length} skipped (logout/checkout/etc.)`,
    );
    assert(
      fixture.hits("/logout") === 0 && fixture.hits("/checkout") === 0,
      "logout/checkout links were never requested",
    );
    const assets = await getList("assets");
    assert(
      assets.pagination.total >= 5,
      `assets: ${assets.pagination.total} stored (deduped by SHA-256)`,
    );
    const screenshots = await getList("screenshots");
    assert(
      screenshots.pagination.total >= 3,
      `screenshots: ${screenshots.pagination.total} stored`,
    );

    // Milestone 2: design tokens + inferred components via REST.
    const designRes = await fetch(
      `${base}/v1/extractions/${jobId}/design?limit=200`,
      { headers: auth },
    );
    assert(
      designRes.ok,
      `GET /v1/extractions/:id/design -> ${designRes.status}`,
    );
    const designBody = (await designRes.json()) as {
      tokens: {
        category: string;
        name: string;
        value: string;
        confidence: number;
        evidence: Record<string, unknown>;
      }[];
      pagination: { total: number };
      layoutRegions: unknown[];
      responsive: { changes: unknown[] }[];
    };
    assert(
      designBody.pagination.total > 0,
      `design tokens: ${designBody.pagination.total} stored`,
    );
    assert(
      designBody.tokens.every(
        (t) => t.confidence > 0 && t.confidence <= 1 && t.evidence?.source,
      ),
      "every design token carries confidence + evidence",
    );
    const exampleToken =
      designBody.tokens.find((t) => t.name === "primary") ??
      designBody.tokens.find((t) => t.name === "accent") ??
      designBody.tokens[0];
    console.log(
      `[smoke] example design token: ${JSON.stringify(exampleToken)}`,
    );
    const components = await getList("components");
    assert(
      components.pagination.total > 0 &&
        components.data.every(
          (c) => c.inferred === true && c.label === "inferred visual pattern",
        ),
      `components: ${components.pagination.total} inferred visual patterns`,
    );

    console.log("[smoke] POST export…");
    const exportRes = await fetch(`${base}/v1/extractions/${jobId}/export`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ format: "zip" }),
    });
    const exp = (await exportRes.json()) as { id?: string; status?: string };
    assert(
      exportRes.status === 202 && exp.id,
      `POST export -> 202 (status ${exp.status})`,
    );
    const exportId = exp.id as string;

    let exportState: { status?: string; byteSize?: number } = {};
    const exportDeadline = Date.now() + 120_000;
    while (Date.now() < exportDeadline) {
      const res = await fetch(`${base}/v1/exports/${exportId}`, {
        headers: auth,
      });
      exportState = (await res.json()) as typeof exportState;
      if (["completed", "failed"].includes(exportState.status ?? "")) break;
      await sleep(500);
    }
    assert(
      exportState.status === "completed",
      `export completed (${exportState.byteSize} bytes recorded)`,
    );

    const download = await fetch(`${base}/v1/exports/${exportId}/download`, {
      headers: auth,
    });
    assert(download.ok, `GET export download -> ${download.status}`);
    assert(
      (download.headers.get("content-type") ?? "").includes("application/zip"),
      "download content-type is application/zip",
    );
    const zipBuf = Buffer.from(await download.arrayBuffer());
    assert(zipBuf.length > 1_000, `ZIP downloaded (${zipBuf.length} bytes)`);

    const entries = readZip(zipBuf);
    const names = [...entries.keys()].sort();
    console.log(`[smoke] ZIP entries (${names.length}):`);
    for (const name of names) console.log(`  ${name}`);
    const prefix = "web-design-extractor-export/";
    for (const required of [
      `${prefix}manifest.json`,
      `${prefix}pages/page-index.json`,
      `${prefix}design-system/colors.json`,
      `${prefix}design-system/typography.json`,
      `${prefix}design-system/spacing.json`,
      `${prefix}design-system/shadows.json`,
      `${prefix}design-system/tokens.json`,
    ]) {
      assert(entries.has(required), `ZIP contains ${required}`);
    }
    assert(
      names.some((n) => n.startsWith(`${prefix}assets/images/`)),
      "ZIP contains assets/images/*",
    );
    assert(
      names.some((n) => n.startsWith(`${prefix}screenshots/desktop/`)),
      "ZIP contains screenshots/desktop/*",
    );
    assert(
      names.every(
        (n) => !n.includes("..") && !n.startsWith("/") && !n.includes("\\"),
      ),
      "no ZIP entry escapes the export root (traversal-safe)",
    );
    const manifest = JSON.parse(
      (entries.get(`${prefix}manifest.json`) as Buffer).toString("utf8"),
    ) as {
      schemaVersion?: string;
      pages?: unknown[];
      assets?: unknown[];
      design?: {
        status?: string;
        tokens?: unknown[];
        components?: unknown[];
      };
    };
    assert(
      manifest.schemaVersion === "1.0",
      `manifest schemaVersion is "1.0" (${manifest.pages?.length} pages, ${manifest.assets?.length} assets)`,
    );
    assert(
      manifest.design?.status === "complete" &&
        (manifest.design.tokens?.length ?? 0) > 0 &&
        (manifest.design.components?.length ?? 0) > 0,
      `manifest design complete (${manifest.design?.tokens?.length} tokens, ${manifest.design?.components?.length} inferred components)`,
    );
    const colorsFile = JSON.parse(
      (entries.get(`${prefix}design-system/colors.json`) as Buffer).toString(
        "utf8",
      ),
    ) as { status?: string; tokens?: unknown[] };
    assert(
      colorsFile.status === "complete" && (colorsFile.tokens?.length ?? 0) > 0,
      "design-system/colors.json contains real tokens",
    );

    // Milestone 5: the workflow the Agent Skills teach, driven
    // through the REAL MCP stdio server process (dist/mcp/stdio.js)
    // exactly as a desktop/CLI MCP client would: initialize ->
    // tools/list -> extract_website -> poll -> design/components
    // -> export_project -> get_export_status.
    console.log("[smoke] MCP stdio phase (dist/mcp/stdio.js)…");
    const mcp = spawn("node", ["dist/mcp/stdio.js"], {
      cwd: root,
      env: { ...env, WDE_API_KEY: apiKey },
    });
    children.push(mcp);
    mcp.stderr?.on("data", (d: Buffer) => logs.push(`[mcp] ${d}`));
    let mcpBuf = "";
    const mcpPending = new Map<number, (msg: Record<string, any>) => void>();
    mcp.stdout?.on("data", (d: Buffer) => {
      mcpBuf += d.toString();
      let nl: number;
      while ((nl = mcpBuf.indexOf("\n")) >= 0) {
        const line = mcpBuf.slice(0, nl).trim();
        mcpBuf = mcpBuf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as Record<string, any>;
        if (typeof msg.id === "number" && mcpPending.has(msg.id)) {
          mcpPending.get(msg.id)?.(msg);
          mcpPending.delete(msg.id);
        }
      }
    });
    let mcpNextId = 0;
    const mcpRpc = (
      method: string,
      params?: Record<string, unknown>,
    ): Promise<Record<string, any>> =>
      new Promise((resolve, reject) => {
        const id = ++mcpNextId;
        const timer = setTimeout(
          () => reject(new Error(`MCP ${method} timed out`)),
          60_000,
        );
        mcpPending.set(id, (msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
        mcp.stdin?.write(
          `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
        );
      });
    const mcpCall = async (
      name: string,
      args: Record<string, unknown> = {},
    ): Promise<Record<string, any>> => {
      const res = await mcpRpc("tools/call", { name, arguments: args });
      const result = res.result as Record<string, any>;
      assert(result && !result.isError, `MCP tool ${name} succeeded`);
      return JSON.parse(result.content[0].text as string);
    };
    const init = await mcpRpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "wde-smoke", version: "0" },
    });
    assert(init.result, "MCP stdio initialize ok");
    mcp.stdin?.write(
      `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
    );
    const toolList = await mcpRpc("tools/list");
    const toolNames = (toolList.result.tools as { name: string }[]).map(
      (t) => t.name,
    );
    assert(
      toolNames.length === 10 && toolNames.includes("extract_website"),
      `MCP tools/list exposes the 10 tools (${toolNames.join(", ")})`,
    );
    const mcpJob = await mcpCall("extract_website", {
      url: fixture.baseUrl,
      options: { mode: "visual", maxPages: 2, maxDepth: 1 },
    });
    assert(mcpJob.id, `MCP extract_website queued job ${mcpJob.id}`);
    let mcpStatus: Record<string, any> = {};
    const mcpDeadline = Date.now() + 240_000;
    while (Date.now() < mcpDeadline) {
      mcpStatus = await mcpCall("get_extraction_status", {
        jobId: mcpJob.id,
      });
      if (["completed", "failed", "cancelled"].includes(mcpStatus.status))
        break;
      await sleep(1_000);
    }
    assert(
      mcpStatus.status === "completed",
      `MCP extraction completed (status ${mcpStatus.status})`,
    );
    const mcpDesign = await mcpCall("get_design_tokens", {
      jobId: mcpJob.id,
      limit: 200,
    });
    assert(
      (mcpDesign.tokens as unknown[]).length > 0 &&
        (mcpDesign.layoutRegions as unknown[]).length > 0,
      `MCP get_design_tokens: ${mcpDesign.tokens.length} tokens, ${mcpDesign.layoutRegions.length} layout regions`,
    );
    const mcpComponents = await mcpCall("get_components", {
      jobId: mcpJob.id,
      limit: 200,
    });
    assert(
      mcpComponents.pagination.total > 0,
      `MCP get_components: ${mcpComponents.pagination.total} inferred patterns`,
    );
    const mcpExport = await mcpCall("export_project", {
      jobId: mcpJob.id,
      format: "zip",
    });
    assert(mcpExport.id, `MCP export_project queued export ${mcpExport.id}`);
    let mcpExportState: Record<string, any> = {};
    const mcpExportDeadline = Date.now() + 120_000;
    while (Date.now() < mcpExportDeadline) {
      mcpExportState = await mcpCall("get_export_status", {
        exportId: mcpExport.id,
      });
      if (["completed", "failed"].includes(mcpExportState.status)) break;
      await sleep(500);
    }
    assert(
      mcpExportState.status === "completed",
      `MCP export completed (${mcpExportState.byteSize} bytes)`,
    );
    mcp.stdin?.end();

    // OAuth device grant (RFC 8628) against the real API process:
    // start flow -> approve on the verification endpoint with the
    // API key -> redeem -> call MCP with the access token -> revoke.
    console.log("[smoke] OAuth device grant phase…");
    const formHeaders = {
      "content-type": "application/x-www-form-urlencoded",
    };
    const deviceRes = await fetch(`${base}/oauth/device_authorization`, {
      method: "POST",
      headers: formHeaders,
      body: new URLSearchParams({ client_id: "wde-cli" }),
    });
    const device = (await deviceRes.json()) as {
      device_code: string;
      user_code: string;
    };
    assert(
      deviceRes.ok && device.device_code && device.user_code,
      "device_authorization issued device+user codes (values not printed)",
    );
    const approveRes = await fetch(`${base}/oauth/device`, {
      method: "POST",
      headers: formHeaders,
      body: new URLSearchParams({
        step: "decide",
        user_code: device.user_code,
        api_key: apiKey as string,
        decision: "approve",
      }),
    });
    assert(approveRes.ok, "owner approved the device code");
    const tokenRes = await fetch(`${base}/oauth/token`, {
      method: "POST",
      headers: formHeaders,
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: device.device_code,
        client_id: "wde-cli",
      }),
    });
    const oauthTokens = (await tokenRes.json()) as {
      access_token?: string;
      refresh_token?: string;
    };
    assert(
      tokenRes.ok && oauthTokens.access_token?.startsWith("wde_at_"),
      "access token issued (value not printed)",
    );
    const mcpOAuth = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${oauthTokens.access_token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {},
      }),
    });
    assert(mcpOAuth.ok, "MCP tools/list works with OAuth access token");
    const revokeRes = await fetch(`${base}/oauth/revoke`, {
      method: "POST",
      headers: formHeaders,
      body: new URLSearchParams({
        token: oauthTokens.refresh_token ?? "",
        client_id: "wde-cli",
      }),
    });
    assert(revokeRes.ok, "refresh token revoked");
    const afterRevoke = await fetch(`${base}/v1/extractions`, {
      headers: { authorization: `Bearer ${oauthTokens.access_token}` },
    });
    assert(afterRevoke.status === 401, "revoked family token rejected (401)");

    // Signed download URLs (v1.1.0) against the real API process:
    // mint with the key, download with no credential at all, then
    // prove a tampered signature is rejected.
    console.log("[smoke] signed download URL + sweep phase…");
    const mintRes = await fetch(
      `${base}/v1/exports/${mcpExport.id}/download-url`,
      {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: "{}",
      },
    );
    const minted = (await mintRes.json()) as {
      path?: string;
      expiresInSeconds?: number;
    };
    assert(
      mintRes.ok && minted.path?.includes("sig="),
      "signed download URL minted (value not printed)",
    );
    const signedDownload = await fetch(`${base}${minted.path}`);
    const signedBytes = await signedDownload.arrayBuffer();
    assert(
      signedDownload.ok && signedBytes.byteLength > 0,
      `signed URL downloads export without API key (${signedBytes.byteLength} bytes)`,
    );
    const tampered = (minted.path as string).replace(
      /sig=[^&]+/,
      `sig=${"A".repeat(43)}`,
    );
    const tamperedRes = await fetch(`${base}${tampered}`);
    assert(tamperedRes.status === 403, "tampered signed URL rejected (403)");
    const sweepOut = await execFileAsync(
      "node",
      ["dist/cli.js", "sweep", "--dry-run"],
      { cwd: root, env },
    );
    assert(
      /"dryRun": true/.test(sweepOut.stdout),
      "wde sweep --dry-run runs against the real database",
    );

    console.log(`\n[smoke] PASS — ${checks} checks, job ${jobId}`);
  } catch (error) {
    console.error("\n[smoke] child process logs (tail):");
    console.error(logs.join("").slice(-4_000));
    throw error;
  } finally {
    for (const child of children) child.kill("SIGTERM");
    await sleep(1_000);
    for (const child of children) child.kill("SIGKILL");
    await fixture.close().catch(() => undefined);
    await redis.stop().catch(() => undefined);
    await pg.stop().catch(() => undefined);
    await rm(storageRoot, { recursive: true, force: true }).catch(
      () => undefined,
    );
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
