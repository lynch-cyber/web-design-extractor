import { InMemoryTransport } from "@modelcontextprotocol/server";
import type { FastifyInstance } from "fastify";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/api/app.js";
import {
  authenticateApiKey,
  issueApiKey,
  type AuthenticatedPrincipal,
} from "../src/auth/api-keys.js";
import { loadConfig, type AppConfig } from "../src/config.js";
import { InMemoryRepository } from "../src/db/in-memory-repository.js";
import { InMemoryExportQueue } from "../src/jobs/export-queue.js";
import type { ExtractionQueue } from "../src/jobs/queue.js";
import { createMcpServer, MCP_TOOL_NAMES } from "../src/mcp/tools.js";
import { VERSION } from "../src/version.js";

/**
 * Milestone 4 MCP integration tests: real MCP client<->server over
 * the SDK InMemoryTransport (JSON-RPC initialize/tools/list/
 * tools/call) plus the Streamable HTTP mount via Fastify inject.
 * Same in-memory adapters as test/api.test.ts; no network, no
 * browser. Ownership/scope/SSRF behavior must match REST.
 */

class StubQueue implements ExtractionQueue {
  enqueued: { jobId: string; ownerId: string }[] = [];
  async enqueue(payload: { jobId: string; ownerId: string }): Promise<void> {
    this.enqueued.push(payload);
  }
  async ping(): Promise<void> {}
  async workerCount(): Promise<number | null> {
    return null;
  }
  async close(): Promise<void> {}
}

interface Harness {
  app: FastifyInstance;
  config: AppConfig;
  repo: InMemoryRepository;
  queue: StubQueue;
  exportQueue: InMemoryExportQueue;
  storageRoot: string;
  aliceKey: string;
  bobKey: string;
  readOnlyKey: string;
}

async function makeHarness(): Promise<Harness> {
  const storageRoot = await mkdtemp(path.join(tmpdir(), "wde-mcp-test-"));
  const config: AppConfig = {
    ...loadConfig({ NODE_ENV: "test" }),
    storageRoot,
  };
  const repo = new InMemoryRepository();
  const queue = new StubQueue();
  const exportQueue = new InMemoryExportQueue({
    repo,
    storageRoot,
    exportTtlMs: config.exportTtlMs,
  });
  const app = await buildApp({
    config,
    repo,
    queue,
    exportQueue,
    logger: false,
  });
  const aliceKey = (
    await issueApiKey(repo, { ownerId: "alice" }, { label: "main" })
  ).rawKey;
  const bobKey = (
    await issueApiKey(repo, { ownerId: "bob" }, { label: "main" })
  ).rawKey;
  const readOnlyKey = (
    await issueApiKey(
      repo,
      { ownerId: "alice" },
      { label: "readonly", scopes: ["extract:read"] },
    )
  ).rawKey;
  return {
    app,
    config,
    repo,
    queue,
    exportQueue,
    storageRoot,
    aliceKey,
    bobKey,
    readOnlyKey,
  };
}

/** Minimal JSON-RPC MCP client over a linked in-memory transport. */
class McpTestClient {
  private nextId = 0;
  private pending = new Map<number, (msg: Record<string, unknown>) => void>();
  private constructor(
    private transport: InMemoryTransport,
    private closeServer: () => Promise<void>,
  ) {}

