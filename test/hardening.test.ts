import { mkdtemp, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/api/app.js";
import { issueApiKey } from "../src/auth/api-keys.js";
import { mintSignedDownloadUrl } from "../src/auth/signed-urls.js";
import { ConfigError, loadConfig, type AppConfig } from "../src/config.js";
import { InMemoryRepository } from "../src/db/in-memory-repository.js";
import type { ExtractionQueue } from "../src/jobs/queue.js";
import { runSweep } from "../src/jobs/sweeper.js";
import { LocalStorage } from "../src/storage/storage.js";

/**
 * Production hardening (v1.1.0): signed download URLs + retention
 * sweeper + signing-secret config rules.
 */

class StubQueue implements ExtractionQueue {
  async enqueue(): Promise<void> {}
  async ping(): Promise<void> {}
  async workerCount(): Promise<number | null> {
    return null;
  }
  async close(): Promise<void> {}
}

const DAY = 86_400_000;

describe("signing secret config", () => {
  it("production without WDE_SIGNING_SECRET fails startup", () => {
    expect(() => loadConfig({ NODE_ENV: "production" })).toThrow(ConfigError);
    expect(() => loadConfig({ NODE_ENV: "production" })).toThrow(
      /WDE_SIGNING_SECRET/,
    );
  });

  it("short secret is rejected everywhere, value never echoed", () => {
    try {
      loadConfig({ NODE_ENV: "production", WDE_SIGNING_SECRET: "shorty" });
      expect.unreachable();
    } catch (error) {
      expect((error as Error).message).toContain("WDE_SIGNING_SECRET");
      expect((error as Error).message).not.toContain("shorty");
    }
    expect(() => loadConfig({ WDE_SIGNING_SECRET: "shorty" })).toThrow(
      ConfigError,
    );
  });

  it("production with a real secret starts; dev gets an ephemeral one", () => {
    const prod = loadConfig({
      NODE_ENV: "production",
      WDE_SIGNING_SECRET: "x".repeat(64),
    });
    expect(prod.signingSecretEphemeral).toBe(false);
    const dev = loadConfig({ NODE_ENV: "test" });
    expect(dev.signingSecretEphemeral).toBe(true);
    expect(dev.signingSecret.length).toBeGreaterThanOrEqual(32);
    expect(dev.signedUrlTtlMs).toBe(300_000);
    expect(dev.sweepIntervalMs).toBe(3_600_000);
    expect(dev.retentionExtractionMs).toBe(30 * DAY);
  });
});

describe("signed download URLs", () => {
  let app: FastifyInstance;
  let repo: InMemoryRepository;
  let config: AppConfig;
  let storageRoot: string;
  let aliceKey: string;
  let bobKey: string;
  let exportId: string;
  let assetId: string;

  const auth = (key: string) => ({ authorization: `Bearer ${key}` });

  beforeEach(async () => {
    storageRoot = await mkdtemp(path.join(tmpdir(), "wde-hardening-"));
    config = { ...loadConfig({ NODE_ENV: "test" }), storageRoot };
    repo = new InMemoryRepository();
    app = await buildApp({
      config,
      repo,
      queue: new StubQueue(),
      logger: false,
    });
    aliceKey = (
      await issueApiKey(repo, { ownerId: "alice" }, { label: "main" })
    ).rawKey;
    bobKey = (await issueApiKey(repo, { ownerId: "bob" }, { label: "main" }))
      .rawKey;

    const job = await repo.createJob(
      { ownerId: "alice" },
      {
        targetUrl: "https://example.com/",
        normalizedOrigin: "https://example.com",
      },
    );
    await repo.updateJobStatus({ ownerId: "alice" }, job.id, {
      status: "completed",
      completedAt: new Date(),
    });
    const asset = await repo.insertAsset({ ownerId: "alice" }, job.id, {
      sourceUrl: "https://example.com/logo.png",
      assetType: "image",
      mimeType: "image/png",
      extension: "png",
      storageKey: `jobs/${job.id}/assets/logo.png`,
    });
    assetId = (asset as { id: string }).id;
    await mkdir(path.join(storageRoot, "jobs", job.id, "assets"), {
      recursive: true,
    });
    await writeFile(
      path.join(storageRoot, "jobs", job.id, "assets", "logo.png"),
      "PNGDATA",
    );

    const exp = await repo.createExport({ ownerId: "alice" }, job.id, {
      format: "zip",
      expiresAt: new Date(Date.now() + DAY),
    });
    exportId = (exp as { id: string }).id;
    await mkdir(path.join(storageRoot, "exports"), { recursive: true });
    await writeFile(
      path.join(storageRoot, "exports", `${exportId}.zip`),
      "ZIPDATA",
    );
    await repo.updateExport({ ownerId: "alice" }, exportId, {
      status: "completed",
      storageKey: `exports/${exportId}.zip`,
      completedAt: new Date(),
    });
  });

  afterEach(async () => {
    await app.close();
    await rm(storageRoot, { recursive: true, force: true });
  });

  const mint = async (key: string, url: string) =>
    app.inject({ method: "POST", url, headers: auth(key), payload: {} });

  it("mint -> download without any API key works for export and asset", async () => {
    const minted = await mint(aliceKey, `/v1/exports/${exportId}/download-url`);
    expect(minted.statusCode).toBe(200);
    const { path: signedPath, expiresInSeconds } = minted.json();
    expect(expiresInSeconds).toBeGreaterThan(0);
    expect(expiresInSeconds).toBeLessThanOrEqual(300);

    const download = await app.inject({ method: "GET", url: signedPath });
    expect(download.statusCode).toBe(200);
    expect(download.body).toBe("ZIPDATA");

    const mintedAsset = await mint(
      aliceKey,
      `/v1/assets/${assetId}/download-url`,
    );
    expect(mintedAsset.statusCode).toBe(200);
    const assetDownload = await app.inject({
      method: "GET",
      url: mintedAsset.json().path,
    });
    expect(assetDownload.statusCode).toBe(200);
    expect(assetDownload.body).toBe("PNGDATA");
    expect(assetDownload.headers["content-type"]).toContain("image/png");
  });

  it("authenticated download still works; unauthenticated without sig is 401", async () => {
    const withKey = await app.inject({
      method: "GET",
      url: `/v1/exports/${exportId}/download`,
      headers: auth(aliceKey),
    });
    expect(withKey.statusCode).toBe(200);
    const noKey = await app.inject({
      method: "GET",
      url: `/v1/exports/${exportId}/download`,
    });
    expect(noKey.statusCode).toBe(401);
    const crossOwner = await app.inject({
      method: "GET",
      url: `/v1/exports/${exportId}/download`,
      headers: auth(bobKey),
    });
    expect(crossOwner.statusCode).toBe(404);
  });

  it("tampered signature, expiry and resource are rejected 403", async () => {
    const minted = await mint(aliceKey, `/v1/exports/${exportId}/download-url`);
    const signedPath: string = minted.json().path;
    const [base, query] = signedPath.split("?");
    const params = new URLSearchParams(query);

    const badSig = new URLSearchParams(params);
    badSig.set("sig", "A".repeat((params.get("sig") as string).length));
    expect(
      (await app.inject({ method: "GET", url: `${base}?${badSig}` }))
        .statusCode,
    ).toBe(403);

    const badExp = new URLSearchParams(params);
    badExp.set("exp", String(Number(params.get("exp")) + 86_400));
    expect(
      (await app.inject({ method: "GET", url: `${base}?${badExp}` }))
        .statusCode,
    ).toBe(403);

    // Same signature, retargeted at the asset route/id.
    const retargeted = `/v1/assets/${assetId}/download?${params}`;
    expect(
      (await app.inject({ method: "GET", url: retargeted })).statusCode,
    ).toBe(403);
  });

  it("expired signed URL is rejected 403 SIGNED_URL_EXPIRED", async () => {
    const expired = mintSignedDownloadUrl(config, {
      ownerId: "alice",
      type: "export",
      resourceId: exportId,
      now: new Date(Date.now() - 600_000),
      ttlMs: 300_000,
    });
    const res = await app.inject({ method: "GET", url: expired.path });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe("SIGNED_URL_EXPIRED");
  });

  it("wrong-owner minting is 404; read scope can mint", async () => {
    expect(
      (await mint(bobKey, `/v1/exports/${exportId}/download-url`)).statusCode,
    ).toBe(404);
    expect(
      (await mint(bobKey, `/v1/assets/${assetId}/download-url`)).statusCode,
    ).toBe(404);
    const readOnly = (
      await issueApiKey(
        repo,
        { ownerId: "alice" },
        { label: "ro", scopes: ["extract:read"] },
      )
    ).rawKey;
    expect(
      (await mint(readOnly, `/v1/exports/${exportId}/download-url`)).statusCode,
    ).toBe(200);
  });
});

describe("retention sweeper", () => {
  let repo: InMemoryRepository;
  let storageRoot: string;
  let storage: LocalStorage;
  const now = new Date("2026-12-28T00:00:00Z");

  const sweepConfig = {
    sweepBatchSize: 100,
    retentionExtractionMs: 30 * DAY,
    retentionOauthGraceMs: 7 * DAY,
  };

  const makeJob = async (
    status: "completed" | "running" | "queued",
    ageDays: number,
    withFile: boolean,
  ) => {
    const job = await repo.createJob(
      { ownerId: "alice" },
      {
        targetUrl: "https://example.com/",
        normalizedOrigin: "https://example.com",
      },
    );
    const when = new Date(now.getTime() - ageDays * DAY);
    await repo.updateJobStatus({ ownerId: "alice" }, job.id, {
      status,
      completedAt: status === "completed" ? when : null,
    });
    // updatedAt is stamped by the repo; age it via completedAt only
    // for terminal jobs (sweeper uses coalesce(completed, updated)).
    if (withFile) {
      await repo.insertAsset({ ownerId: "alice" }, job.id, {
        sourceUrl: "https://example.com/a.png",
        assetType: "image",
        storageKey: `jobs/${job.id}/assets/a.png`,
      });
      await mkdir(path.join(storageRoot, "jobs", job.id, "assets"), {
        recursive: true,
      });
      await writeFile(
        path.join(storageRoot, "jobs", job.id, "assets", "a.png"),
        "DATA",
      );
      await writeFile(
        path.join(storageRoot, "jobs", job.id, "manifest.json"),
        "{}",
      );
    }
    return job;
  };

  const makeExport = async (
    jobId: string,
    expiresAt: Date,
    status: "completed" | "running" = "completed",
  ) => {
    const exp = await repo.createExport({ ownerId: "alice" }, jobId, {
      format: "zip",
      expiresAt,
    });
    const id = (exp as { id: string }).id;
    await mkdir(path.join(storageRoot, "exports"), { recursive: true });
    await writeFile(path.join(storageRoot, "exports", `${id}.zip`), "ZIP");
    await repo.updateExport({ ownerId: "alice" }, id, {
      status,
      storageKey: `exports/${id}.zip`,
      completedAt: now,
    });
    return id;
  };

  beforeEach(async () => {
    repo = new InMemoryRepository();
    storageRoot = await mkdtemp(path.join(tmpdir(), "wde-sweep-"));
    storage = new LocalStorage(storageRoot);
  });

  afterEach(async () => {
    await rm(storageRoot, { recursive: true, force: true });
  });

  it("deletes expired exports + files, old terminal jobs + files, stale OAuth; keeps the rest", async () => {
    const recentJob = await makeJob("completed", 1, true);
    const oldJob = await makeJob("completed", 40, true);
    const runningJob = await makeJob("running", 40, false);
    const expiredExport = await makeExport(
      recentJob.id,
      new Date(now.getTime() - DAY),
    );
    const liveExport = await makeExport(
      recentJob.id,
      new Date(now.getTime() + DAY),
    );
    const runningExpired = await makeExport(
      recentJob.id,
      new Date(now.getTime() - DAY),
      "running",
    );

    await repo.createOAuthDeviceCode({
      clientId: "opencode",
      deviceCodeHash: "a".repeat(64),
      userCodeHash: "b".repeat(64),
      requestedScopes: ["extract:read"],
      audience: "http://127.0.0.1:3000/mcp",
      intervalSeconds: 5,
      expiresAt: new Date(now.getTime() - 8 * DAY),
    });
    await repo.createOAuthDeviceCode({
      clientId: "opencode",
      deviceCodeHash: "c".repeat(64),
      userCodeHash: "d".repeat(64),
      requestedScopes: ["extract:read"],
      audience: "http://127.0.0.1:3000/mcp",
      intervalSeconds: 5,
      expiresAt: new Date(now.getTime() - DAY), // expired, within grace
    });
    await repo.createOAuthToken({
      kind: "refresh",
      tokenHash: "e".repeat(64),
      familyId: "fam-1",
      ownerId: "alice",
      clientId: "opencode",
      scopes: ["extract:read"],
      audience: "http://127.0.0.1:3000/mcp",
      expiresAt: new Date(now.getTime() - 8 * DAY),
    });
    await repo.createOAuthToken({
      kind: "access",
      tokenHash: "f".repeat(64),
      familyId: "fam-1",
      ownerId: "alice",
      clientId: "opencode",
      scopes: ["extract:read"],
      audience: "http://127.0.0.1:3000/mcp",
      expiresAt: new Date(now.getTime() + DAY),
    });

    const summary = await runSweep({
      repo,
      storage,
      config: sweepConfig,
      now,
    });
    expect(summary.exportsDeleted).toBe(1);
    expect(summary.jobsDeleted).toBe(1);
    expect(summary.oauthDeviceCodesDeleted).toBe(1);
    expect(summary.oauthTokensDeleted).toBe(1);
    expect(summary.fileErrors).toBe(0);

    // Rows: expired/old gone, everything else kept.
    expect(await repo.getExportById(expiredExport)).toBeNull();
    expect(await repo.getExportById(liveExport)).not.toBeNull();
    expect(await repo.getExportById(runningExpired)).not.toBeNull();
    expect(await repo.getJob({ ownerId: "alice" }, oldJob.id)).toBeNull();
    expect(
      await repo.getJob({ ownerId: "alice" }, recentJob.id),
    ).not.toBeNull();
    expect(
      await repo.getJob({ ownerId: "alice" }, runningJob.id),
    ).not.toBeNull();

    // Files: expired export + old job folder gone, live ones kept.
    await expect(
      stat(path.join(storageRoot, "exports", `${expiredExport}.zip`)),
    ).rejects.toThrow();
    await expect(
      stat(path.join(storageRoot, "jobs", oldJob.id)),
    ).rejects.toThrow();
    await expect(
      stat(path.join(storageRoot, "exports", `${liveExport}.zip`)),
    ).resolves.toBeTruthy();
    await expect(
      stat(path.join(storageRoot, "jobs", recentJob.id, "manifest.json")),
    ).resolves.toBeTruthy();
  });

  it("dry-run counts but deletes nothing", async () => {
    const oldJob = await makeJob("completed", 40, true);
    await makeExport(oldJob.id, new Date(now.getTime() - DAY));
    const summary = await runSweep({
      repo,
      storage,
      config: sweepConfig,
      now,
      dryRun: true,
    });
    expect(summary.dryRun).toBe(true);
    expect(summary.exportsDeleted).toBe(1);
    expect(summary.jobsDeleted).toBe(1);
    expect(await repo.getJob({ ownerId: "alice" }, oldJob.id)).not.toBeNull();
    await expect(
      stat(path.join(storageRoot, "jobs", oldJob.id, "manifest.json")),
    ).resolves.toBeTruthy();
  });

  it("batch bound is respected per category", async () => {
    for (let i = 0; i < 3; i++) await makeJob("completed", 40, false);
    const summary = await runSweep({
      repo,
      storage,
      config: { ...sweepConfig, sweepBatchSize: 2 },
      now,
    });
    expect(summary.jobsDeleted).toBe(2);
    const second = await runSweep({
      repo,
      storage,
      config: { ...sweepConfig, sweepBatchSize: 2 },
      now,
    });
    expect(second.jobsDeleted).toBe(1);
  });

  it("retention 0 keeps terminal jobs forever", async () => {
    const oldJob = await makeJob("completed", 400, false);
    const summary = await runSweep({
      repo,
      storage,
      config: { ...sweepConfig, retentionExtractionMs: 0 },
      now,
    });
    expect(summary.jobsDeleted).toBe(0);
    expect(await repo.getJob({ ownerId: "alice" }, oldJob.id)).not.toBeNull();
  });
});
