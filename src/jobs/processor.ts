import { mkdir, stat } from "node:fs/promises";
import path from "node:path";
import { extractWebsite } from "../core/extract.js";
import type {
  ExtractOptions,
  ExtractResult,
  ExtractionMode,
} from "../core/types.js";
import type {
  JobRecord,
  JobWarning,
  OwnerScope,
  Repository,
} from "../db/types.js";
import {
  JobCancelledError,
  JobTimeoutError,
  TransientJobError,
  sanitizeError,
  sanitizeWarningMessage,
} from "./errors.js";

/**
 * Extraction job processor (Tahap A). The DB row is the source of
 * truth for status; the queue (BullMQ / in-memory) only delivers work
 * and drives retries. This function is queue-agnostic: callers pass
 * the attempt counters so transient failures can be re-queued.
 */

export type ExtractFn = (
  url: string,
  options: ExtractOptions,
) => Promise<ExtractResult>;

export interface ProcessorOptions {
  storageRoot: string;
  jobTimeoutMs: number;
  maxAttempts: number;
  cancelPollIntervalMs?: number;
  maxAssetBytes?: number;
  maxTotalBytes?: number;
  maxAssets?: number;
  /** Server-side crawl caps (config); job options can only lower them. */
  maxJobPages?: number;
  maxCrawlDepth?: number;
  /** Explicit private-target allowlist (tests only); default deny. */
  allowPrivateTargets?: string[];
  /** Injectable for tests; defaults to the real engine. */
  extractFn?: ExtractFn;
}

export interface ProcessJobInput {
  jobId: string;
  ownerId: string;
  /** 1-based attempt number of this delivery. */
  attempt: number;
}

export type ProcessOutcome =
  "completed" | "failed" | "cancelled" | "retry-queued" | "skipped";

const MAX_WARNINGS = 100;

function jobStorageKeys(jobId: string): {
  outDirName: string;
  manifestKey: string;
  zipKey: string;
} {
  return {
    outDirName: path.join("jobs", jobId),
    manifestKey: `jobs/${jobId}/manifest.json`,
    zipKey: `jobs/${jobId}.zip`,
  };
}

