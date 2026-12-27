import { TargetBlockedError } from "../security/url-policy.js";

/**
 * Error sanitization + retry classification for extraction jobs.
 *
 * Only `{ code, message }` from here may be persisted or returned to
 * clients. Messages are fixed strings per code — raw error text is
 * never copied, because it can contain filesystem paths, internal
 * hostnames, URLs with credentials, or stack fragments.
 */

export interface SanitizedError {
  code: string;
  message: string;
  /** True when retrying may succeed (network/browser transient). */
  transient: boolean;
}

const MESSAGES: Record<string, string> = {
  TARGET_BLOCKED: "Target URL was rejected by the network policy.",
  INVALID_TARGET: "Target URL is invalid.",
  EXTRACTION_TIMEOUT: "Extraction timed out.",
  EXTRACTION_CANCELLED: "Extraction was cancelled.",
  BROWSER_CRASHED: "The browser process failed during extraction.",
  NAVIGATION_FAILED: "The target page could not be loaded.",
  NETWORK_ERROR: "A network error occurred during extraction.",
  STORAGE_ERROR: "Extraction results could not be stored.",
  JOB_NOT_FOUND: "Job not found.",
  EXTRACTION_FAILED: "Extraction failed.",
};

export class JobCancelledError extends Error {
  readonly code = "EXTRACTION_CANCELLED";
  constructor() {
    super(MESSAGES.EXTRACTION_CANCELLED);
    this.name = "JobCancelledError";
  }
}

export class JobTimeoutError extends Error {
  readonly code = "EXTRACTION_TIMEOUT";
  constructor() {
    super(MESSAGES.EXTRACTION_TIMEOUT);
    this.name = "JobTimeoutError";
  }
}

/** Thrown by the processor to ask the queue for another attempt. */
export class TransientJobError extends Error {
  readonly sanitized: SanitizedError;
  constructor(sanitized: SanitizedError) {
    super(sanitized.message);
    this.name = "TransientJobError";
    this.sanitized = sanitized;
  }
}

const TRANSIENT_PATTERNS: { code: string; pattern: RegExp }[] = [
  { code: "EXTRACTION_TIMEOUT", pattern: /timeout|timed out|deadline/i },
  {
    code: "BROWSER_CRASHED",
    pattern:
      /target (page|context|browser).*closed|browser.*(closed|crashed|disconnected)|page crashed|protocol error/i,
  },
  {
    code: "NETWORK_ERROR",
    pattern:
      /ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE|socket hang up|network.*(error|unreachable)|fetch failed/i,
  },
  {
    code: "NAVIGATION_FAILED",
    pattern: /net::ERR_|navigation.*(failed|timeout)|ERR_NAME_NOT_RESOLVED/i,
  },
];

function errorText(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    return `${error.name} ${typeof code === "string" ? code : ""} ${error.message}`;
  }
  return String(error);
}

export function sanitizeError(error: unknown): SanitizedError {
  if (error instanceof TransientJobError) return error.sanitized;
  if (error instanceof JobCancelledError) {
    return {
      code: "EXTRACTION_CANCELLED",
      message: MESSAGES.EXTRACTION_CANCELLED as string,
      transient: false,
    };
  }
  if (error instanceof JobTimeoutError) {
    return {
      code: "EXTRACTION_TIMEOUT",
      message: MESSAGES.EXTRACTION_TIMEOUT as string,
      transient: true,
    };
  }
  if (error instanceof TargetBlockedError) {
    // Includes invalid URL / credentials / private target / DNS policy.
    return {
      code: "TARGET_BLOCKED",
      message: MESSAGES.TARGET_BLOCKED as string,
      transient: false,
    };
  }
  const text = errorText(error);
  // AbortError from our own cancel/timeout wiring is classified by the
  // processor before it reaches here; treat a stray one as cancelled.
  if (/AbortError|aborted/i.test(text)) {
    return {
      code: "EXTRACTION_CANCELLED",
      message: MESSAGES.EXTRACTION_CANCELLED as string,
      transient: false,
    };
  }
  for (const { code, pattern } of TRANSIENT_PATTERNS) {
    if (pattern.test(text)) {
      return { code, message: MESSAGES[code] as string, transient: true };
    }
  }
  if (/\b(ENOSPC|EACCES|EROFS|EISDIR|ENOTDIR)\b/.test(text)) {
    return {
      code: "STORAGE_ERROR",
      message: MESSAGES.STORAGE_ERROR as string,
      transient: false,
    };
  }
  return {
    code: "EXTRACTION_FAILED",
    message: MESSAGES.EXTRACTION_FAILED as string,
    transient: false,
  };
}

/** Sanitize a free-form warning reason (e.g. per-asset failure). */
export function sanitizeWarningMessage(raw: string): string {
  // Asset failure reasons from the engine look like "HTTP 404" or
  // "Asset too large (...)". Keep only a short, path-free prefix.
  const cleaned = raw
    .replace(/[A-Za-z]:\\[^\s]*/g, "[path]")
    .replace(/\/(?:[\w.-]+\/)+[\w.-]*/g, "[path]")
    .replace(/https?:\/\/[^\s]*@/g, "https://[redacted]@")
    .slice(0, 200)
    .trim();
  return cleaned || "Asset could not be downloaded.";
}
