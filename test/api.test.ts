import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/api/app.js";
import { issueApiKey } from "../src/auth/api-keys.js";
import { loadConfig, type AppConfig } from "../src/config.js";
import { InMemoryRepository } from "../src/db/in-memory-repository.js";
import type { ExtractionQueue } from "../src/jobs/queue.js";

/** Stub queue: records enqueues, never processes (jobs stay queued). */
class StubQueue implements ExtractionQueue {
  enqueued: { jobId: string; ownerId: string }[] = [];
  failEnqueue = false;
  async enqueue(payload: { jobId: string; ownerId: string }): Promise<void> {
    if (this.failEnqueue) throw new Error("redis down");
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
  repo: InMemoryRepository;
  queue: StubQueue;
  storageRoot: string;
  aliceKey: string;
  bobKey: string;
  readOnlyKey: string;
}

async function makeHarness(
  configOverrides: Partial<AppConfig> = {},
): Promise<Harness> {
  const storageRoot = await mkdtemp(path.join(tmpdir(), "wde-api-test-"));
  const config: AppConfig = {
    ...loadConfig({ NODE_ENV: "test" }),
    storageRoot,
    ...configOverrides,
  };
  const repo = new InMemoryRepository();
  const queue = new StubQueue();
  const app = await buildApp({ config, repo, queue, logger: false });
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
      {
        label: "readonly",
        scopes: ["extract:read"],
      },
    )
  ).rawKey;
  return { app, repo, queue, storageRoot, aliceKey, bobKey, readOnlyKey };
}

const auth = (key: string) => ({ authorization: `Bearer ${key}` });

