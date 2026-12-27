import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../src/db/migrate.js";
import { createRepository } from "../src/db/pool.js";
import type { Repository } from "../src/db/types.js";
import { InMemoryExtractionQueue } from "../src/jobs/queue.js";
import { createExtractionJob } from "../src/jobs/service.js";
import { startFixture, type Fixture } from "./fixture.js";
import {
  startTestPostgres,
  type TestPostgres,
} from "./helpers/test-postgres.js";

/**
 * Full Tahap A lifecycle against real PostgreSQL + the real extractor
 * engine + the local fixture site (private target allowlisted by
 * exact host:port, as in production test config).
 */
describe("job lifecycle (postgres + fixture + real engine)", () => {
  let pg: TestPostgres;
  let repo: Repository;
  let fixture: Fixture;
  let storageRoot: string;
  const owner = { ownerId: "lifecycle-owner" };

  beforeAll(async () => {
    pg = await startTestPostgres();
    await runMigrations(pg.pool);
    repo = createRepository(pg.pool);
    fixture = await startFixture();
    storageRoot = await mkdtemp(path.join(tmpdir(), "wde-lifecycle-"));
  }, 300_000);

  afterAll(async () => {
    await fixture?.close();
    await pg?.stop();
    if (storageRoot) await rm(storageRoot, { recursive: true, force: true });
  });

  function makeQueue(): InMemoryExtractionQueue {
    return new InMemoryExtractionQueue(
      repo,
      {
        storageRoot,
        jobTimeoutMs: 120_000,
        maxAttempts: 2,
        cancelPollIntervalMs: 100,
        allowPrivateTargets: [fixture.origin],
      },
      { concurrency: 1, retryBackoffMs: 10 },
    );
  }

  it("queued -> completed with pages/assets/screenshots persisted", async () => {
    const queue = makeQueue();
    const job = await createExtractionJob(
      { repo, queue, allowPrivateTargets: [fixture.origin] },
      owner,
      { url: fixture.baseUrl },
    );
    expect(job.status).toBe("queued");
    await queue.waitForIdle();

    const done = await repo.getJob(owner, job.id);
    expect(done?.status).toBe("completed");
    expect(done?.errorCode).toBeNull();
    expect(done?.result?.manifestStorageKey).toBe(
      `jobs/${job.id}/manifest.json`,
    );
    await access(path.join(storageRoot, "jobs", job.id, "manifest.json"));
    await access(path.join(storageRoot, "jobs", `${job.id}.zip`));

    const pages = await repo.listPages(owner, job.id);
    expect(pages).toHaveLength(1);
    expect(pages[0]?.title).toBe("Fixture Site");
    expect(pages[0]?.screenshotAssetId).not.toBeNull();

    const assets = await repo.listAssets(owner, job.id, { limit: 200 });
    const types = new Set(assets.items.map((a) => a.assetType));
    expect(types.has("image")).toBe(true);
    expect(types.has("svg")).toBe(true);
    expect(types.has("stylesheet")).toBe(true);
    expect(types.has("font")).toBe(true);
    expect(types.has("screenshot")).toBe(true);
    for (const asset of assets.items) {
      expect(asset.storageKey).toMatch(new RegExp(`^jobs/${job.id}/`));
      await access(path.join(storageRoot, asset.storageKey as string));
    }
    // Redirect-to-private probe was blocked by policy, recorded as warning.
    expect(fixture.secretHits()).toBe(0);
    expect(done?.warnings.map((w) => w.code)).toContain(
      "REQUESTS_BLOCKED_BY_POLICY",
    );
    await queue.close();
  }, 180_000);

  it("blocked target fails sanitized (no retry, no leak)", async () => {
    const queue = makeQueue();
    // Create directly (bypassing service validation) to prove the
    // worker-side policy also refuses private targets.
    const job = await repo.createJob(owner, {
      targetUrl: fixture.secretUrl,
      normalizedOrigin: new URL(fixture.secretUrl).origin,
    });
    await queue.enqueue({ jobId: job.id, ownerId: owner.ownerId });
    await queue.waitForIdle();
    const done = await repo.getJob(owner, job.id);
    expect(done?.status).toBe("failed");
    expect(done?.errorCode).toBe("TARGET_BLOCKED");
    expect(done?.attemptCount).toBe(1);
    expect(fixture.secretHits()).toBe(0);
    await queue.close();
  }, 60_000);

  it("cancelled queued job never extracts", async () => {
    const queue = makeQueue();
    const job = await repo.createJob(owner, {
      targetUrl: fixture.baseUrl,
      normalizedOrigin: new URL(fixture.baseUrl).origin,
    });
    await repo.requestCancel(owner, job.id);
    await queue.enqueue({ jobId: job.id, ownerId: owner.ownerId });
    await queue.waitForIdle();
    const done = await repo.getJob(owner, job.id);
    expect(done?.status).toBe("cancelled");
    expect(await repo.listPages(owner, job.id)).toHaveLength(0);
    await queue.close();
  }, 60_000);
});
