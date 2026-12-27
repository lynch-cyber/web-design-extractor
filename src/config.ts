import { randomBytes } from "node:crypto";
import path from "node:path";
import { z } from "zod";

/**
 * Central, validated configuration (Tahap A).
 *
 * Rules:
 * - Nothing here weakens the SSRF guard. `ALLOW_PRIVATE_TARGETS` only
 *   accepts an explicit comma-separated allowlist of `host` or
 *   `host:port` entries (for local test fixtures). Blanket values such
 *   as `true` / `*` are rejected at startup.
 * - `DATABASE_URL` / `REDIS_URL` are only required by the processes
 *   that use them (migrate / worker / API); pass the matching
 *   `require*` flag so e.g. the CLI keeps working without them.
 * - Validation errors name the offending variable but never echo its
 *   value (URLs may embed credentials).
 */

const intFromEnv = (min: number, max: number) =>
  z.coerce.number().int().min(min).max(max);

const allowPrivateTargetsSchema = z
  .string()
  .optional()
  .transform((raw, ctx): string[] | undefined => {
    if (raw === undefined || raw.trim() === "") return undefined;
    const entries = raw
      .split(",")
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean);
    for (const entry of entries) {
      if (entry === "true" || entry === "*" || entry === "all") {
        ctx.addIssue({
          code: "custom",
          message:
            "ALLOW_PRIVATE_TARGETS must be an explicit host[:port] allowlist, not a blanket allow",
        });
        return z.NEVER;
      }
      // host, host:port, [ipv6], [ipv6]:port — no scheme, path or creds.
      if (!/^(\[[0-9a-f:]+\]|[a-z0-9.-]+)(:\d{1,5})?$/.test(entry)) {
        ctx.addIssue({
          code: "custom",
          message: "ALLOW_PRIVATE_TARGETS entries must be host or host:port",
        });
        return z.NEVER;
      }
    }
    return entries;
  });

