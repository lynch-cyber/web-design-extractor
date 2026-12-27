import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/api/app.js";
import { issueApiKey } from "../src/auth/api-keys.js";
import { loadConfig } from "../src/config.js";
import { runMigrations } from "../src/db/migrate.js";
import { createRepository } from "../src/db/pool.js";
import type { ExtractionQueue } from "../src/jobs/queue.js";
import {
  startTestPostgres,
  type TestPostgres,
} from "./helpers/test-postgres.js";

/**
 * API against real PostgreSQL (embedded binaries or TEST_DATABASE_URL):
 * auth lookup, job creation and owner scoping through PgRepository,
 * including malformed UUIDs not becoming pg errors / 500s. The queue
 * is a stub; BullMQ itself is covered by bullmq.integration.test.ts.
 */
describe("REST API on PostgreSQL", () => {
  let pg: TestPostgres;
  let app: FastifyInstance;
  let storageRoot: string;
  let aliceKey: string;
  let bobKey: string;
  const enqueued: string[] = [];

  beforeAll(async () => {
    pg = await startTestPostgres();
    await runMigrations(pg.pool);
    const repo = createRepository(pg.pool);
    storageRoot = await mkdtemp(path.join(tmpdir(), "wde-api-pg-"));
    const queue: ExtractionQueue = {
      enqueue: async (payload) => {
        enqueued.push(payload.jobId);
      },
      ping: async () => {},
      workerCount: async () => 1,
      close: async () => {},
    };
    app = await buildApp({
      config: { ...loadConfig({ NODE_ENV: "test" }), storageRoot },
      repo,
      queue,
      pingDatabase: async () => {
        await pg.pool.query("SELECT 1");
      },
      logger: false,
    });
    aliceKey = (
      await issueApiKey(repo, { ownerId: "alice" }, { label: "main" })
    ).rawKey;
    bobKey = (await issueApiKey(repo, { ownerId: "bob" }, { label: "main" }))
      .rawKey;
  }, 300_000);

  afterAll(async () => {
    await app?.close();
    await pg?.stop();
    if (storageRoot) await rm(storageRoot, { recursive: true, force: true });
  });

  it("ready reports database ok", async () => {
    const res = await app.inject({ method: "GET", url: "/ready" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      status: "ready",
      checks: { database: "ok", queue: "ok", workers: 1 },
    });
  });

  it("create → 202 persisted in pg; cross-tenant 404; malformed UUID 400", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/v1/extractions",
      headers: { authorization: `Bearer ${aliceKey}` },
      payload: { url: "https://example.com/" },
    });
    expect(created.statusCode).toBe(202);
    const job = created.json();
    expect(enqueued).toContain(job.id);

    const { rows } = await pg.pool.query(
      "SELECT status, owner_id FROM extraction_jobs WHERE id = $1",
      [job.id],
    );
    expect(rows[0]).toMatchObject({ status: "queued", owner_id: "alice" });

    const asBob = await app.inject({
      method: "GET",
      url: `/v1/extractions/${job.id}`,
      headers: { authorization: `Bearer ${bobKey}` },
    });
    expect(asBob.statusCode).toBe(404);

    for (const url of [
      "/v1/extractions/not-a-uuid",
      "/v1/exports/%27%20OR%201=1",
      "/v1/extractions/00000000-0000-4000-8000-000000000000",
    ]) {
      const res = await app.inject({
        method: "GET",
        url,
        headers: { authorization: `Bearer ${aliceKey}` },
      });
      expect(res.statusCode, url).toBeLessThan(500);
    }

    const cancel = await app.inject({
      method: "POST",
      url: `/v1/extractions/${job.id}/cancel`,
      headers: { authorization: `Bearer ${aliceKey}` },
      payload: {},
    });
    expect(cancel.statusCode).toBe(200);
    expect(cancel.json().status).toBe("cancelled");
  });
});
