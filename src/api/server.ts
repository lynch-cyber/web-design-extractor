import { loadConfig } from "../config.js";
import { createPool, createRepository } from "../db/pool.js";
import { BullMqExtractionQueue } from "../jobs/queue.js";
import { BullMqExportQueue } from "../jobs/export-queue.js";
import { buildApp } from "./app.js";

/**
 * API process bootstrap (`npm run dev` / `npm start`).
 * Requires DATABASE_URL + REDIS_URL and a migrated database
 * (`npm run migrate`); extraction itself runs in the worker process
 * (`npm run worker`). Binds HOST (default 127.0.0.1) — put a reverse
 * proxy in front before exposing beyond loopback.
 */
const config = loadConfig(process.env, {
  requireDatabase: true,
  requireRedis: true,
});
const pool = createPool(config);
const repo = createRepository(pool);
const queue = new BullMqExtractionQueue(config);
const exportQueue = new BullMqExportQueue(config);

const app = await buildApp({
  config,
  repo,
  queue,
  exportQueue,
  pingDatabase: async () => {
    await pool.query("SELECT 1");
  },
});

if (config.allowPrivateTargets?.length) {
  app.log.warn(
    `WARNING: private targets allowlisted for: ${config.allowPrivateTargets.join(", ")}`,
  );
}

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  app.log.info(`${signal} received, shutting down…`);
  await app.close().catch(() => undefined);
  await queue.close().catch(() => undefined);
  await exportQueue.close().catch(() => undefined);
  await pool.end().catch(() => undefined);
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

await app.listen({ host: config.host, port: config.port });
