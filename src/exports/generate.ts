import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  designSystemFiles,
  EXPORT_DIRECTORIES,
  EXPORT_ROOT,
  pageIndexFile,
  toExportPath,
} from "../core/export-layout.js";
import { assertSafeEntryName, createZip, type ZipEntry } from "../core/zip.js";
import { resolveStoragePath } from "../storage/storage.js";
import type {
  ExportRecord,
  JobRecord,
  OwnerScope,
  Repository,
} from "../db/types.js";

/**
 * Export generation (Tahap C): asynchronous via the export queue
 * (src/jobs/export-queue.ts). POST creates a `queued` row and
 * enqueues; the worker calls `processExportJob`, which bundles the
 * job folder into the brief §5.6 ZIP layout under
 * `web-design-extractor-export/` (or copies manifest.json for JSON).
 * Pre-1.0 job folders are mapped into the v1.0 layout and missing
 * structure files (page-index, design-system) are synthesized.
 */

export { resolveStoragePath } from "../storage/storage.js";

export class ExportNotReadyError extends Error {
  readonly code = "EXPORT_NOT_READY";
  constructor(message: string) {
    super(message);
    this.name = "ExportNotReadyError";
  }
}

async function collectFiles(dir: string, prefix: string): Promise<ZipEntry[]> {
  const entries: ZipEntry[] = [];
  const names = (await readdir(dir, { withFileTypes: true })).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of names) {
    // Never follow symlinks out of the job folder.
    if (entry.isSymbolicLink()) continue;
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    const absolute = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      entries.push(...(await collectFiles(absolute, relative)));
    } else if (entry.isFile()) {
      entries.push({ name: relative, data: await readFile(absolute) });
    }
  }
  return entries;
}

/**
 * Build the export ZIP entries for a job folder. Exported for tests
 * (ZIP-slip / malicious filename coverage). Every entry name is
 * generated/mapped by us and validated; a manifest or filename that
 * tries to escape (`../`, absolute, backslash) is dropped, never
 * written into the archive.
 */
export async function buildExportZipEntries(
  jobDir: string,
): Promise<ZipEntry[]> {
  const files = await collectFiles(jobDir, "");
  const manifestFile = files.find((f) => f.name === "manifest.json");
  if (!manifestFile) {
    throw new ExportNotReadyError("Extraction manifest is missing.");
  }
  let manifest: Record<string, unknown> = {};
  try {
    manifest = JSON.parse(manifestFile.data.toString("utf8")) as Record<
      string,
      unknown
    >;
  } catch {
    throw new ExportNotReadyError("Extraction manifest is unreadable.");
  }

  const entries = new Map<string, ZipEntry>();
  for (const dir of EXPORT_DIRECTORIES) {
    entries.set(`${EXPORT_ROOT}/${dir}/`, {
      name: `${EXPORT_ROOT}/${dir}/`,
      data: Buffer.alloc(0),
    });
  }
  for (const file of files) {
    const mapped = toExportPath(file.name);
    if (!mapped) continue; // unsafe/temp path: never archived
    const name = `${EXPORT_ROOT}/${mapped}`;
    assertSafeEntryName(name);
    if (!entries.has(name)) entries.set(name, { name, data: file.data });
  }
  // Synthesize structure files for pre-1.0 job folders.
  const pageIndexName = `${EXPORT_ROOT}/pages/page-index.json`;
  if (!entries.has(pageIndexName)) {
    entries.set(pageIndexName, {
      name: pageIndexName,
      data: Buffer.from(
        JSON.stringify(
          pageIndexFile(manifest as Parameters<typeof pageIndexFile>[0]),
          null,
          2,
        ) + "\n",
        "utf8",
      ),
    });
  }
  for (const [name, content] of Object.entries(
    designSystemFiles(manifest as Parameters<typeof designSystemFiles>[0]),
  )) {
    const entryName = `${EXPORT_ROOT}/${name}`;
    if (!entries.has(entryName)) {
      entries.set(entryName, {
        name: entryName,
        data: Buffer.from(JSON.stringify(content, null, 2) + "\n", "utf8"),
      });
    }
  }
  return [...entries.values()].sort((x, y) => x.name.localeCompare(y.name));
}

