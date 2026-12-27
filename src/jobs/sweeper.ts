import type { AppConfig } from "../config.js";
import type { Repository } from "../db/types.js";
import { LocalStorage, type Storage } from "../storage/storage.js";

/**
 * Retention sweeper (v1.1.0, production hardening).
 *
 * Deletes, in bounded batches:
 * - expired exports (terminal status only) and their files;
 * - terminal extractions older than RETENTION_EXTRACTION_DAYS,
 *   with their asset/export files and `jobs/<id>/` output folder;
 * - OAuth device codes and tokens expired longer than the grace
 *   period (tokens only once expired + grace, so refresh-token
 *   reuse detection keeps working until then).
 *
 * Safety properties:
 * - Queued/running jobs and exports are never touched; every
 *   delete re-checks status/expiry in the repository, so a state
 *   change between listing and deleting cannot lose active work.
 * - Rows are deleted before files: a crash in between leaves an
 *   orphan file (disk leak, next sweep cannot see it — monitor
 *   storage growth), never a row pointing at a deleted file.
 * - Cross-process mutual exclusion via the repository sweep lock
 *   (Postgres advisory lock); a second sweeper skips its run.
 * - Dry-run counts and logs only.
 * - Summary logs carry counts only — never ids, URLs or secrets.
 */

export interface SweepSummary {
  dryRun: boolean;
  /** True when another sweeper held the lock and this run skipped. */
  skippedLocked: boolean;
  exportsDeleted: number;
  exportFilesDeleted: number;
  jobsDeleted: number;
  jobFilesDeleted: number;
  oauthDeviceCodesDeleted: number;
  oauthTokensDeleted: number;
  /** File deletions that failed (rows already gone; see header). */
  fileErrors: number;
}

export interface SweepDeps {
  repo: Repository;
  storage: Storage;
  config: Pick<
    AppConfig,
    "sweepBatchSize" | "retentionExtractionMs" | "retentionOauthGraceMs"
  >;
  now?: Date;
  dryRun?: boolean;
  log?: (message: string) => void;
}

const emptySummary = (dryRun: boolean): SweepSummary => ({
  dryRun,
  skippedLocked: false,
  exportsDeleted: 0,
  exportFilesDeleted: 0,
  jobsDeleted: 0,
  jobFilesDeleted: 0,
  oauthDeviceCodesDeleted: 0,
  oauthTokensDeleted: 0,
  fileErrors: 0,
});

export async function runSweep(deps: SweepDeps): Promise<SweepSummary> {
  const dryRun = deps.dryRun ?? false;
  const result = await deps.repo.withSweepLock(() => sweepLocked(deps, dryRun));
  if (result === null) {
    const summary = { ...emptySummary(dryRun), skippedLocked: true };
    deps.log?.("[sweep] skipped: another sweeper holds the lock");
    return summary;
  }
  deps.log?.(
    `[sweep] ${dryRun ? "dry-run " : ""}exports=${result.exportsDeleted} ` +
      `exportFiles=${result.exportFilesDeleted} jobs=${result.jobsDeleted} ` +
      `jobFiles=${result.jobFilesDeleted} ` +
      `oauthCodes=${result.oauthDeviceCodesDeleted} ` +
      `oauthTokens=${result.oauthTokensDeleted} ` +
      `fileErrors=${result.fileErrors}`,
  );
  return result;
}

async function sweepLocked(
  deps: SweepDeps,
  dryRun: boolean,
): Promise<SweepSummary> {
  const { repo, storage, config } = deps;
  const now = deps.now ?? new Date();
  const batch = config.sweepBatchSize;
  const summary = emptySummary(dryRun);

  const deleteFile = async (key: string | null): Promise<boolean> => {
    if (!key) return false;
    try {
      await storage.delete(key);
      return true;
    } catch {
      summary.fileErrors++;
      return false;
    }
  };

  /* Expired exports (their own expires_at; terminal only). */
  const expiredExports = await repo.listExpiredExports(now, batch);
  if (dryRun) {
    summary.exportsDeleted = expiredExports.length;
    summary.exportFilesDeleted = expiredExports.filter(
      (e) => e.storageKey,
    ).length;
  } else if (expiredExports.length > 0) {
    summary.exportsDeleted = await repo.deleteExpiredExports(
      expiredExports.map((e) => e.id),
      now,
    );
    for (const exp of expiredExports) {
      if (await deleteFile(exp.storageKey)) summary.exportFilesDeleted++;
    }
  }

  /* Terminal extractions past retention (0 = keep forever). */
  if (config.retentionExtractionMs > 0) {
    const cutoff = new Date(now.getTime() - config.retentionExtractionMs);
    const jobs = await repo.listRetentionJobs(cutoff, batch);
    if (dryRun) {
      summary.jobsDeleted = jobs.length;
    } else if (jobs.length > 0) {
      // Gather file keys owner-scoped before rows cascade away.
      const keysByJob = new Map<string, (string | null)[]>();
      for (const job of jobs) {
        const owner = { ownerId: job.ownerId };
        const keys: (string | null)[] = [
          job.result?.manifestStorageKey ?? null,
          job.result?.zipStorageKey ?? null,
        ];
        for (let offset = 0; ; offset += 200) {
          const page = await repo.listAssets(owner, job.id, {
            limit: 200,
            offset,
          });
          keys.push(...page.items.map((a) => a.storageKey));
          if (offset + page.items.length >= page.total) break;
        }
        const exports = await repo.listExports(owner, job.id);
        keys.push(...exports.map((e) => e.storageKey));
        keysByJob.set(job.id, keys);
      }
      summary.jobsDeleted = await repo.deleteRetentionJobs(
        jobs.map((j) => j.id),
        cutoff,
      );
      for (const job of jobs) {
        for (const key of keysByJob.get(job.id) ?? []) {
          if (await deleteFile(key)) summary.jobFilesDeleted++;
        }
        // Whole output folder (manifest, screenshots, deduped
        // assets) — keys above may not cover every file.
        try {
          await storage.deletePrefix(`jobs/${job.id}`);
        } catch {
          summary.fileErrors++;
        }
      }
    }
  }

  /* OAuth rows expired beyond the grace period. */
  const oauthCutoff = new Date(now.getTime() - config.retentionOauthGraceMs);
  const oauth = dryRun
    ? await repo.countExpiredOAuth(oauthCutoff, batch)
    : await repo.deleteExpiredOAuth(oauthCutoff, batch);
  summary.oauthDeviceCodesDeleted = oauth.deviceCodes;
  summary.oauthTokensDeleted = oauth.tokens;

  return summary;
}

/** Convenience constructor used by worker + `wde sweep`. */
export function sweepDepsFromConfig(
  config: AppConfig,
  repo: Repository,
): SweepDeps {
  return {
    repo,
    storage: new LocalStorage(config.storageRoot),
    config,
    dryRun: config.sweepDryRun,
    log: (message) => console.log(message),
  };
}
