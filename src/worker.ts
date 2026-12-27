import { writeFile } from "node:fs/promises";
import { loadConfig } from "./config.js";
import { createPool, createRepository } from "./db/pool.js";
import { createExtractionWorker } from "./jobs/queue.js";
import { createExportWorker } from "./jobs/export-queue.js";

/**
 * Extraction worker process (`npm run worker`).
 * Requires DATABASE_URL + REDIS_URL and a migrated database
 * (`npm run migrate`). Graceful shutdown on SIGINT/SIGTERM: stop
 * taking new jobs, let in-flight extractions finish (bounded by the
 * per-job timeout), then close the pool.
 */
const config = loadConfig(process.env, {
  requireDatabase: true,
  requireRedis: true,
});
const pool = createPool(config);
const repo = createRepository(pool);
const worker = createExtractionWorker(config, repo);
const exportWorker = createExportWorker(config, repo);

console.log(
  `[worker] queue=${config.queueName} exportQueue=${config.exportQueueName} concurrency=${config.workerConcurrency} ` +
    `jobTimeoutMs=${config.jobTimeoutMs} storage=${config.storageRoot}`,
);
if (config.allowPrivateTargets?.length) {
  console.warn(
    `[worker] WARNING: private targets allowlisted for: ${config.allowPrivateTargets.join(", ")}`,
  );
}

/**
 * Liveness heartbeat for container healthchecks (Tahap D): touch a
 * file every 15 s. This proves the worker process/event loop is
 * alive; it does NOT prove queue progress — use the API `/ready`
 * endpoint (connected worker count) and queue metrics for that.
 * Path override: WORKER_HEARTBEAT_FILE (default /tmp/...).
 */
const heartbeatFile =
  process.env.WORKER_HEARTBEAT_FILE ?? "/tmp/wde-worker-heartbeat";
const touchHeartbeat = () =>
  void writeFile(heartbeatFile, new Date().toISOString()).catch(
    () => undefined,
  );
touchHeartbeat();
const heartbeatTimer = setInterval(touchHeartbeat, 15_000);
heartbeatTimer.unref();

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(heartbeatTimer);
  console.log(`[worker] ${signal} received, shutting down…`);
  await worker.close().catch(() => undefined);
  await exportWorker.close().catch(() => undefined);
  await pool.end().catch(() => undefined);
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