/** Poll an async export until it leaves queued/running. */
async function waitForExport(h: Harness, key: string, exportId: string) {
  for (let i = 0; i < 100; i++) {
    const res = await h.app.inject({
      method: "GET",
      url: `/v1/exports/${exportId}`,
      headers: auth(key),
    });
    const body = res.json();
    if (body.status === "completed" || body.status === "failed") return body;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("export did not finish");
}

async function createJob(h: Harness, key = h.aliceKey) {
  const res = await h.app.inject({
    method: "POST",
    url: "/v1/extractions",
    headers: auth(key),
    payload: { url: "https://example.com/" },
  });
  expect(res.statusCode).toBe(202);
  return res.json();
}

/** Seed a completed job with files on disk, as the processor would. */
async function seedCompletedJob(h: Harness, ownerId = "alice") {
  const owner = { ownerId };
  const job = await h.repo.createJob(owner, {
    targetUrl: "https://example.com/",
    normalizedOrigin: "https://example.com",
    options: { mode: "visual" },
  });
  const jobDir = path.join(h.storageRoot, "jobs", job.id);
  await mkdir(path.join(jobDir, "assets", "svg"), { recursive: true });
  await mkdir(path.join(jobDir, "screenshots"), { recursive: true });
  const manifest = {
    schemaVersion: 1,
    tool: "web-design-extractor",
    finalUrl: "https://example.com/",
    assets: [],
    screenshots: [{ name: "desktop", localPath: "screenshots/desktop.png" }],
  };
  await writeFile(path.join(jobDir, "manifest.json"), JSON.stringify(manifest));
  await writeFile(
    path.join(jobDir, "assets", "svg", "abc-logo.svg"),
    "<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>",
  );
  await writeFile(
    path.join(jobDir, "screenshots", "desktop.png"),
    Buffer.from([0x89, 0x50, 0x4e, 0x47]),
  );
  const page = await h.repo.insertPage(owner, job.id, {
    url: "https://example.com/",
    title: "Example",
  });
  await h.repo.insertAsset(owner, job.id, {
    pageId: page?.id,
    sourceUrl: "https://example.com/logo.svg",
    assetType: "svg",
    mimeType: "image/svg+xml",
    byteSize: 42,
    sha256: "a".repeat(64),
    storageKey: `jobs/${job.id}/assets/svg/abc-logo.svg`,
  });
  const shot = await h.repo.insertAsset(owner, job.id, {
    pageId: page?.id,
    sourceUrl: "https://example.com/",
    assetType: "screenshot",
    mimeType: "image/png",
    storageKey: `jobs/${job.id}/screenshots/desktop.png`,
    width: 1440,
    height: 900,
    sourceContext: { viewport: "desktop" },
  });
  if (page && shot) await h.repo.updatePageScreenshot(owner, page.id, shot.id);
  await h.repo.updateJobStatus(owner, job.id, {
    status: "completed",
    progress: { stage: "completed", percent: 100 },
    result: {
      manifestStorageKey: `jobs/${job.id}/manifest.json`,
      zipStorageKey: `jobs/${job.id}.zip`,
      finalUrl: "https://example.com/",
      title: "Example",
      summary: { assetsDownloaded: 1 },
    },
    completedAt: new Date(),
  });
  return job;
}

describe("REST API (Tahap B)", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });
  afterEach(async () => {
    await h.app.close();
    await rm(h.storageRoot, { recursive: true, force: true });
  });

  it("health is public, ready reports checks", async () => {
    const health = await h.app.inject({ method: "GET", url: "/health" });
    expect(health.statusCode).toBe(200);
    expect(health.json()).toMatchObject({ status: "ok" });
    expect(health.headers["x-request-id"]).toMatch(/^req_/);
    expect(health.headers["x-content-type-options"]).toBe("nosniff");

    const ready = await h.app.inject({ method: "GET", url: "/ready" });
    expect(ready.statusCode).toBe(200);
    expect(ready.json()).toMatchObject({
      status: "ready",
      checks: { database: "not_configured", queue: "ok", workers: null },
    });
  });

  it("ready is 503 when the queue is down", async () => {
    const app = await buildApp({
      config: loadConfig({ NODE_ENV: "test" }),
      repo: new InMemoryRepository(),
      queue: {
        enqueue: async () => {},
        ping: async () => {
          throw new Error("down");
        },
        workerCount: async () => 0,
        close: async () => {},
      },
      logger: false,
    });
    const res = await app.inject({ method: "GET", url: "/health/ready" });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({
      status: "not_ready",
      checks: { queue: "error" },
    });
    await app.close();
  });

  it("requires a valid API key on /v1/* (401 envelope)", async () => {
    for (const headers of [
      {},
      { authorization: "Bearer not-a-key" },
      { authorization: h.aliceKey },
      auth("wde_00000000_" + "A".repeat(43)),
    ]) {
      const res = await h.app.inject({
        method: "GET",
        url: "/v1/extractions",
        headers,
      });
      expect(res.statusCode).toBe(401);
      expect(res.json().error).toMatchObject({ code: "UNAUTHORIZED" });
      expect(res.json().error.requestId).toMatch(/^req_/);
    }
  });

  it("rejects revoked and expired keys with 401", async () => {
    const revoked = await issueApiKey(
      h.repo,
      { ownerId: "alice" },
      { label: "r" },
    );
    await h.repo.revokeApiKey({ ownerId: "alice" }, revoked.record.id);
    const expired = await issueApiKey(
      h.repo,
      { ownerId: "alice" },
      {
        label: "e",
        expiresAt: new Date(Date.now() - 1_000),
      },
    );
    for (const key of [revoked.rawKey, expired.rawKey]) {
      const res = await h.app.inject({
        method: "GET",
        url: "/v1/extractions",
        headers: auth(key),
      });
      expect(res.statusCode).toBe(401);
    }
  });

  it("read-only key can read but gets 403 on writes", async () => {
    const job = await createJob(h);
    const read = await h.app.inject({
      method: "GET",
      url: `/v1/extractions/${job.id}`,
      headers: auth(h.readOnlyKey),
    });
    expect(read.statusCode).toBe(200);

    for (const [method, url, payload] of [
      ["POST", "/v1/extractions", { url: "https://example.com/" }],
      ["POST", `/v1/extractions/${job.id}/cancel`, {}],
      ["POST", `/v1/extractions/${job.id}/export`, {}],
    ] as const) {
      const res = await h.app.inject({
        method,
        url,
        headers: auth(h.readOnlyKey),
        payload,
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe("FORBIDDEN");
    }
  });

  it("create returns 202 with links and enqueues; status reads back", async () => {
    const res = await h.app.inject({
      method: "POST",
      url: "/v1/extractions",
      headers: auth(h.aliceKey),
      payload: {
        url: "https://example.com/page",
        options: { mode: "quick", maxPages: 3, scrollPage: false },
      },
    });
    expect(res.statusCode).toBe(202);
    const job = res.json();
    expect(job).toMatchObject({
      status: "queued",
      targetUrl: "https://example.com/page",
      options: {
        mode: "quick",
        maxPages: 3,
        maxDepth: 2,
        scrollPage: false,
        screenshots: true,
        includeExternalAssets: true,
        crawlExternal: false,
      },
    });
    expect(job.links.self).toBe(`/v1/extractions/${job.id}`);
    expect(res.headers.location).toBe(`/v1/extractions/${job.id}`);
    expect(h.queue.enqueued).toEqual([{ jobId: job.id, ownerId: "alice" }]);

    const got = await h.app.inject({
      method: "GET",
      url: `/v1/extractions/${job.id}`,
      headers: auth(h.aliceKey),
    });
    expect(got.statusCode).toBe(200);
    expect(got.json().id).toBe(job.id);
    // Internal storage keys never leak.
    expect(JSON.stringify(got.json())).not.toContain("storageKey");
  });

  it("blocked targets get 403 TARGET_BLOCKED without echoing the URL", async () => {
    for (const url of [
      "http://127.0.0.1/admin",
      "http://169.254.169.254/latest/meta-data/",
      "file:///etc/passwd",
      "https://user:secret@example.com/",
      "not a url",
    ]) {
      const res = await h.app.inject({
        method: "POST",
        url: "/v1/extractions",
        headers: auth(h.aliceKey),
        payload: { url },
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe("TARGET_BLOCKED");
      expect(res.body).not.toContain("secret");
      expect(res.body).not.toContain("169.254");
    }
    expect(h.queue.enqueued).toEqual([]);
  });

  it("queue failure surfaces as 503 and the job row is failed", async () => {
    h.queue.failEnqueue = true;
    const res = await h.app.inject({
      method: "POST",
      url: "/v1/extractions",
      headers: auth(h.aliceKey),
      payload: { url: "https://example.com/" },
    });
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe("QUEUE_UNAVAILABLE");
    const list = await h.app.inject({
      method: "GET",
      url: "/v1/extractions",
      headers: auth(h.aliceKey),
    });
    expect(list.json().data[0]).toMatchObject({
      status: "failed",
      error: { code: "QUEUE_UNAVAILABLE" },
    });
  });

  it("strict Zod validation: unknown fields, bad options, bad query → 400", async () => {
    const cases = [
      {
        method: "POST",
        url: "/v1/extractions",
        payload: { url: "https://example.com/", admin: true },
      },
      { method: "POST", url: "/v1/extractions", payload: { options: {} } },
      {
        method: "POST",
        url: "/v1/extractions",
        payload: { url: "https://example.com/", options: { maxPages: 999 } },
      },
      {
        method: "POST",
        url: "/v1/extractions",
        payload: { url: "https://example.com/", options: { mode: "turbo" } },
      },
      { method: "POST", url: "/v1/extractions", payload: { url: 42 } },
      { method: "GET", url: "/v1/extractions?limit=0" },
      { method: "GET", url: "/v1/extractions?limit=abc" },
      { method: "GET", url: "/v1/extractions?bogus=1" },
      { method: "GET", url: "/v1/extractions?status=nope" },
    ] as const;
    for (const c of cases) {
      const res = await h.app.inject({ ...c, headers: auth(h.aliceKey) });
      expect(res.statusCode, `${c.method} ${c.url}`).toBe(400);
      expect(res.json().error.code).toBe("INVALID_REQUEST");
    }
  });

  it("malformed UUID is 400, never 500", async () => {
    for (const url of [
      "/v1/extractions/not-a-uuid",
      "/v1/extractions/123/assets",
      "/v1/exports/xyz",
      "/v1/exports/xyz/download",
    ]) {
      const res = await h.app.inject({
        method: "GET",
        url,
        headers: auth(h.aliceKey),
      });
      expect(res.statusCode).toBe(400);
    }
  });

  it("cross-tenant access is 404 everywhere (job, children, export, download)", async () => {
    const job = await seedCompletedJob(h);
    const expRes = await h.app.inject({
      method: "POST",
      url: `/v1/extractions/${job.id}/export`,
      headers: auth(h.aliceKey),
      payload: {},
    });
    expect(expRes.statusCode).toBe(202);
    expect(expRes.json().status).toBe("queued");
    const exp = await waitForExport(h, h.aliceKey, expRes.json().id);
    expect(exp.status).toBe("completed");

    for (const [method, url] of [
      ["GET", `/v1/extractions/${job.id}`],
      ["GET", `/v1/extractions/${job.id}/pages`],
      ["GET", `/v1/extractions/${job.id}/assets`],
      ["GET", `/v1/extractions/${job.id}/screenshots`],
      ["POST", `/v1/extractions/${job.id}/cancel`],
      ["POST", `/v1/extractions/${job.id}/export`],
      ["GET", `/v1/exports/${exp.id}`],
      ["GET", `/v1/exports/${exp.id}/download`],
    ] as const) {
      const res = await h.app.inject({
        method,
        url,
        headers: auth(h.bobKey),
        payload: {},
      });
      expect(res.statusCode, `${method} ${url}`).toBe(404);
      expect(res.json().error.code).toBe("NOT_FOUND");
    }
    const bobList = await h.app.inject({
      method: "GET",
      url: "/v1/extractions",
      headers: auth(h.bobKey),
    });
    expect(bobList.json().pagination.total).toBe(0);
  });

  it("cancel: queued job becomes cancelled, idempotent on terminal", async () => {
    const job = await createJob(h);
    const res = await h.app.inject({
      method: "POST",
      url: `/v1/extractions/${job.id}/cancel`,
      headers: auth(h.aliceKey),
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe("cancelled");
    const again = await h.app.inject({
      method: "POST",
      url: `/v1/extractions/${job.id}/cancel`,
      headers: auth(h.aliceKey),
      payload: {},
    });
    expect(again.statusCode).toBe(200);
    expect(again.json().status).toBe("cancelled");
  });

  it("list + assets pagination and type filter", async () => {
    const job = await seedCompletedJob(h);
    // Add more assets of another type.
    for (let i = 0; i < 5; i++) {
      await h.repo.insertAsset({ ownerId: "alice" }, job.id, {
        sourceUrl: `https://example.com/img-${i}.png`,
        assetType: "image",
        sha256: String(i).repeat(64),
      });
    }
    const page1 = await h.app.inject({
      method: "GET",
      url: `/v1/extractions/${job.id}/assets?limit=3&offset=0`,
      headers: auth(h.aliceKey),
    });
    expect(page1.json().data).toHaveLength(3);
    expect(page1.json().pagination).toEqual({ limit: 3, offset: 0, total: 7 });

    const page3 = await h.app.inject({
      method: "GET",
      url: `/v1/extractions/${job.id}/assets?limit=3&offset=6`,
      headers: auth(h.aliceKey),
    });
    expect(page3.json().data).toHaveLength(1);

    const images = await h.app.inject({
      method: "GET",
      url: `/v1/extractions/${job.id}/assets?type=image`,
      headers: auth(h.aliceKey),
    });
    expect(images.json().pagination.total).toBe(5);
    expect(
      images.json().data.every((a: { type: string }) => a.type === "image"),
    ).toBe(true);

    const badType = await h.app.inject({
      method: "GET",
      url: `/v1/extractions/${job.id}/assets?type=banana`,
      headers: auth(h.aliceKey),
    });
    expect(badType.statusCode).toBe(400);

    const pages = await h.app.inject({
      method: "GET",
      url: `/v1/extractions/${job.id}/pages`,
      headers: auth(h.aliceKey),
    });
    expect(pages.json().data[0]).toMatchObject({
      url: "https://example.com/",
      title: "Example",
    });
    expect(pages.json().data[0].screenshotAssetId).toBeTruthy();

    const shots = await h.app.inject({
      method: "GET",
      url: `/v1/extractions/${job.id}/screenshots`,
      headers: auth(h.aliceKey),
    });
    expect(shots.json().data).toHaveLength(1);
    expect(shots.json().data[0]).toMatchObject({
      type: "screenshot",
      viewport: "desktop",
      width: 1440,
    });
  });

  it("export async queued→completed → download ZIP v1.0 layout; JSON too", async () => {
    const job = await seedCompletedJob(h);
    const created = await h.app.inject({
      method: "POST",
      url: `/v1/extractions/${job.id}/export`,
      headers: auth(h.aliceKey),
      payload: { format: "zip" },
    });
    expect(created.statusCode).toBe(202);
    expect(created.json()).toMatchObject({
      status: "queued",
      format: "zip",
      jobId: job.id,
    });
    expect(created.headers.location).toBe(`/v1/exports/${created.json().id}`);
    const exp = await waitForExport(h, h.aliceKey, created.json().id);
    expect(exp).toMatchObject({
      status: "completed",
      format: "zip",
      jobId: job.id,
    });
    expect(exp.byteSize).toBeGreaterThan(0);
    expect(exp.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(exp.links.download).toBe(`/v1/exports/${exp.id}/download`);

    const status = await h.app.inject({
      method: "GET",
      url: `/v1/exports/${exp.id}`,
      headers: auth(h.aliceKey),
    });
    expect(status.json().status).toBe("completed");

    const download = await h.app.inject({
      method: "GET",
      url: `/v1/exports/${exp.id}/download`,
      headers: auth(h.aliceKey),
    });
    expect(download.statusCode).toBe(200);
    expect(download.headers["content-type"]).toContain("application/zip");
    expect(download.headers["content-disposition"]).toContain("attachment");
    expect(download.headers["x-content-type-options"]).toBe("nosniff");
    // ZIP local-file magic + v1.0 layout (legacy job folder mapped).
    expect(download.rawPayload.subarray(0, 2).toString()).toBe("PK");
    for (const entry of [
      "web-design-extractor-export/manifest.json",
      "web-design-extractor-export/pages/page-index.json",
      "web-design-extractor-export/assets/svg/abc-logo.svg",
      "web-design-extractor-export/screenshots/desktop/desktop.png",
      "web-design-extractor-export/design-system/colors.json",
      "web-design-extractor-export/design-system/tokens.json",
    ]) {
      expect(download.rawPayload.includes(Buffer.from(entry)), entry).toBe(
        true,
      );
    }

    const jsonExp = await h.app.inject({
      method: "POST",
      url: `/v1/extractions/${job.id}/export`,
      headers: auth(h.aliceKey),
      payload: { format: "json" },
    });
    expect(jsonExp.statusCode).toBe(202);
    await waitForExport(h, h.aliceKey, jsonExp.json().id);
    const jsonDownload = await h.app.inject({
      method: "GET",
      url: `/v1/exports/${jsonExp.json().id}/download`,
      headers: auth(h.aliceKey),
    });
    expect(jsonDownload.headers["content-disposition"]).toContain("attachment");
    expect(jsonDownload.json()).toMatchObject({ tool: "web-design-extractor" });
  });

  it("export of a non-completed job is 409", async () => {
    const job = await createJob(h);
    const res = await h.app.inject({
      method: "POST",
      url: `/v1/extractions/${job.id}/export`,
      headers: auth(h.aliceKey),
      payload: {},
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("EXPORT_NOT_READY");
  });

  it("expired export download is 410", async () => {
    const job = await seedCompletedJob(h);
    const created = await h.app.inject({
      method: "POST",
      url: `/v1/extractions/${job.id}/export`,
      headers: auth(h.aliceKey),
      payload: {},
    });
    expect(created.statusCode).toBe(202);
    const exp = await waitForExport(h, h.aliceKey, created.json().id);
    await h.repo.updateExport({ ownerId: "alice" }, exp.id, {
      status: "completed",
      expiresAt: new Date(Date.now() - 1_000),
    });
    const res = await h.app.inject({
      method: "GET",
      url: `/v1/exports/${exp.id}/download`,
      headers: auth(h.aliceKey),
    });
    expect(res.statusCode).toBe(410);
    expect(res.json().error.code).toBe("EXPORT_EXPIRED");
  });

  it("unknown routes get the error envelope, CORS is deny-by-default", async () => {
    const res = await h.app.inject({
      method: "GET",
      url: "/v1/nope",
      headers: { ...auth(h.aliceKey), origin: "https://evil.example" },
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe("NOT_FOUND");
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("project-scoped key only sees its project; foreign projectId is 403/404", async () => {
    const project = await h.repo.createProject(
      { ownerId: "alice" },
      { name: "site" },
    );
    const other = await h.repo.createProject(
      { ownerId: "alice" },
      { name: "other" },
    );
    const scopedKey = (
      await issueApiKey(
        h.repo,
        { ownerId: "alice" },
        {
          label: "scoped",
          projectId: project.id,
        },
      )
    ).rawKey;

    const created = await h.app.inject({
      method: "POST",
      url: "/v1/extractions",
      headers: auth(scopedKey),
      payload: { url: "https://example.com/" },
    });
    expect(created.statusCode).toBe(202);
    expect(created.json().projectId).toBe(project.id);

    const foreign = await h.app.inject({
      method: "POST",
      url: "/v1/extractions",
      headers: auth(scopedKey),
      payload: { url: "https://example.com/", projectId: other.id },
    });
    expect(foreign.statusCode).toBe(403);

    const missing = await h.app.inject({
      method: "POST",
      url: "/v1/extractions",
      headers: auth(h.aliceKey),
      payload: {
        url: "https://example.com/",
        projectId: "00000000-0000-4000-8000-000000000000",
      },
    });
    expect(missing.statusCode).toBe(404);
  });

  it("design + components endpoints serve M2 data owner-scoped with filters", async () => {
    const job = await seedCompletedJob(h);
    await h.repo.replaceDesignAnalysis({ ownerId: "alice" }, job.id, {
      status: "complete",
      mode: "visual",
      tokens: [
        {
          category: "color",
          name: "primary",
          value: "#2563eb",
          count: 3,
          confidence: 0.9,
          evidence: {
            source: "stylesheet",
            pageUrl: "https://example.com/",
            property: "--brand-primary",
          },
        },
        {
          category: "spacing",
          name: "spacing-1",
          value: "16px",
          count: 9,
          confidence: 0.9,
          evidence: {
            source: "computed-style",
            pageUrl: "https://example.com/",
            selector: "div.card",
            property: "padding",
          },
        },
      ],
      components: [
        {
          type: "card",
          name: "card",
          inferred: true,
          label: "inferred visual pattern",
          count: 3,
          examples: [
            {
              pageUrl: "https://example.com/",
              viewport: "desktop",
              selector: "article.card",
              boundingBox: { x: 0, y: 0, width: 100, height: 80 },
            },
          ],
          computedStyles: { "background-color": "rgb(255, 255, 255)" },
          confidence: 0.84,
          evidence: {
            source: "dom-geometry",
            pageUrl: "https://example.com/",
            selector: "article.card",
          },
        },
      ],
      layoutRegions: [
        {
          type: "hero",
          pageUrl: "https://example.com/",
          viewport: "desktop",
          selector: "section.hero",
          boundingBox: { x: 0, y: 0, width: 1440, height: 400 },
          layout: { display: "block", position: "static" },
          confidence: 0.82,
          evidence: {
            source: "dom-geometry",
            pageUrl: "https://example.com/",
            selector: "section.hero",
          },
        },
      ],
      responsive: [
        {
          pageUrl: "https://example.com/",
          changes: [
            {
              kind: "navigation",
              property: "visibility",
              desktop: "visible",
              mobile: "hidden",
              confidence: 0.92,
              evidence: {
                source: "viewport-comparison",
                pageUrl: "https://example.com/",
              },
            },
          ],
        },
      ],
      observations: { kind: "raw-frequency", colors: [], fonts: [], raw: [] },
      summary: {
        tokens: 2,
        components: 1,
        layoutRegions: 1,
        responsiveChanges: 1,
        pagesAnalyzed: 1,
        viewportsAnalyzed: ["desktop", "mobile"],
      },
    });

    const design = await h.app.inject({
      method: "GET",
      url: `/v1/extractions/${job.id}/design?category=color`,
      headers: auth(h.aliceKey),
    });
    expect(design.statusCode).toBe(200);
    const designBody = design.json();
    expect(designBody.tokens).toHaveLength(1);
    expect(designBody.tokens[0]).toMatchObject({
      name: "primary",
      value: "#2563eb",
      confidence: 0.9,
    });
    expect(designBody.tokens[0].evidence.property).toBe("--brand-primary");
    expect(designBody.layoutRegions[0].type).toBe("hero");
    expect(designBody.responsive[0].changes[0].kind).toBe("navigation");

    const components = await h.app.inject({
      method: "GET",
      url: `/v1/extractions/${job.id}/components?type=card`,
      headers: auth(h.aliceKey),
    });
    expect(components.statusCode).toBe(200);
    expect(components.json().data[0]).toMatchObject({
      type: "card",
      inferred: true,
      label: "inferred visual pattern",
      count: 3,
    });

    // Cross-tenant + unauthenticated + bad filter.
    for (const url of [
      `/v1/extractions/${job.id}/design`,
      `/v1/extractions/${job.id}/components`,
    ]) {
      const cross = await h.app.inject({
        method: "GET",
        url,
        headers: auth(h.bobKey),
      });
      expect(cross.statusCode).toBe(404);
      const anon = await h.app.inject({ method: "GET", url });
      expect(anon.statusCode).toBe(401);
    }
    const badFilter = await h.app.inject({
      method: "GET",
      url: `/v1/extractions/${job.id}/design?category=nope`,
      headers: auth(h.aliceKey),
    });
    expect(badFilter.statusCode).toBe(400);
  });
});

describe("rate limiting", () => {
  it("limits per owner+IP with 429 envelope; other owner unaffected", async () => {
    const h = await makeHarness({ rateLimitMax: 3, rateLimitWindowMs: 60_000 });
    try {
      for (let i = 0; i < 3; i++) {
        const res = await h.app.inject({
          method: "GET",
          url: "/v1/extractions",
          headers: auth(h.aliceKey),
        });
        expect(res.statusCode).toBe(200);
      }
      const limited = await h.app.inject({
        method: "GET",
        url: "/v1/extractions",
        headers: auth(h.aliceKey),
      });
      expect(limited.statusCode).toBe(429);
      expect(limited.json().error).toMatchObject({ code: "RATE_LIMITED" });
      expect(limited.json().error.requestId).toMatch(/^req_/);

      const bob = await h.app.inject({
        method: "GET",
        url: "/v1/extractions",
        headers: auth(h.bobKey),
      });
      expect(bob.statusCode).toBe(200);
    } finally {
      await h.app.close();
      await rm(h.storageRoot, { recursive: true, force: true });
    }
  });
});
