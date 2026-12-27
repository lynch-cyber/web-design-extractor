import { Queue, Worker, type ConnectionOptions } from "bullmq";
import type { AppConfig } from "../config.js";
import type { Repository } from "../db/types.js";
import { processExportJob, type ExportDeps } from "../exports/generate.js";

/**
 * Export queue (Tahap C), same pattern as the extraction queue:
 * BullMQ in production, in-memory adapter with identical semantics
 * for tests / no-Redis development. DB row is the source of truth
 * for export status; payload is only `{ exportId, ownerId }`.
 */

export interface ExportJobPayload {
  exportId: string;
  ownerId: string;
}

export interface ExportQueue {
  enqueue(payload: ExportJobPayload): Promise<void>;
  close(): Promise<void>;
  ping(): Promise<void>;
  workerCount(): Promise<number | null>;
}

export function exportDepsFromConfig(
  config: AppConfig,
  repo: Repository,
): ExportDeps {
  return {
    repo,
    storageRoot: config.storageRoot,
    exportTtlMs: config.exportTtlMs,
  };
}

function redisConnection(redisUrl: string): ConnectionOptions {
  const url = new URL(redisUrl);
  return {
    host: url.hostname,
    port: Number(url.port || 6379),
    username: url.username ? decodeURIComponent(url.username) : undefined,
    password: url.password ? decodeURIComponent(url.password) : undefined,
    db: url.pathname.length > 1 ? Number(url.pathname.slice(1)) : 0,
    tls: url.protocol === "rediss:" ? {} : undefined,
    maxRetriesPerRequest: null,
  };
}

export class BullMqExportQueue implements ExportQueue {
  private readonly queue: Queue<ExportJobPayload>;

  constructor(private readonly config: AppConfig) {
    if (!config.redisUrl) throw new Error("REDIS_URL is required");
    this.queue = new Queue<ExportJobPayload>(config.exportQueueName, {
      connection: redisConnection(config.redisUrl),
      defaultJobOptions: {
        attempts: config.jobMaxAttempts,
        backoff: { type: "exponential", delay: config.jobRetryBackoffMs },
        removeOnComplete: { count: 1_000 },
        removeOnFail: { count: 1_000 },
      },
    });
  }

  async enqueue(payload: ExportJobPayload): Promise<void> {
    await this.queue.add("export", payload, { jobId: payload.exportId });
  }

  async ping(): Promise<void> {
    await this.queue.getJobCounts("waiting");
  }

  async workerCount(): Promise<number | null> {
    const workers = await this.queue.getWorkers();
    return workers.length;
  }

  async close(): Promise<void> {
    await this.queue.close();
  }
}

export interface ExportWorkerHandle {
  close(): Promise<void>;
}

export function createExportWorker(
  config: AppConfig,
  repo: Repository,
): ExportWorkerHandle {
  if (!config.redisUrl) throw new Error("REDIS_URL is required");
  const deps = exportDepsFromConfig(config, repo);
  const worker = new Worker<ExportJobPayload>(
    config.exportQueueName,
    async (job) => {
      await processExportJob(deps, {
        exportId: job.data.exportId,
        ownerId: job.data.ownerId,
        attempt: job.attemptsMade + 1,
        maxAttempts: config.jobMaxAttempts,
      });
    },
    {
      connection: redisConnection(config.redisUrl),
      concurrency: config.workerConcurrency,
    },
  );
  worker.on("error", (error) => {
    console.error(`[export-worker] queue error: ${error.message}`);
  });
  worker.on("failed", (job, error) => {
    console.error(
      `[export-worker] export ${job?.data.exportId ?? "?"} attempt failed: ${error.message}`,
    );
  });
  return {
    close: async () => {
      await worker.close();
    },
  };
}

/* --------------------------- in-memory --------------------------- */

export class InMemoryExportQueue implements ExportQueue {
  private pending: ExportJobPayload[] = [];
  private running = 0;
  private idleWaiters: (() => void)[] = [];
  private closed = false;
  private readonly concurrency: number;
  private readonly maxAttempts: number;
  private readonly retryBackoffMs: number;

  constructor(
    private readonly deps: ExportDeps,
    options: {
      concurrency?: number;
      maxAttempts?: number;
      retryBackoffMs?: number;
    } = {},
  ) {
    this.concurrency = options.concurrency ?? 2;
    this.maxAttempts = options.maxAttempts ?? 3;
    this.retryBackoffMs = options.retryBackoffMs ?? 50;
  }

  async enqueue(payload: ExportJobPayload): Promise<void> {
    if (this.closed) throw new Error("queue is closed");
    this.pending.push(payload);
    this.pump();
  }

  async ping(): Promise<void> {
    if (this.closed) throw new Error("queue is closed");
  }

  async workerCount(): Promise<number | null> {
    return null;
  }

  async waitForIdle(): Promise<void> {
    if (this.pending.length === 0 && this.running === 0) return;
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.waitForIdle();
  }

  private pump(): void {
    while (this.running < this.concurrency && this.pending.length > 0) {
      const payload = this.pending.shift() as ExportJobPayload;
      this.running++;
      void this.run(payload)
        .catch(() => undefined)
        .finally(() => {
          this.running--;
          this.pump();
          if (this.pending.length === 0 && this.running === 0) {
            const waiters = this.idleWaiters.splice(0);
            for (const resolve of waiters) resolve();
          }
        });
    }
  }

  private async run(payload: ExportJobPayload): Promise<void> {
    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      try {
        await processExportJob(this.deps, {
          ...payload,
          attempt,
          maxAttempts: this.maxAttempts,
        });
        return;
      } catch {
        if (attempt < this.maxAttempts) {
          const delay = this.retryBackoffMs * 2 ** (attempt - 1);
          if (delay > 0) await new Promise((r) => setTimeout(r, delay));
          continue;
        }
        return; // DB row already finalized as failed
      }
    }
  }
}