export interface ExportDeps {
  repo: Repository;
  storageRoot: string;
  exportTtlMs: number;
}

/**
 * Create a queued export and hand it to the queue. Throws
 * ExportNotReadyError when the job is not completed. The returned
 * record is `queued`; generation happens in the worker.
 */
export async function createQueuedExport(
  deps: ExportDeps & {
    enqueue: (payload: { exportId: string; ownerId: string }) => Promise<void>;
  },
  owner: OwnerScope,
  job: JobRecord,
  format: "zip" | "json",
): Promise<ExportRecord> {
  if (job.status !== "completed") {
    throw new ExportNotReadyError(
      `Extraction is ${job.status}; exports require a completed job.`,
    );
  }
  const expiresAt = new Date(Date.now() + deps.exportTtlMs);
  const created = await deps.repo.createExport(owner, job.id, {
    format,
    expiresAt,
  });
  if (!created) {
    throw new ExportNotReadyError("Extraction not found.");
  }
  try {
    await deps.enqueue({ exportId: created.id, ownerId: owner.ownerId });
  } catch {
    await deps.repo
      .updateExport(owner, created.id, {
        status: "failed",
        error: {
          code: "QUEUE_UNAVAILABLE",
          message: "Export could not be queued. Please retry.",
        },
        completedAt: new Date(),
      })
      .catch(() => undefined);
    throw Object.assign(new Error("Export could not be queued."), {
      code: "QUEUE_UNAVAILABLE",
      exportId: created.id,
    });
  }
  return created;
}

export type ExportOutcome = "completed" | "failed" | "skipped" | "retry-queued";

/**
 * Worker-side export generation. Idempotent: a terminal export is
 * skipped. Transient failures re-queue (throw) until maxAttempts;
 * missing job files are final.
 */
export async function processExportJob(
  deps: ExportDeps,
  input: {
    exportId: string;
    ownerId: string;
    attempt: number;
    maxAttempts: number;
  },
): Promise<ExportOutcome> {
  const owner: OwnerScope = { ownerId: input.ownerId };
  const exp = await deps.repo.getExport(owner, input.exportId);
  if (!exp) return "skipped";
  if (
    exp.status === "completed" ||
    exp.status === "failed" ||
    exp.status === "cancelled"
  ) {
    return "skipped";
  }
  await deps.repo.updateExport(owner, exp.id, { status: "running" });
  try {
    const jobDir = resolveStoragePath(deps.storageRoot, `jobs/${exp.jobId}`);
    const jobDirStat = await stat(jobDir).catch(() => null);
    if (!jobDirStat?.isDirectory()) {
      throw new ExportNotReadyError(
        "Extraction files are no longer available.",
      );
    }
    let data: Buffer;
    let extension: string;
    if (exp.format === "json") {
      data = await readFile(path.join(jobDir, "manifest.json")).catch(() => {
        throw new ExportNotReadyError("Extraction manifest is missing.");
      });
      extension = "json";
    } else {
      data = createZip(await buildExportZipEntries(jobDir));
      extension = "zip";
    }
    const storageKey = `exports/${exp.id}.${extension}`;
    const absolute = resolveStoragePath(deps.storageRoot, storageKey);
    await mkdir(path.dirname(absolute), { recursive: true });
    await writeFile(absolute, data);
    const sha256 = createHash("sha256").update(data).digest("hex");
    await deps.repo.updateExport(owner, exp.id, {
      status: "completed",
      storageKey,
      byteSize: data.length,
      sha256,
      error: null,
      completedAt: new Date(),
    });
    return "completed";
  } catch (error) {
    const isNotReady = error instanceof ExportNotReadyError;
    if (!isNotReady && input.attempt < input.maxAttempts) {
      await deps.repo
        .updateExport(owner, exp.id, { status: "queued" })
        .catch(() => undefined);
      throw error; // queue redelivers with backoff
    }
    await deps.repo
      .updateExport(owner, exp.id, {
        status: "failed",
        error: {
          code: isNotReady ? "EXPORT_NOT_READY" : "EXPORT_FAILED",
          message: isNotReady
            ? (error as Error).message
            : "Export generation failed.",
        },
        completedAt: new Date(),
      })
      .catch(() => undefined);
    return "failed";
  }
}
