import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import type { ExtractResult } from "../src/core/types.js";
import { runMigrations } from "../src/db/migrate.js";
import { createRepository } from "../src/db/pool.js";
import type { Repository } from "../src/db/types.js";
import {
  BullMqExtractionQueue,
  createExtractionWorker,
  type ExtractionWorkerHandle,
} from "../src/jobs/queue.js";
import { createExtractionJob } from "../src/jobs/service.js";
import { fakeManifest } from "./helpers/fake-manifest.js";
import {
  startTestPostgres,
  type TestPostgres,
} from "./helpers/test-postgres.js";
import {
  redisTestSkipReason,
  startTestRedis,
  type TestRedis,
} from "./helpers/test-redis.js";

/**
 * BullMQ + real Redis-protocol server (Valkey via redis-memory-server,
 * or TEST_REDIS_URL) + real PostgreSQL. The extractor is faked here —
 * the real engine is covered by job-lifecycle.integration.test.ts —
 * so this proves queue delivery, retry and DB status transitions.
 */
describe.skipIf(redisTestSkipReason !== null)("bullmq queue + worker", () => {
  let pg: TestPostgres;
  let redis: TestRedis;
  let repo: Repository;
  let storageRoot: string;
  let queue: BullMqExtractionQueue;
  let worker: ExtractionWorkerHandle;
  let extractCalls = 0;
  const owner = { ownerId: "bullmq-owner" };

  beforeAll(async () => {
    pg = await startTestPostgres();
    await runMigrations(pg.pool);
    repo = createRepository(pg.pool);
    redis = await startTestRedis();
    storageRoot = await mkdtemp(path.join(tmpdir(), "wde-bullmq-"));

    const config = loadConfig({
      DATABASE_URL: pg.connectionString,
      REDIS_URL: redis.url,
      STORAGE_ROOT: storageRoot,
      QUEUE_NAME: `extraction-test-${Date.now()}`,
      WORKER_CONCURRENCY: "2",
      JOB_MAX_ATTEMPTS: "3",
      JOB_RETRY_BACKOFF_MS: "100",
      CANCEL_POLL_INTERVAL_MS: "50",
    });
    queue = new BullMqExtractionQueue(config);
    worker = createExtractionWorker(config, repo, {
      storageRoot,
      jobTimeoutMs: 30_000,
      maxAttempts: 3,
      cancelPollIntervalMs: 50,
      extractFn: async (url, opts): Promise<ExtractResult> => {
        extractCalls++;
        if (url.includes("flaky") && extractCalls < 3) {
          throw new Error("connect ECONNRESET");
        }
        return {
          outDir: opts.outDir,
          zipPath: `${opts.outDir}.zip`,
          manifest: fakeManifest({
            requestedUrl: url,
            finalUrl: url,
            title: "Fake",
            assets: [],
            warnings: [],
            failedAssets: [],
            blockedRequests: [],
          }),
        };
      },
    });
  }, 900_000);

  afterAll(async () => {
    await worker?.close();
    await queue?.close();
    await redis?.stop();
    await pg?.stop();
    if (storageRoot) {
      await rm(storageRoot, { recursive: true, force: true });
    }
  });

  async function waitForStatus(
    jobId: string,
    status: string,
    timeoutMs = 60_000,
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const job = await repo.getJob(owner, jobId);
      if (job?.status === status) return;
      await new Promise((r) => setTimeout(r, 200));
    }
    const job = await repo.getJob(owner, jobId);
    throw new Error(
      `job ${jobId} stuck at ${job?.status} (${job?.errorCode}), wanted ${status}`,
    );
  }

  it("delivers, retries transient failures, completes in DB", async () => {
    extractCalls = 0;
    const job = await createExtractionJob({ repo, queue }, owner, {
      url: "https://flaky.example.com/",
    });
    expect(job.status).toBe("queued");
    await waitForStatus(job.id, "completed");
    expect(extractCalls).toBe(3);
    const done = await repo.getJob(owner, job.id);
    expect(done?.attemptCount).toBe(3);
    expect(done?.errorCode).toBeNull();
  }, 120_000);

  it("cancelled queued job is skipped by the worker", async () => {
    const job = await repo.createJob(owner, {
      targetUrl: "https://example.com/",
      normalizedOrigin: "https://example.com",
    });
    await repo.requestCancel(owner, job.id);
    const callsBefore = extractCalls;
    await queue.enqueue({ jobId: job.id, ownerId: owner.ownerId });
    // Give the worker a chance to (not) run it.
    await new Promise((r) => setTimeout(r, 2_000));
    expect(extractCalls).toBe(callsBefore);
    expect((await repo.getJob(owner, job.id))?.status).toBe("cancelled");
  }, 60_000);
});
