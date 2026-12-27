import { validateTargetUrl } from "../security/url-policy.js";
import type { JobRecord, OwnerScope, Repository } from "../db/types.js";
import { sanitizeError } from "./errors.js";
import type { ExtractionQueue } from "./queue.js";

/**
 * Job creation service — the single entry point Tahap B's
 * `POST /v1/extractions` should call. Validates the target with the
 * SSRF policy (syntax/range; full DNS check happens again in the
 * worker before any browser launch), persists a `queued` row, then
 * enqueues. If enqueueing fails the row is marked failed with a
 * sanitized error instead of being stranded in `queued`.
 */

export interface CreateExtractionJobInput {
  url: string;
  projectId?: string;
  options?: Record<string, unknown>;
}

export interface JobServiceDeps {
  repo: Repository;
  queue: ExtractionQueue;
  allowPrivateTargets?: string[];
}

export async function createExtractionJob(
  deps: JobServiceDeps,
  owner: OwnerScope,
  input: CreateExtractionJobInput,
): Promise<JobRecord> {
  const target = validateTargetUrl(input.url, {
    allowPrivateTargets: deps.allowPrivateTargets,
  });
  const job = await deps.repo.createJob(owner, {
    targetUrl: target.href,
    normalizedOrigin: target.origin,
    projectId: input.projectId,
    options: input.options,
  });
  try {
    await deps.queue.enqueue({ jobId: job.id, ownerId: owner.ownerId });
  } catch (error) {
    const sanitized = sanitizeError(error);
    await deps.repo
      .updateJobStatus(owner, job.id, {
        status: "failed",
        progress: { stage: "failed", percent: 100 },
        error: {
          code: "QUEUE_UNAVAILABLE",
          message: "Extraction could not be queued. Please retry.",
        },
        completedAt: new Date(),
      })
      .catch(() => undefined);
    throw Object.assign(new Error(sanitized.message), {
      code: "QUEUE_UNAVAILABLE",
      jobId: job.id,
    });
  }
  return job;
}