  static async connect(h: Harness, rawKey: string): Promise<McpTestClient> {
    const principal = (await authenticateApiKey(
      h.repo,
      rawKey,
    )) as AuthenticatedPrincipal;
    const server = createMcpServer(
      {
        config: h.config,
        repo: h.repo,
        queue: h.queue,
        exportQueue: h.exportQueue,
      },
      principal,
      VERSION,
    );
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new McpTestClient(clientTransport, () => server.close());
    clientTransport.onmessage = (msg) => {
      const m = msg as { id?: number };
      if (typeof m.id === "number" && client.pending.has(m.id)) {
        client.pending.get(m.id)?.(msg as Record<string, unknown>);
        client.pending.delete(m.id);
      }
    };
    await clientTransport.start();
    const init = await client.rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "wde-test", version: "0" },
    });
    expect(init.result).toBeTruthy();
    await clientTransport.send({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    } as never);
    return client;
  }

  rpc(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<Record<string, any>> {
    const id = ++this.nextId;
    return new Promise((resolve) => {
      this.pending.set(id, resolve);
      void this.transport.send({
        jsonrpc: "2.0",
        id,
        method,
        params,
      } as never);
    });
  }

  async callTool(
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<Record<string, any>> {
    const res = await this.rpc("tools/call", { name, arguments: args });
    return res.result as Record<string, any>;
  }

  /** Parse the JSON text payload of a tool result. */
  static payload(result: Record<string, any>): Record<string, any> {
    return JSON.parse(result.content[0].text as string);
  }

  async close(): Promise<void> {
    await this.transport.close().catch(() => undefined);
    await this.closeServer().catch(() => undefined);
  }
}

/** Seed a completed job with page/assets/design + manifest on disk. */
async function seedCompletedJob(h: Harness, ownerId = "alice") {
  const owner = { ownerId };
  const job = await h.repo.createJob(owner, {
    targetUrl: "https://example.com/",
    normalizedOrigin: "https://example.com",
    options: { mode: "visual" },
  });
  const page = await h.repo.insertPage(owner, job.id, {
    url: "https://example.com/",
    title: "Example Domain",
    status: "visited",
    depth: 0,
    statusCode: 200,
  });
  const image = await h.repo.insertAsset(owner, job.id, {
    pageId: page?.id,
    sourceUrl: "https://example.com/logo.png",
    assetType: "image",
    mimeType: "image/png",
    extension: "png",
    byteSize: 1234,
    sha256: "a".repeat(64),
    width: 200,
    height: 80,
    altText: "Logo",
  });
  await h.repo.insertAsset(owner, job.id, {
    pageId: page?.id,
    sourceUrl: "https://example.com/",
    assetType: "screenshot",
    mimeType: "image/png",
    extension: "png",
    byteSize: 9999,
    sha256: "b".repeat(64),
    width: 1440,
    height: 900,
    sourceContext: { viewport: "desktop" },
  } as never);
  await h.repo.replaceDesignAnalysis(owner, job.id, {
    status: "complete",
    mode: "visual",
    tokens: [
      {
        category: "color",
        name: "primary",
        value: "#2563eb",
        count: 12,
        confidence: 0.9,
        evidence: [
          { selector: ":root", property: "--brand-primary", value: "#2563eb" },
        ],
      },
    ],
    components: [
      {
        type: "button",
        name: "primary-button",
        count: 3,
        selector: "a.btn",
        viewport: "desktop",
        boundingBox: { x: 10, y: 20, width: 120, height: 40 },
        computedStyles: { "background-color": "rgb(37, 99, 235)" },
        examples: [],
        confidence: 0.8,
        evidence: [{ selector: "a.btn", property: "background-color" }],
      },
    ],
    layoutRegions: [],
    responsive: [],
    observations: { kind: "raw-frequency", colors: [], fonts: [] },
  } as never);
  const jobDir = path.join(h.storageRoot, "jobs", job.id);
  await mkdir(jobDir, { recursive: true });
  await writeFile(
    path.join(jobDir, "manifest.json"),
    JSON.stringify({
      schemaVersion: "1.0",
      tool: "web-design-extractor",
      finalUrl: "https://example.com/",
      assets: [],
      screenshots: [],
    }),
  );
  await h.repo.updateJobStatus(owner, job.id, {
    status: "completed",
    progress: { stage: "completed", percent: 100 },
    result: {
      finalUrl: "https://example.com/",
      title: "Example Domain",
      design: { status: "complete" },
    },
    completedAt: new Date(),
  } as never);
  return { job, page, image };
}

describe("MCP server (Milestone 4)", () => {
  let h: Harness;
  let clients: McpTestClient[] = [];

  beforeEach(async () => {
    h = await makeHarness();
    clients = [];
  });
  afterEach(async () => {
    for (const client of clients) await client.close();
    await h.app.close();
    await h.exportQueue.close().catch(() => undefined);
    await rm(h.storageRoot, { recursive: true, force: true });
  });

  const connect = async (key: string) => {
    const client = await McpTestClient.connect(h, key);
    clients.push(client);
    return client;
  };

  it("lists exactly the 10 brief §8 tools", async () => {
    const client = await connect(h.aliceKey);
    const res = await client.rpc("tools/list");
    const names = (res.result.tools as { name: string }[]).map((t) => t.name);
    expect(names).toEqual([...MCP_TOOL_NAMES]);
    for (const tool of res.result.tools) {
      expect(tool.inputSchema.type).toBe("object");
      expect(tool.description.length).toBeGreaterThan(10);
    }
  });

  it("rejects invalid tool input via schema validation", async () => {
    const client = await connect(h.aliceKey);
    const badType = await client.callTool("extract_website", { url: 123 });
    expect(badType.isError).toBe(true);
    expect(badType.content[0].text).toContain("validation");
    const badUuid = await client.callTool("get_extraction_status", {
      jobId: "not-a-uuid",
    });
    expect(badUuid.isError).toBe(true);
    const unknownField = await client.callTool("get_pages", {
      jobId: "00000000-0000-4000-8000-000000000001",
      ownerId: "bob",
    });
    expect(unknownField.isError).toBe(true);
  });

  it("full flow: extract -> status -> pages/assets/design/components/screenshots -> export", async () => {
    const client = await connect(h.aliceKey);
    const created = McpTestClient.payload(
      await client.callTool("extract_website", {
        url: "https://example.com/",
        options: { mode: "quick" },
      }),
    );
    expect(created.status).toBe("queued");
    expect(h.queue.enqueued).toEqual([{ jobId: created.id, ownerId: "alice" }]);

    // Seed the completed result set on a second job (processor output).
    const { job, image } = await seedCompletedJob(h);

    const status = McpTestClient.payload(
      await client.callTool("get_extraction_status", { jobId: job.id }),
    );
    expect(status.status).toBe("completed");
    expect(status.note).toContain("untrusted");

    const pages = McpTestClient.payload(
      await client.callTool("get_pages", { jobId: job.id }),
    );
    expect(pages.pagination.total).toBe(1);
    expect(pages.data[0].url).toBe("https://example.com/");

    const assets = McpTestClient.payload(
      await client.callTool("get_assets", { jobId: job.id, type: "image" }),
    );
    expect(assets.pagination.total).toBe(1);
    expect(assets.data[0].id).toBe(image?.id);
    expect(JSON.stringify(assets)).not.toContain("storageKey");

    const details = McpTestClient.payload(
      await client.callTool("get_asset_details", { assetId: image?.id }),
    );
    expect(details.width).toBe(200);
    expect(details.provenance.sourceUrl).toBe("https://example.com/logo.png");

    const design = McpTestClient.payload(
      await client.callTool("get_design_tokens", { jobId: job.id }),
    );
    expect(design.tokens[0]).toMatchObject({
      name: "primary",
      value: "#2563eb",
      confidence: 0.9,
    });

    const components = McpTestClient.payload(
      await client.callTool("get_components", { jobId: job.id }),
    );
    expect(components.data[0]).toMatchObject({
      type: "button",
      inferred: true,
      label: "inferred visual pattern",
    });

    const shots = McpTestClient.payload(
      await client.callTool("get_screenshots", { jobId: job.id }),
    );
    expect(shots.pagination.total).toBe(1);
    expect(shots.data[0].viewport).toBe("desktop");

    const exp = McpTestClient.payload(
      await client.callTool("export_project", { jobId: job.id }),
    );
    expect(exp.status).toBe("queued");
    let exportStatus = exp;
    for (let i = 0; i < 100 && exportStatus.status !== "completed"; i++) {
      await new Promise((r) => setTimeout(r, 20));
      exportStatus = McpTestClient.payload(
        await client.callTool("get_export_status", { exportId: exp.id }),
      );
    }
    expect(exportStatus.status).toBe("completed");
    expect(exportStatus.links.download).toBe(`/v1/exports/${exp.id}/download`);
  });

  it("enforces ownership: another owner's ids are not found", async () => {
    const { job, image } = await seedCompletedJob(h, "alice");
    const alice = await connect(h.aliceKey);
    const exp = McpTestClient.payload(
      await alice.callTool("export_project", { jobId: job.id }),
    );

    const bob = await connect(h.bobKey);
    for (const [tool, args] of [
      ["get_extraction_status", { jobId: job.id }],
      ["get_pages", { jobId: job.id }],
      ["get_assets", { jobId: job.id }],
      ["get_design_tokens", { jobId: job.id }],
      ["get_components", { jobId: job.id }],
      ["get_screenshots", { jobId: job.id }],
      ["get_asset_details", { assetId: image?.id }],
      ["export_project", { jobId: job.id }],
      ["get_export_status", { exportId: exp.id }],
    ] as const) {
      const result = await bob.callTool(tool, { ...args });
      expect(result.isError, tool).toBe(true);
      expect(McpTestClient.payload(result).error.code, tool).toBe("NOT_FOUND");
    }
  });

  it("read-only scope cannot extract or export, but can read", async () => {
    const { job } = await seedCompletedJob(h, "alice");
    const client = await connect(h.readOnlyKey);
    const extract = await client.callTool("extract_website", {
      url: "https://example.com/",
    });
    expect(extract.isError).toBe(true);
    expect(McpTestClient.payload(extract).error.code).toBe("FORBIDDEN");
    const exp = await client.callTool("export_project", { jobId: job.id });
    expect(exp.isError).toBe(true);
    expect(McpTestClient.payload(exp).error.code).toBe("FORBIDDEN");
    const status = await client.callTool("get_extraction_status", {
      jobId: job.id,
    });
    expect(status.isError).toBeFalsy();
    expect(h.queue.enqueued).toHaveLength(0);
  });

  it("SSRF policy applies to extract_website exactly like REST", async () => {
    const client = await connect(h.aliceKey);
    for (const url of [
      "http://127.0.0.1/admin",
      "http://169.254.169.254/latest/meta-data/",
      "http://10.0.0.5/",
    ]) {
      const result = await client.callTool("extract_website", { url });
      expect(result.isError, url).toBe(true);
      expect(McpTestClient.payload(result).error.code).toBe("TARGET_BLOCKED");
    }
    expect(h.queue.enqueued).toHaveLength(0);
  });

  it("unknown ids return NOT_FOUND tool errors, not crashes", async () => {
    const client = await connect(h.aliceKey);
    const missing = "00000000-0000-4000-8000-000000000099";
    for (const [tool, args] of [
      ["get_extraction_status", { jobId: missing }],
      ["get_asset_details", { assetId: missing }],
      ["get_export_status", { exportId: missing }],
    ] as const) {
      const result = await client.callTool(tool, { ...args });
      expect(result.isError, tool).toBe(true);
      expect(McpTestClient.payload(result).error.code).toBe("NOT_FOUND");
    }
  });

  it("HTTP /mcp requires the Bearer API key and serves tools/list", async () => {
    const unauth = await h.app.inject({
      method: "POST",
      url: "/mcp",
      payload: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
    });
    expect(unauth.statusCode).toBe(401);

    const badKey = await h.app.inject({
      method: "POST",
      url: "/mcp",
      headers: { authorization: "Bearer wde_00000000_invalid" },
      payload: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
    });
    expect(badKey.statusCode).toBe(401);

    const headers = {
      authorization: `Bearer ${h.aliceKey}`,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    };
    const init = await h.app.inject({
      method: "POST",
      url: "/mcp",
      headers,
      payload: {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "wde-test", version: "0" },
        },
      },
    });
    expect(init.statusCode).toBe(200);
    expect(init.body).toContain("web-design-extractor");

    const list = await h.app.inject({
      method: "POST",
      url: "/mcp",
      headers,
      payload: { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
    });
    expect(list.statusCode).toBe(200);
    for (const name of MCP_TOOL_NAMES) {
      expect(list.body).toContain(`"name":"${name}"`);
    }

    // Tool call over HTTP is bound to the authenticated owner.
    const { job } = await seedCompletedJob(h, "alice");
    const call = await h.app.inject({
      method: "POST",
      url: "/mcp",
      headers: { ...headers, authorization: `Bearer ${h.bobKey}` },
      payload: {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "get_extraction_status",
          arguments: { jobId: job.id },
        },
      },
    });
    expect(call.statusCode).toBe(200);
    expect(call.body).toContain("NOT_FOUND");
  });
});
