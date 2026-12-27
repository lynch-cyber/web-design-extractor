import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ExtractResult } from "../src/core/types.js";
import { InMemoryRepository } from "../src/db/in-memory-repository.js";
import { InMemoryExtractionQueue } from "../src/jobs/queue.js";
import type { ExtractFn, ProcessorOptions } from "../src/jobs/processor.js";
import { createExtractionJob } from "../src/jobs/service.js";
import { fakeManifest } from "./helpers/fake-manifest.js";

const owner = { ownerId: "owner-a" };

function fakeResult(outDir: string): ExtractResult {
  return { outDir, zipPath: `${outDir}.zip`, manifest: fakeManifest() };
}

describe("job processor + in-memory queue", () => {
  let storageRoot: string;
  let repo: InMemoryRepository;

  beforeEach(async () => {
    storageRoot = await mkdtemp(path.join(tmpdir(), "wde-storage-"));
    repo = new InMemoryRepository();
  });
  afterEach(async () => {
    await rm(storageRoot, { recursive: true, force: true });
  });

  function makeQueue(
    extractFn: ExtractFn,
    overrides: Partial<ProcessorOptions> = {},
  ): InMemoryExtractionQueue {
    const options: ProcessorOptions = {
      storageRoot,
      jobTimeoutMs: 10_000,
      maxAttempts: 3,
      cancelPollIntervalMs: 20,
      extractFn,
      ...overrides,
    };
    return new InMemoryExtractionQueue(repo, options, {
      concurrency: 1,
      retryBackoffMs: 10,
    });
  }

  it("queued -> completed, persists page/assets/warnings/result", async () => {
    const queue = makeQueue(async (_url, opts) => fakeResult(opts.outDir));
    const job = await createExtractionJob({ repo, queue }, owner, {
      url: "https://example.com/",
    });
    expect(job.status).toBe("queued");
    await queue.waitForIdle();

    const done = await repo.getJob(owner, job.id);
    expect(done?.status).toBe("completed");
    expect(done?.attemptCount).toBe(1);
    expect(done?.result?.manifestStorageKey).toBe(
      `jobs/${job.id}/manifest.json`,
    );
    expect(done?.warnings.map((w) => w.code)).toContain(
      "ASSET_DOWNLOAD_FAILED",
    );
    expect(done?.warnings.map((w) => w.code)).toContain(
      "REQUESTS_BLOCKED_BY_POLICY",
    );
    const pages = await repo.listPages(owner, job.id);
    // Visited page + skipped logout link persisted with reason.
    expect(pages).toHaveLength(2);
    expect(pages.find((pg) => pg.status === "skipped")?.skipReason).toBe(
      "dangerous-action",
    );
    const assets = await repo.listAssets(owner, job.id);
    expect(assets.total).toBe(1);
    expect(assets.items[0]?.storageKey).toBe(
      `jobs/${job.id}/assets/images/aaaa-a.png`,
    );
    // Cross-owner sees nothing.
    expect(await repo.getJob({ ownerId: "owner-b" }, job.id)).toBeNull();
    expect((await repo.listAssets({ ownerId: "owner-b" }, job.id)).total).toBe(
      0,
    );
    await queue.close();
  });

  it("retries transient failures, then completes", async () => {
    let calls = 0;
    const queue = makeQueue(async (_url, opts) => {
      calls++;
      if (calls < 3) throw new Error("connect ECONNRESET");
      return fakeResult(opts.outDir);
    });
    const job = await createExtractionJob({ repo, queue }, owner, {
      url: "https://example.com/",
    });
    await queue.waitForIdle();
    const done = await repo.getJob(owner, job.id);
    expect(calls).toBe(3);
    expect(done?.status).toBe("completed");
    expect(done?.attemptCount).toBe(3);
    expect(done?.errorCode).toBeNull();
    await queue.close();
  });

  it("non-transient failure is final and sanitized", async () => {
    let calls = 0;
    const queue = makeQueue(async () => {
      calls++;
      throw new Error("boom in /srv/app/storage with db.internal");
    });
    const job = await createExtractionJob({ repo, queue }, owner, {
      url: "https://example.com/",
    });
    await queue.waitForIdle();
    const done = await repo.getJob(owner, job.id);
    expect(calls).toBe(1);
    expect(done?.status).toBe("failed");
    expect(done?.errorCode).toBe("EXTRACTION_FAILED");
    expect(done?.errorMessage).not.toContain("/srv");
    expect(done?.errorMessage).not.toContain("db.internal");
    await queue.close();
  });

  it("transient failure exhausts attempts then fails", async () => {
    let calls = 0;
    const queue = makeQueue(async () => {
      calls++;
      throw new Error("socket hang up");
    });
    const job = await createExtractionJob({ repo, queue }, owner, {
      url: "https://example.com/",
    });
    await queue.waitForIdle();
    const done = await repo.getJob(owner, job.id);
    expect(calls).toBe(3);
    expect(done?.status).toBe("failed");
    expect(done?.errorCode).toBe("NETWORK_ERROR");
    await queue.close();
  });

  it("cancel while running aborts extraction and marks cancelled", async () => {
    let started!: () => void;
    const startedPromise = new Promise<void>((r) => (started = r));
    const queue = makeQueue(async (_url, opts) => {
      started();
      return new Promise<ExtractResult>((_resolve, reject) => {
        opts.signal?.addEventListener("abort", () =>
          reject(opts.signal?.reason),
        );
      });
    });
    const job = await createExtractionJob({ repo, queue }, owner, {
      url: "https://example.com/",
    });
    await startedPromise;
    const cancelling = await repo.requestCancel(owner, job.id);
    expect(cancelling?.status).toBe("running");
    expect(cancelling?.cancelRequestedAt).not.toBeNull();
    await queue.waitForIdle();
    const done = await repo.getJob(owner, job.id);
    expect(done?.status).toBe("cancelled");
    expect(done?.errorCode).toBeNull();
    await queue.close();
  });

  it("cancel while queued never runs the extractor", async () => {
    let calls = 0;
    const queue = makeQueue(async (_url, opts) => {
      calls++;
      return fakeResult(opts.outDir);
    });
    const job = await repo.createJob(owner, {
      targetUrl: "https://example.com/",
      normalizedOrigin: "https://example.com",
    });
    const cancelled = await repo.requestCancel(owner, job.id);
    expect(cancelled?.status).toBe("cancelled");
    await queue.enqueue({ jobId: job.id, ownerId: owner.ownerId });
    await queue.waitForIdle();
    expect(calls).toBe(0);
    expect((await repo.getJob(owner, job.id))?.status).toBe("cancelled");
    await queue.close();
  });

  it("per-job timeout aborts and is classified transient", async () => {
    const queue = makeQueue(
      async (_url, opts) =>
        new Promise<ExtractResult>((_resolve, reject) => {
          opts.signal?.addEventListener("abort", () =>
            reject(opts.signal?.reason),
          );
        }),
      { jobTimeoutMs: 150, maxAttempts: 1 },
    );
    const job = await createExtractionJob({ repo, queue }, owner, {
      url: "https://example.com/",
    });
    await queue.waitForIdle();
    const done = await repo.getJob(owner, job.id);
    expect(done?.status).toBe("failed");
    expect(done?.errorCode).toBe("EXTRACTION_TIMEOUT");
    await queue.close();
  });

  it("honors mode/maxPages/maxDepth/external options, capped by config", async () => {
    let seen: Parameters<ExtractFn>[1] | undefined;
    const queue = makeQueue(
      async (_url, opts) => {
        seen = opts;
        return fakeResult(opts.outDir);
      },
      { maxJobPages: 3, maxCrawlDepth: 1 },
    );
    const job = await createExtractionJob({ repo, queue }, owner, {
      url: "https://example.com/",
      options: {
        mode: "deep",
        maxPages: 99,
        maxDepth: 9,
        crawlExternal: true,
        includeExternalAssets: false,
        scrollPage: false,
        screenshots: false,
      },
    });
    await queue.waitForIdle();
    expect((await repo.getJob(owner, job.id))?.status).toBe("completed");
    expect(seen).toMatchObject({
      jobId: job.id,
      mode: "deep",
      maxPages: 3,
      maxDepth: 1,
      crawlExternal: true,
      includeExternalAssets: false,
      scrollPage: false,
      screenshots: false,
    });
    await queue.close();
  });

  it("createExtractionJob rejects blocked targets before persisting", async () => {
    const queue = makeQueue(async (_url, opts) => fakeResult(opts.outDir));
    await expect(
      createExtractionJob({ repo, queue }, owner, {
        url: "http://127.0.0.1:9999/admin",
      }),
    ).rejects.toMatchObject({ code: "TARGET_BLOCKED" });
    expect((await repo.listJobs(owner)).total).toBe(0);
    await queue.close();
  });
});