export async function processExtractionJob(
  repo: Repository,
  options: ProcessorOptions,
  input: ProcessJobInput,
): Promise<ProcessOutcome> {
  const owner: OwnerScope = { ownerId: input.ownerId };
  const job = await repo.getJob(owner, input.jobId);
  if (!job) return "skipped";
  if (job.status === "completed" || job.status === "failed") {
    return "skipped";
  }
  if (job.status === "cancelled" || job.cancelRequestedAt) {
    if (job.status !== "cancelled") {
      await repo.updateJobStatus(owner, job.id, {
        status: "cancelled",
        progress: { stage: "cancelled", percent: 100 },
        completedAt: new Date(),
      });
    }
    return "cancelled";
  }

  const extractFn = options.extractFn ?? extractWebsite;
  const keys = jobStorageKeys(job.id);
  const outDir = path.join(options.storageRoot, keys.outDirName);
  await mkdir(outDir, { recursive: true });

  await repo.updateJobStatus(owner, job.id, {
    status: "running",
    progress: { stage: "extracting", percent: 10 },
    error: null,
    attemptCount: input.attempt,
    startedAt: job.startedAt ?? new Date(),
    completedAt: null,
  });

  const controller = new AbortController();
  let cancelSeen = false;
  let timeoutSeen = false;
  const timeout = setTimeout(() => {
    timeoutSeen = true;
    controller.abort(new JobTimeoutError());
  }, options.jobTimeoutMs);
  timeout.unref?.();

  const pollMs = options.cancelPollIntervalMs ?? 1_000;
  const poller = setInterval(() => {
    void repo
      .isCancelRequested(owner, job.id)
      .then((requested) => {
        if (requested && !controller.signal.aborted) {
          cancelSeen = true;
          controller.abort(new JobCancelledError());
        }
      })
      .catch(() => undefined);
  }, pollMs);
  poller.unref?.();

  try {
    const jobOptions = job.options ?? {};
    const mode: ExtractionMode =
      jobOptions.mode === "quick" || jobOptions.mode === "deep"
        ? jobOptions.mode
        : "visual";
    const requestedPages =
      typeof jobOptions.maxPages === "number" ? jobOptions.maxPages : 5;
    const maxPages = Math.max(
      1,
      Math.min(requestedPages, options.maxJobPages ?? requestedPages),
    );
    const requestedDepth =
      typeof jobOptions.maxDepth === "number" ? jobOptions.maxDepth : 2;
    const maxDepth = Math.max(
      0,
      Math.min(requestedDepth, options.maxCrawlDepth ?? requestedDepth),
    );
    const result = await extractFn(job.targetUrl, {
      outDir,
      jobId: job.id,
      mode,
      maxPages,
      maxDepth,
      crawlExternal: jobOptions.crawlExternal === true,
      includeExternalAssets: jobOptions.includeExternalAssets !== false,
      signal: controller.signal,
      // Engine budget slightly inside the job budget so its own
      // deadline fires first in the common case; the abort above is
      // the hard stop that guarantees the browser is closed.
      timeoutMs: Math.max(5_000, options.jobTimeoutMs - 1_000),
      allowPrivateTargets: options.allowPrivateTargets,
      scrollPage: jobOptions.scrollPage !== false,
      screenshots: jobOptions.screenshots !== false,
      maxAssetBytes: options.maxAssetBytes,
      maxTotalBytes: options.maxTotalBytes,
      maxAssets: options.maxAssets,
    });

    if (cancelSeen || (await repo.isCancelRequested(owner, job.id))) {
      throw new JobCancelledError();
    }

    await repo.updateJobStatus(owner, job.id, {
      status: "running",
      progress: { stage: "persisting", percent: 90 },
    });
    const warnings = await persistResult(repo, owner, job, result, keys);
    await repo.updateJobStatus(owner, job.id, {
      status: "completed",
      progress: { stage: "completed", percent: 100 },
      warnings,
      result: {
        manifestStorageKey: keys.manifestKey,
        zipStorageKey: keys.zipKey,
        finalUrl: result.manifest.finalUrl,
        title: result.manifest.title,
        summary: { ...result.manifest.summary },
        design: {
          status: result.manifest.design.status,
          ...result.manifest.design.summary,
        },
      },
      error: null,
      completedAt: new Date(),
    });
    return "completed";
  } catch (error) {
    if (cancelSeen || error instanceof JobCancelledError) {
      await repo.updateJobStatus(owner, job.id, {
        status: "cancelled",
        progress: { stage: "cancelled", percent: 100 },
        error: null,
        completedAt: new Date(),
      });
      return "cancelled";
    }
    const sanitized = sanitizeError(
      timeoutSeen ? new JobTimeoutError() : error,
    );
    if (sanitized.transient && input.attempt < options.maxAttempts) {
      await repo.updateJobStatus(owner, job.id, {
        status: "queued",
        progress: { stage: "retry-queued", percent: 0 },
        error: { code: sanitized.code, message: sanitized.message },
      });
      // Ask the queue for another attempt (BullMQ backoff / in-memory).
      throw new TransientJobError(sanitized);
    }
    await repo.updateJobStatus(owner, job.id, {
      status: "failed",
      progress: { stage: "failed", percent: 100 },
      error: { code: sanitized.code, message: sanitized.message },
      completedAt: new Date(),
    });
    return "failed";
  } finally {
    clearTimeout(timeout);
    clearInterval(poller);
  }
}

