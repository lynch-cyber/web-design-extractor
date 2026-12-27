import { Queue, Worker, type ConnectionOptions } from "bullmq";
import type { AppConfig } from "../config.js";
import type { Repository } from "../db/types.js";
import { TransientJobError } from "./errors.js";
import { processExtractionJob, type ProcessorOptions } from "./processor.js";

/**
 * Extraction queue abstraction (Tahap A).
 *
 * Production: BullMQ on Redis (`BullMqExtractionQueue` +
 * `createExtractionWorker`, run by `src/worker.ts`).
 * Tests / no-Redis development: `InMemoryExtractionQueue`, same
 * semantics (concurrency limit, transient-only retry with backoff).
 *
 * In both cases the DB row is the source of truth for job status;
 * the queue payload is only `{ jobId, ownerId }`.
 */

export interface ExtractionJobPayload {
  jobId: string;
  ownerId: string;
}

export interface ExtractionQueue {
  /** Accept a job for processing. Resolves once queued, not finished. */
  enqueue(payload: ExtractionJobPayload): Promise<void>;
  close(): Promise<void>;
  /** Readiness probe (Tahap B): resolves if the queue backend answers. */
  ping(): Promise<void>;
  /**
   * Connected worker count when the backend can report it
   * (BullMQ), otherwise null (in-memory queue runs in-process).
   */
  workerCount(): Promise<number | null>;
}

export function processorOptionsFromConfig(
  config: AppConfig,
): ProcessorOptions {
  return {
    storageRoot: config.storageRoot,
    jobTimeoutMs: config.jobTimeoutMs,
    maxAttempts: config.jobMaxAttempts,
    cancelPollIntervalMs: config.cancelPollIntervalMs,
    maxAssetBytes: config.maxAssetBytes,
    maxTotalBytes: config.maxTotalBytes,
    maxAssets: config.maxAssets,
    maxJobPages: config.maxJobPages,
    maxCrawlDepth: config.maxCrawlDepth,
    allowPrivateTargets: config.allowPrivateTargets,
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
    // Required by BullMQ blocking commands.
    maxRetriesPerRequest: null,
  };
}

export class BullMqExtractionQueue implements ExtractionQueue {
  private readonly queue: Queue<ExtractionJobPayload>;

  constructor(private readonly config: AppConfig) {
    if (!config.redisUrl) throw new Error("REDIS_URL is required");
    this.queue = new Queue<ExtractionJobPayload>(config.queueName, {
      connection: redisConnection(config.redisUrl),
      defaultJobOptions: {
        attempts: config.jobMaxAttempts,
        backoff: { type: "exponential", delay: config.jobRetryBackoffMs },
        removeOnComplete: { count: 1_000 },
        removeOnFail: { count: 1_000 },
      },
    });
  }

  async enqueue(payload: ExtractionJobPayload): Promise<void> {
    // jobId = extraction job id: re-enqueueing the same job is a no-op
    // while it is still in the queue (idempotent producer).
    await this.queue.add("extract", payload, { jobId: payload.jobId });
  }

  async ping(): Promise<void> {
    // Cheapest round-trip that proves Redis answers for this queue.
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

export interface ExtractionWorkerHandle {
  close(): Promise<void>;
}

export function createExtractionWorker(
  config: AppConfig,
  repo: Repository,
  processorOptions: ProcessorOptions = processorOptionsFromConfig(config),
): ExtractionWorkerHandle {
  if (!config.redisUrl) throw new Error("REDIS_URL is required");
  const worker = new Worker<ExtractionJobPayload>(
    config.queueName,
    async (job) => {
      await processExtractionJob(repo, processorOptions, {
        jobId: job.data.jobId,
        ownerId: job.data.ownerId,
        attempt: job.attemptsMade + 1,
      });
    },
    {
      connection: redisConnection(config.redisUrl),
      concurrency: config.workerConcurrency,
      // A stalled job (worker died mid-extraction) is redelivered;
      // the processor is idempotent across attempts.
      lockDuration: Math.min(
        Math.max(config.jobTimeoutMs + 30_000, 60_000),
        3_600_000,
      ),
    },
  );
  worker.on("error", (error) => {
    console.error(`[worker] queue error: ${error.message}`);
  });
  worker.on("failed", (job, error) => {
    // TransientJobError is the expected retry signal; anything else
    // reaching here already finalized the DB row as failed/cancelled
    // or is an infrastructure error worth logging (no payload secrets).
    if (!(error instanceof TransientJobError)) {
      console.error(
        `[worker] job ${job?.data.jobId ?? "?"} failed: ${error.message}`,
      );
    }
  });
  return {
    close: async () => {
      await worker.close();
    },
  };
}

/* --------------------------- in-memory --------------------------- */

export interface InMemoryQueueOptions {
  concurrency?: number;
  maxAttempts?: number;
  retryBackoffMs?: number;
}

export class InMemoryExtractionQueue implements ExtractionQueue {
  private readonly concurrency: number;
  private readonly maxAttempts: number;
  private readonly retryBackoffMs: number;
  private pending: ExtractionJobPayload[] = [];
  private running = 0;
  private idleWaiters: (() => void)[] = [];
  private closed = false;

  constructor(
    private readonly repo: Repository,
    private readonly processorOptions: ProcessorOptions,
    options: InMemoryQueueOptions = {},
  ) {
    this.concurrency = options.concurrency ?? 2;
    this.maxAttempts = options.maxAttempts ?? processorOptions.maxAttempts;
    this.retryBackoffMs = options.retryBackoffMs ?? 100;
  }

  async enqueue(payload: ExtractionJobPayload): Promise<void> {
    if (this.closed) throw new Error("queue is closed");
    this.pending.push(payload);
    this.pump();
  }

  async ping(): Promise<void> {
    if (this.closed) throw new Error("queue is closed");
  }

  async workerCount(): Promise<number | null> {
    return null; // in-process; no separate worker heartbeat
  }

  /** Test helper: resolves when nothing is pending or running. */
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
      const payload = this.pending.shift() as ExtractionJobPayload;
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

  private async run(payload: ExtractionJobPayload): Promise<void> {
    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      try {
        await processExtractionJob(
          this.repo,
          { ...this.processorOptions, maxAttempts: this.maxAttempts },
          { ...payload, attempt },
        );
        return;
      } catch (error) {
        if (error instanceof TransientJobError && attempt < this.maxAttempts) {
          const delay = this.retryBackoffMs * 2 ** (attempt - 1);
          if (delay > 0) {
            await new Promise((r) => setTimeout(r, delay));
          }
          continue;
        }
        return; // DB row already finalized by the processor
      }
    }
  }
}
