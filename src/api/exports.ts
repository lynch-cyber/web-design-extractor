/**
 * Backwards-compatible re-exports. Export generation moved to
 * src/exports/generate.ts and became asynchronous in Tahap C
 * (POST → 202 queued, worker generates, GET/download unchanged).
 */
export {
  buildExportZipEntries,
  createQueuedExport,
  ExportNotReadyError,
  processExportJob,
  resolveStoragePath,
  type ExportDeps as GenerateExportDeps,
  type ExportOutcome,
} from "../exports/generate.js";