const envSchema = z.object({
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("development"),
  HOST: z.string().min(1).default("127.0.0.1"),
  PORT: intFromEnv(1, 65_535).default(3000),
  DATABASE_URL: z.string().min(1).optional(),
  REDIS_URL: z.string().min(1).optional(),
  STORAGE_ROOT: z.string().min(1).default("./storage"),
  QUEUE_NAME: z
    .string()
    .regex(/^[A-Za-z0-9_-]+$/)
    .default("extraction"),
  WORKER_CONCURRENCY: intFromEnv(1, 32).optional(),
  /** Legacy alias from the first .env.example. */
  BROWSER_WORKERS: intFromEnv(1, 32).optional(),
  JOB_TIMEOUT_SECONDS: intFromEnv(5, 86_400).default(900),
  JOB_MAX_ATTEMPTS: intFromEnv(1, 10).default(3),
  JOB_RETRY_BACKOFF_MS: intFromEnv(0, 600_000).default(5_000),
  CANCEL_POLL_INTERVAL_MS: intFromEnv(50, 60_000).default(1_000),
  MAX_ASSET_BYTES: intFromEnv(1_024, 500_000_000).default(25_000_000),
  MAX_TOTAL_BYTES: intFromEnv(1_024, 5_000_000_000).default(200_000_000),
  MAX_ASSETS: intFromEnv(1, 100_000).default(500),
  ALLOW_PRIVATE_TARGETS: allowPrivateTargetsSchema,
  // Empty string (compose passthrough of an unset var) = unset.
  PUBLIC_BASE_URL: z
    .string()
    .optional()
    .transform((v) => (v?.trim() ? v.trim() : undefined))
    .pipe(z.string().url().optional()),
  /**
   * Public base URL of this deployment (OAuth issuer/audience and
   * verification links). Takes precedence over PUBLIC_BASE_URL.
   * Set this when behind a TLS reverse proxy; tokens are
   * audience-bound to it, so changing it invalidates issued tokens.
   */
  WDE_PUBLIC_URL: z
    .string()
    .optional()
    .transform((v) => (v?.trim() ? v.trim() : undefined))
    .pipe(z.string().url().optional()),
  /**
   * OAuth device-grant client registry: comma-separated known
   * client_ids. Unknown client_ids are rejected (invalid_client);
   * there is no dynamic registration. Unset = built-in CLI list.
   */
  OAUTH_CLIENT_IDS: z
    .string()
    .optional()
    .transform((raw, ctx): string[] | undefined => {
      if (raw === undefined || raw.trim() === "") return undefined;
      const ids = raw
        .split(",")
        .map((e) => e.trim())
        .filter(Boolean);
      for (const id of ids) {
        if (!/^[A-Za-z0-9._-]{1,64}$/.test(id)) {
          ctx.addIssue({
            code: "custom",
            message:
              "OAUTH_CLIENT_IDS entries must be 1-64 chars of [A-Za-z0-9._-]",
          });
          return z.NEVER;
        }
      }
      return ids;
    }),
  OAUTH_DEVICE_CODE_TTL_SECONDS: intFromEnv(60, 3_600).default(600),
  OAUTH_ACCESS_TOKEN_TTL_SECONDS: intFromEnv(60, 86_400).default(3_600),
  OAUTH_REFRESH_TOKEN_TTL_SECONDS: intFromEnv(3_600, 31_536_000).default(
    2_592_000,
  ),
  MAX_JOB_PAGES: intFromEnv(1, 1_000).default(20),
  /** Server-side cap on crawl link depth (Tahap C). */
  MAX_CRAWL_DEPTH: intFromEnv(0, 10).default(2),
  /** Export queue name; defaults to `<QUEUE_NAME>-exports`. */
  EXPORT_QUEUE_NAME: z
    .string()
    .regex(/^[A-Za-z0-9_-]+$/)
    .optional(),
  /** API rate limit per owner+IP (Tahap B). */
  RATE_LIMIT_MAX: intFromEnv(1, 100_000).default(120),
  RATE_LIMIT_WINDOW_SECONDS: intFromEnv(1, 86_400).default(60),
  /**
   * CORS allowlist (Tahap B): comma-separated exact origins.
   * Empty/unset = deny-by-default (no CORS headers). `*` is rejected:
   * this API is bearer-token authenticated and must not be callable
   * from arbitrary web origins.
   */
  CORS_ALLOWED_ORIGINS: z
    .string()
    .optional()
    .transform((raw, ctx): string[] => {
      if (raw === undefined || raw.trim() === "") return [];
      const origins = raw
        .split(",")
        .map((o) => o.trim())
        .filter(Boolean);
      for (const origin of origins) {
        let parsed: URL;
        try {
          parsed = new URL(origin);
        } catch {
          ctx.addIssue({
            code: "custom",
            message: "CORS_ALLOWED_ORIGINS entries must be exact origins",
          });
          return z.NEVER;
        }
        if (
          origin === "*" ||
          (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
          parsed.origin !== origin
        ) {
          ctx.addIssue({
            code: "custom",
            message:
              "CORS_ALLOWED_ORIGINS entries must be exact http(s) origins (no wildcard, path or trailing slash)",
          });
          return z.NEVER;
        }
      }
      return origins;
    }),
  /** Export download lifetime recorded on the export row (Tahap B). */
  EXPORT_TTL_HOURS: intFromEnv(1, 8_760).default(24),
  /**
   * HMAC secret for signed download URLs (v1.1.0). Required (>= 32
   * chars) when NODE_ENV=production — startup fails without it.
   * In development/test an ephemeral secret is generated with a loud
   * warning; signed URLs then die on restart, which is fine locally.
   * Generate one with: openssl rand -hex 32
   */
  WDE_SIGNING_SECRET: z.string().optional(),
  /** Signed download URL lifetime (v1.1.0). Short by design. */
  SIGNED_URL_TTL_SECONDS: intFromEnv(60, 3_600).default(300),
  /**
   * Retention sweeper (v1.1.0): interval in the worker process.
   * 0 disables the periodic sweep (one-shot `wde sweep` still works).
   */
  SWEEP_INTERVAL_SECONDS: intFromEnv(0, 604_800).default(3_600),
  /** Max rows per category deleted per sweep run. */
  SWEEP_BATCH_SIZE: intFromEnv(1, 1_000).default(100),
  /** Sweep dry-run: count and log only, delete nothing. */
  SWEEP_DRY_RUN: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
  /**
   * Terminal extractions (completed/failed/cancelled) older than
   * this many days are deleted with their files. 0 = keep forever.
   * Queued/running jobs are never swept.
   */
  RETENTION_EXTRACTION_DAYS: intFromEnv(0, 3_650).default(30),
  /**
   * Grace period after expiry before OAuth device codes / tokens
   * are deleted. Tokens are only deleted once expired + grace, so
   * refresh-token reuse detection keeps working until then.
   */
  RETENTION_OAUTH_GRACE_DAYS: intFromEnv(0, 365).default(7),
});

export interface AppConfig {
  nodeEnv: "development" | "test" | "production";
  host: string;
  port: number;
  databaseUrl?: string;
  redisUrl?: string;
  /** Absolute path; job output lives under `<storageRoot>/jobs/<jobId>`. */
  storageRoot: string;
  queueName: string;
  workerConcurrency: number;
  jobTimeoutMs: number;
  jobMaxAttempts: number;
  jobRetryBackoffMs: number;
  cancelPollIntervalMs: number;
  maxAssetBytes: number;
  maxTotalBytes: number;
  maxAssets: number;
  maxJobPages: number;
  maxCrawlDepth: number;
  exportQueueName: string;
  publicBaseUrl?: string;
  /** OAuth device-grant client allowlist; undefined = built-in CLI list. */
  oauthClientIds?: string[];
  oauthDeviceCodeTtlMs: number;
  oauthAccessTokenTtlMs: number;
  oauthRefreshTokenTtlMs: number;
  rateLimitMax: number;
  rateLimitWindowMs: number;
  /** Exact CORS origins; empty = deny-by-default. */
  corsAllowedOrigins: string[];
  exportTtlMs: number;
  /** HMAC secret for signed download URLs. Never log this value. */
  signingSecret: string;
  /** True when signingSecret was auto-generated (dev/test only). */
  signingSecretEphemeral: boolean;
  signedUrlTtlMs: number;
  /** 0 = periodic sweeper disabled. */
  sweepIntervalMs: number;
  sweepBatchSize: number;
  sweepDryRun: boolean;
  /** 0 = terminal extractions kept forever. */
  retentionExtractionMs: number;
  retentionOauthGraceMs: number;
  /**
   * Explicit private-target allowlist (`host` / `host:port`), or
   * undefined for the default-deny SSRF policy. Tests only.
   */
  allowPrivateTargets?: string[];
}

export class ConfigError extends Error {
  readonly code = "CONFIG_INVALID";
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

let ephemeralSecretWarned = false;

export interface LoadConfigOptions {
  requireDatabase?: boolean;
  requireRedis?: boolean;
}

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  options: LoadConfigOptions = {},
): AppConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((issue) => {
      const name = issue.path.join(".") || "env";
      return `${name}: ${issue.message}`;
    });
    throw new ConfigError(`Invalid configuration — ${problems.join("; ")}`);
  }
  const e = parsed.data;
  if (options.requireDatabase && !e.DATABASE_URL) {
    throw new ConfigError("Invalid configuration — DATABASE_URL: required");
  }
  if (options.requireRedis && !e.REDIS_URL) {
    throw new ConfigError("Invalid configuration — REDIS_URL: required");
  }
  if (e.DATABASE_URL && !/^postgres(ql)?:\/\//.test(e.DATABASE_URL)) {
    throw new ConfigError(
      "Invalid configuration — DATABASE_URL: must be a postgres:// URL",
    );
  }
  if (e.REDIS_URL && !/^rediss?:\/\//.test(e.REDIS_URL)) {
    throw new ConfigError(
      "Invalid configuration — REDIS_URL: must be a redis:// URL",
    );
  }
  if (e.SWEEP_INTERVAL_SECONDS > 0 && e.SWEEP_INTERVAL_SECONDS < 60) {
    throw new ConfigError(
      "Invalid configuration — SWEEP_INTERVAL_SECONDS: must be 0 (disabled) or >= 60",
    );
  }
  // Signed-URL secret: an explicitly provided weak secret is always
  // an error; a missing one is fatal in production and ephemeral
  // (with a loud warning) elsewhere. The value is never echoed.
  let signingSecret = e.WDE_SIGNING_SECRET?.trim() || undefined;
  let signingSecretEphemeral = false;
  if (signingSecret !== undefined && signingSecret.length < 32) {
    throw new ConfigError(
      "Invalid configuration — WDE_SIGNING_SECRET: must be at least 32 characters (generate: openssl rand -hex 32)",
    );
  }
  if (signingSecret === undefined) {
    if (e.NODE_ENV === "production") {
      throw new ConfigError(
        "Invalid configuration — WDE_SIGNING_SECRET: required in production (generate: openssl rand -hex 32)",
      );
    }
    signingSecret = randomBytes(32).toString("hex");
    signingSecretEphemeral = true;
    if (!ephemeralSecretWarned) {
      ephemeralSecretWarned = true;
      console.warn(
        "[config] WARNING: WDE_SIGNING_SECRET is not set; using an ephemeral " +
          "signing secret for signed download URLs. URLs will stop working " +
          "on restart and differ between processes. Set WDE_SIGNING_SECRET " +
          "(openssl rand -hex 32) for anything beyond local development.",
      );
    }
  }
  return {
    nodeEnv: e.NODE_ENV,
    host: e.HOST,
    port: e.PORT,
    databaseUrl: e.DATABASE_URL,
    redisUrl: e.REDIS_URL,
    storageRoot: path.resolve(e.STORAGE_ROOT),
    queueName: e.QUEUE_NAME,
    workerConcurrency: e.WORKER_CONCURRENCY ?? e.BROWSER_WORKERS ?? 2,
    jobTimeoutMs: e.JOB_TIMEOUT_SECONDS * 1_000,
    jobMaxAttempts: e.JOB_MAX_ATTEMPTS,
    jobRetryBackoffMs: e.JOB_RETRY_BACKOFF_MS,
    cancelPollIntervalMs: e.CANCEL_POLL_INTERVAL_MS,
    maxAssetBytes: e.MAX_ASSET_BYTES,
    maxTotalBytes: e.MAX_TOTAL_BYTES,
    maxAssets: e.MAX_ASSETS,
    maxJobPages: e.MAX_JOB_PAGES,
    maxCrawlDepth: e.MAX_CRAWL_DEPTH,
    exportQueueName: e.EXPORT_QUEUE_NAME ?? `${e.QUEUE_NAME}-exports`,
    publicBaseUrl: e.WDE_PUBLIC_URL ?? e.PUBLIC_BASE_URL,
    oauthClientIds: e.OAUTH_CLIENT_IDS,
    oauthDeviceCodeTtlMs: e.OAUTH_DEVICE_CODE_TTL_SECONDS * 1_000,
    oauthAccessTokenTtlMs: e.OAUTH_ACCESS_TOKEN_TTL_SECONDS * 1_000,
    oauthRefreshTokenTtlMs: e.OAUTH_REFRESH_TOKEN_TTL_SECONDS * 1_000,
    rateLimitMax: e.RATE_LIMIT_MAX,
    rateLimitWindowMs: e.RATE_LIMIT_WINDOW_SECONDS * 1_000,
    corsAllowedOrigins: e.CORS_ALLOWED_ORIGINS,
    exportTtlMs: e.EXPORT_TTL_HOURS * 3_600_000,
    signingSecret,
    signingSecretEphemeral,
    signedUrlTtlMs: e.SIGNED_URL_TTL_SECONDS * 1_000,
    sweepIntervalMs: e.SWEEP_INTERVAL_SECONDS * 1_000,
    sweepBatchSize: e.SWEEP_BATCH_SIZE,
    sweepDryRun: e.SWEEP_DRY_RUN,
    retentionExtractionMs: e.RETENTION_EXTRACTION_DAYS * 86_400_000,
    retentionOauthGraceMs: e.RETENTION_OAUTH_GRACE_DAYS * 86_400_000,
    allowPrivateTargets: e.ALLOW_PRIVATE_TARGETS,
  };
}