async function persistResult(
  repo: Repository,
  owner: OwnerScope,
  job: JobRecord,
  result: ExtractResult,
  keys: ReturnType<typeof jobStorageKeys>,
): Promise<JobWarning[]> {
  const { manifest } = result;
  void keys;
  // Idempotent across retries: drop any partial rows from a prior attempt.
  await repo.deleteJobResults(owner, job.id);

  // All crawled pages, including skipped/failed with reasons.
  const pageIdByUrl = new Map<string, string>();
  let firstPageId: string | undefined;
  for (const manifestPage of manifest.pages) {
    const record = await repo.insertPage(owner, job.id, {
      url: manifestPage.finalUrl ?? manifestPage.url,
      title: manifestPage.title,
      status: manifestPage.status,
      depth: manifestPage.depth,
      skipReason: manifestPage.skipReason,
      statusCode: manifestPage.statusCode,
      viewport:
        manifestPage.status === "visited"
          ? { width: 1440, height: 900 }
          : undefined,
      metadata: {
        requestedUrl: manifestPage.url,
        canonicalUrl: manifestPage.canonicalUrl,
        discoveredFrom: manifestPage.discoveredFrom,
        // Untrusted page text, stored as data only.
        untrustedText: manifestPage.untrustedText,
        ...(firstPageId === undefined && manifestPage.status === "visited"
          ? {
              summary: manifest.summary,
              designHints: manifest.designHints,
              blockedRequests: manifest.blockedRequests.slice(0, 50),
            }
          : {}),
      },
    });
    if (record) {
      if (manifestPage.finalUrl)
        pageIdByUrl.set(manifestPage.finalUrl, record.id);
      pageIdByUrl.set(manifestPage.url, record.id);
      if (firstPageId === undefined && manifestPage.status === "visited") {
        firstPageId = record.id;
      }
    }
  }
  if (!firstPageId) {
    // Defensive fallback (manifest without visited pages).
    const page = await repo.insertPage(owner, job.id, {
      url: manifest.finalUrl,
      title: manifest.title,
      viewport: { width: 1440, height: 900 },
      metadata: { summary: manifest.summary },
    });
    firstPageId = page?.id;
    if (page) pageIdByUrl.set(manifest.finalUrl, page.id);
  }

  for (const asset of manifest.assets) {
    const provenancePage = asset.provenance[0]?.pageUrl;
    await repo.insertAsset(owner, job.id, {
      pageId:
        (provenancePage ? pageIdByUrl.get(provenancePage) : undefined) ??
        firstPageId,
      sourceUrl: asset.sourceUrls[0] ?? manifest.finalUrl,
      finalUrl: asset.finalUrl,
      assetType: asset.assetType,
      mimeType: asset.mimeType,
      extension: path.posix.extname(asset.localPath).slice(1) || undefined,
      byteSize: asset.sizeBytes,
      sha256: asset.sha256,
      storageKey: `jobs/${job.id}/${asset.localPath}`,
      altText: asset.provenance.find((p) => p.altText)?.altText,
      sourceContext: {
        sourceUrls: asset.sourceUrls,
        discoveredVia: asset.discoveredVia,
        provenance: asset.provenance,
        detectedMimeType: asset.detectedMimeType,
      },
    });
  }

  const desktopShotByPage = new Map<string, string>();
  for (const shot of manifest.screenshots) {
    const absolute = path.join(result.outDir, shot.localPath);
    const byteSize = await stat(absolute)
      .then((s) => s.size)
      .catch(() => shot.sizeBytes);
    const pageId = pageIdByUrl.get(shot.pageUrl) ?? firstPageId;
    const record = await repo.insertAsset(owner, job.id, {
      pageId,
      sourceUrl: shot.pageUrl,
      assetType: "screenshot",
      mimeType: "image/png",
      extension: "png",
      byteSize,
      storageKey: `jobs/${job.id}/${shot.localPath}`,
      width: shot.width,
      height: shot.height,
      sourceContext: { viewport: shot.viewport, pageUrl: shot.pageUrl },
    });
    if (shot.viewport === "desktop" && record && pageId) {
      desktopShotByPage.set(pageId, record.id);
    }
  }
  for (const [pageId, screenshotId] of desktopShotByPage) {
    await repo.updatePageScreenshot(owner, pageId, screenshotId);
  }

  // Visual intelligence rows (tokens/components/regions/responsive),
  // owner-scoped and replaced atomically-ish per attempt.
  await repo.replaceDesignAnalysis(owner, job.id, manifest.design, pageIdByUrl);

  const warnings: JobWarning[] = (manifest.warnings ?? [])
    .slice(0, MAX_WARNINGS)
    .map((warning) => ({
      code: warning.code,
      message: sanitizeWarningMessage(warning.message),
      sourceUrl: warning.sourceUrl ?? warning.pageUrl,
    }));
  if (warnings.length === 0) {
    for (const failed of manifest.failedAssets.slice(0, MAX_WARNINGS)) {
      warnings.push({
        code: "ASSET_DOWNLOAD_FAILED",
        message: sanitizeWarningMessage(failed.reason),
        sourceUrl: failed.sourceUrl,
      });
    }
  }
  return warnings.slice(0, MAX_WARNINGS);
}
