import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import Fastify, {
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
} from "fastify";
import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { z } from "zod";
import {
  authenticateApiKey,
  hasScope,
  READ_SCOPE,
  WRITE_SCOPE,
  type ApiScope,
  type AuthenticatedPrincipal,
} from "../auth/api-keys.js";
import type { AppConfig } from "../config.js";
import type { JobRecord, OwnerScope, Repository } from "../db/types.js";
import {
  pageEnvelope,
  serializeAsset,
  serializeComponent,
  serializeDesignToken,
  serializeExport,
  serializeJob,
  serializeLayoutRegion,
  serializePage,
} from "./serializers.js";
import { createExtractionJob } from "../jobs/service.js";
import type { ExtractionQueue } from "../jobs/queue.js";
import { InMemoryExportQueue, type ExportQueue } from "../jobs/export-queue.js";
import { TargetBlockedError } from "../security/url-policy.js";
import {
  createQueuedExport,
  ExportNotReadyError,
  resolveStoragePath,
} from "./exports.js";
import {
  createMcpHttpHandler,
  MCP_ENDPOINT,
  principalToAuthInfo,
} from "../mcp/server.js";
import { VERSION } from "../version.js";
import {
  authenticateAccessToken,
  isOAuthAccessToken,
  publicBaseUrl,
} from "../auth/oauth.js";
import { registerOAuthRoutes } from "./oauth.js";
import {
  hasSignedParams,
  mintSignedDownloadUrl,
  verifySignedDownload,
  type SignedResourceType,
} from "../auth/signed-urls.js";

/**
 * REST API (Tahap B): async extraction jobs + API-key auth.
 *
 * `buildApp` is separate from listening (see server.ts) so tests can
 * use Fastify `inject` with in-memory adapters. All tenant data goes
 * through the Repository with an OwnerScope derived from the API key;
 * cross-owner ids are indistinguishable from non-existent ones (404).
 *
 * Tahap C: `options.mode`/`maxPages`/`maxDepth`/`crawlExternal`/
 * `includeExternalAssets` are honored by the crawl processor, and
 * export generation is asynchronous (POST → 202 queued, worker
 * generates, GET status/download shapes unchanged).
 */

export const API_VERSION = VERSION;

declare module "fastify" {
  interface FastifyRequest {
    principal?: AuthenticatedPrincipal;
  }
}

export interface BuildAppDeps {
  config: AppConfig;
  repo: Repository;
  queue: ExtractionQueue;
  /**
   * Export queue. Omit in tests/dev: an in-memory export queue runs
   * generation in-process. Production passes BullMqExportQueue and
   * the worker process generates exports.
   */
  exportQueue?: ExportQueue;
  /** Readiness probe for the database; omit for in-memory dev/tests. */
  pingDatabase?: () => Promise<void>;
  /** Fastify logger option; defaults to redacting JSON logs. */
  logger?: boolean;
}

export class ApiError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

const notFound = (what = "Resource") =>
  new ApiError(404, "NOT_FOUND", `${what} not found.`);

/* ------------------------------ schemas ------------------------------ */

const uuidParam = z.strictObject({ id: z.uuid() });

const paginationQuery = {
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
};

const assetTypeEnum = z.enum([
  "image",
  "svg",
  "font",
  "stylesheet",
  "script",
  "video",
  "audio",
  "other",
  "screenshot",
]);

function parseOr400<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
      .join("; ");
    throw new ApiError(400, "INVALID_REQUEST", `Invalid request — ${detail}`);
  }
  return parsed.data;
}

/* -------------------------------- app -------------------------------- */

export async function buildApp(deps: BuildAppDeps): Promise<FastifyInstance> {
  const { config, repo, queue } = deps;
  const exportQueue: ExportQueue =
    deps.exportQueue ??
    new InMemoryExportQueue(
      {
        repo,
        storageRoot: config.storageRoot,
        exportTtlMs: config.exportTtlMs,
      },
      { maxAttempts: config.jobMaxAttempts },
    );
  const ownsExportQueue = deps.exportQueue === undefined;
  const app = Fastify({
    logger:
      deps.logger ??
      ({
        level: config.nodeEnv === "production" ? "info" : "info",
        redact: {
          paths: [
            "req.headers.authorization",
            "req.headers.cookie",
            "res.headers['set-cookie']",
          ],
          censor: "[redacted]",
        },
        serializers: {
          // Signed download URLs are credentials until they expire;
          // never write the signature to logs.
          req: (req: { method: string; url: string; headers: unknown }) => ({
            method: req.method,
            url: req.url.replace(/([?&]sig=)[^&]*/g, "$1[redacted]"),
            headers: req.headers,
          }),
        },
      } as const),
    bodyLimit: 64 * 1024,
    requestIdHeader: false,
    genReqId: () => `req_${randomUUID()}`,
    trustProxy: false,
  });

  // OAuth endpoints and the verification form post
  // application/x-www-form-urlencoded (RFC 8628/7009); Fastify v5
  // does not parse it by default. Values stay strings; repeated
  // keys keep the last value.
  app.addContentTypeParser(
    "application/x-www-form-urlencoded",
    { parseAs: "string", bodyLimit: 64 * 1024 },
    (_req, body, done) => {
      try {
        const parsed: Record<string, string> = {};
        for (const [key, value] of new URLSearchParams(body as string)) {
          parsed[key] = value;
        }
        done(null, parsed);
      } catch (error) {
        done(error as Error, undefined);
      }
    },
  );

  await app.register(helmet, {
    // API responses are JSON or attachments; a strict CSP is free.
    contentSecurityPolicy: {
      directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] },
    },
  });
  await app.register(cors, {
    // Deny-by-default: no origins unless explicitly allowlisted.
    origin: config.corsAllowedOrigins.length
      ? config.corsAllowedOrigins
      : false,
    credentials: false,
  });
  await app.register(rateLimit, {
    max: config.rateLimitMax,
    timeWindow: config.rateLimitWindowMs,
    hook: "preHandler",
    // Per owner + IP (anonymous traffic is limited per IP). The auth
    // hook below runs onRequest, before this preHandler limiter.
    keyGenerator: (req) => `${req.principal?.ownerId ?? "anonymous"}:${req.ip}`,
    errorResponseBuilder: () =>
      new ApiError(
        429,
        "RATE_LIMITED",
        "Too many requests. Please retry later.",
      ),
  });

  app.addHook("onRequest", async (req, reply) => {
    reply.header("x-request-id", req.id);
  });

  /* ------------------------------ errors ------------------------------ */

  const sendError = (
    req: FastifyRequest,
    reply: FastifyReply,
    error: ApiError,
  ) =>
    reply.code(error.statusCode).send({
      error: { code: error.code, message: error.message, requestId: req.id },
    });

  app.setErrorHandler((error, req, reply) => {
    if (error instanceof ApiError) return sendError(req, reply, error);
    const statusCode = (error as { statusCode?: number }).statusCode;
    if (statusCode === 413) {
      return sendError(
        req,
        reply,
        new ApiError(413, "PAYLOAD_TOO_LARGE", "Request body too large."),
      );
    }
    if (statusCode === 400 || statusCode === 415) {
      // Malformed JSON / unsupported media type from Fastify itself.
      return sendError(
        req,
        reply,
        new ApiError(400, "INVALID_REQUEST", "Invalid request body."),
      );
    }
    req.log.error({ err: error }, "unhandled error");
    return sendError(
      req,
      reply,
      new ApiError(500, "INTERNAL_ERROR", "Internal server error."),
    );
  });
  app.setNotFoundHandler((req, reply) =>
    sendError(req, reply, notFound("Route")),
  );

  /* ------------------------------- auth ------------------------------- */

  const lastTouch = new Map<string, number>();
  app.addHook("onRequest", async (req, reply) => {
    const pathname = req.url.split("?")[0] ?? "";
    if (
      !pathname.startsWith("/v1/") &&
      pathname !== "/v1" &&
      pathname !== MCP_ENDPOINT
    )
      return;
    const header = req.headers.authorization;
    // Signed download URLs (v1.1.0): no bearer credential, the
    // handler verifies the HMAC signature instead. Only the two
    // download routes, only when sig+exp are present.
    if (
      !header &&
      /^\/v1\/(exports|assets)\/[^/]+\/download$/.test(pathname) &&
      hasSignedParams(req.query as Record<string, unknown>)
    ) {
      return;
    }
    const match = header ? /^Bearer\s+(.+)$/i.exec(header.trim()) : null;
    const presented = match ? (match[1] as string).trim() : null;
    // Either credential resolves to the same principal shape: the
    // long-lived API key, or a short-lived OAuth access token from
    // the device-grant login (src/auth/oauth.ts).
    const principal = presented
      ? isOAuthAccessToken(presented)
        ? await authenticateAccessToken(repo, config, presented)
        : await authenticateApiKey(repo, presented)
      : null;
    if (!principal) {
      // RFC 9728 challenge so MCP clients can discover the
      // authorization server (device grant) from the 401.
      reply.header(
        "www-authenticate",
        `Bearer resource_metadata="${publicBaseUrl(config)}/.well-known/oauth-protected-resource"`,
      );
      throw new ApiError(
        401,
        "UNAUTHORIZED",
        "A valid API key or OAuth access token is required.",
      );
    }
    req.principal = principal;
    // Throttled last_used_at bookkeeping; never blocks the request.
    const now = Date.now();
    if (now - (lastTouch.get(principal.apiKeyId) ?? 0) > 60_000) {
      lastTouch.set(principal.apiKeyId, now);
      const touch =
        principal.authMethod === "oauth"
          ? repo.touchOAuthToken(principal.apiKeyId, new Date(now))
          : repo.touchApiKey(principal.apiKeyId);
      void touch.catch(() => undefined);
    }
  });

  const requireScope = (scope: ApiScope) => async (req: FastifyRequest) => {
    if (!req.principal || !hasScope(req.principal.scopes, scope)) {
      throw new ApiError(
        403,
        "FORBIDDEN",
        `This credential lacks the ${scope} scope.`,
      );
    }
  };
  const readOnly = { preHandler: requireScope(READ_SCOPE) };
  const writeOnly = { preHandler: requireScope(WRITE_SCOPE) };

  const ownerOf = (req: FastifyRequest): OwnerScope => ({
    ownerId: (req.principal as AuthenticatedPrincipal).ownerId,
    projectId: (req.principal as AuthenticatedPrincipal).projectId ?? undefined,
  });

  const getOwnedJob = async (req: FastifyRequest, jobId: string) => {
    const job = await repo.getJob(ownerOf(req), jobId);
    if (!job) throw notFound("Extraction");
    return job;
  };

  /* ------------------------------ health ------------------------------ */

  app.get("/health", async () => ({
    status: "ok",
    service: "web-design-extractor",
    version: API_VERSION,
  }));

  const withTimeout = async (fn: () => Promise<void>): Promise<boolean> => {
    try {
      await Promise.race([
        fn(),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("timeout")), 2_000).unref?.(),
        ),
      ]);
      return true;
    } catch {
      return false;
    }
  };

  const readiness = async (_req: FastifyRequest, reply: FastifyReply) => {
    const database = deps.pingDatabase
      ? (await withTimeout(deps.pingDatabase))
        ? "ok"
        : "error"
      : "not_configured";
    const queueOk = await withTimeout(() => queue.ping());
    const exportQueueOk = await withTimeout(() => exportQueue.ping());
    let workers: number | null = null;
    try {
      workers = await queue.workerCount();
    } catch {
      workers = null;
    }
    const ready = database !== "error" && queueOk && exportQueueOk;
    // Zero connected workers does not make the API unready (jobs can
    // queue), but it is reported honestly as degraded.
    const status = !ready ? "not_ready" : workers === 0 ? "degraded" : "ready";
    return reply.code(ready ? 200 : 503).send({
      status,
      service: "web-design-extractor",
      version: API_VERSION,
      checks: {
        database,
        queue: queueOk ? "ok" : "error",
        exportQueue: exportQueueOk ? "ok" : "error",
        workers,
      },
    });
  };
  app.get("/ready", readiness);
  app.get("/health/ready", readiness);

  /* --------------------------- extractions ---------------------------- */

  const createSchema = z.strictObject({
    url: z.string().min(1).max(2_048),
    projectId: z.uuid().optional(),
    options: z
      .strictObject({
        // quick = 1 page; deep/visual crawl up to maxPages.
        mode: z.enum(["quick", "deep", "visual"]).default("visual"),
        maxPages: z.number().int().min(1).max(config.maxJobPages).default(5),
        maxDepth: z.number().int().min(0).max(config.maxCrawlDepth).default(2),
        scrollPage: z.boolean().default(true),
        screenshots: z.boolean().default(true),
        includeExternalAssets: z.boolean().default(true),
        // External crawling is opt-in; default same-origin only.
        crawlExternal: z.boolean().default(false),
      })
      .prefault({}),
  });

  app.post("/v1/extractions", writeOnly, async (req, reply) => {
    const body = parseOr400(createSchema, req.body ?? {});
    const principal = req.principal as AuthenticatedPrincipal;
    if (
      principal.projectId &&
      body.projectId &&
      body.projectId !== principal.projectId
    ) {
      throw new ApiError(
        403,
        "FORBIDDEN",
        "This API key is scoped to a different project.",
      );
    }
    const projectId = body.projectId ?? principal.projectId ?? undefined;
    if (projectId) {
      const project = await repo.getProject(
        { ownerId: principal.ownerId },
        projectId,
      );
      if (!project) throw notFound("Project");
    }
    let job: JobRecord;
    try {
      job = await createExtractionJob(
        { repo, queue, allowPrivateTargets: config.allowPrivateTargets },
        { ownerId: principal.ownerId },
        { url: body.url, projectId, options: { ...body.options } },
      );
    } catch (error) {
      if (error instanceof TargetBlockedError) {
        // Never echo the target or policy detail.
        throw new ApiError(
          403,
          "TARGET_BLOCKED",
          "Target URL was rejected by the network policy.",
        );
      }
      if ((error as { code?: string }).code === "QUEUE_UNAVAILABLE") {
        throw new ApiError(
          503,
          "QUEUE_UNAVAILABLE",
          "Extraction could not be queued. Please retry.",
        );
      }
      throw error;
    }
    return reply
      .code(202)
      .header("location", `/v1/extractions/${job.id}`)
      .send(serializeJob(job));
  });

  app.get("/v1/extractions", readOnly, async (req) => {
    const query = parseOr400(
      z.strictObject({
        status: z
          .enum(["queued", "running", "completed", "failed", "cancelled"])
          .optional(),
        ...paginationQuery,
      }),
      req.query,
    );
    const page = await repo.listJobs(ownerOf(req), query);
    return pageEnvelope(page.items.map(serializeJob), page);
  });

  app.get("/v1/extractions/:id", readOnly, async (req) => {
    const { id } = parseOr400(uuidParam, req.params);
    return serializeJob(await getOwnedJob(req, id));
  });

  app.post("/v1/extractions/:id/cancel", writeOnly, async (req) => {
    const { id } = parseOr400(uuidParam, req.params);
    parseOr400(z.strictObject({}), req.body ?? {});
    const job = await repo.requestCancel(ownerOf(req), id);
    if (!job) throw notFound("Extraction");
    return serializeJob(job);
  });

  app.get("/v1/extractions/:id/pages", readOnly, async (req) => {
    const { id } = parseOr400(uuidParam, req.params);
    const query = parseOr400(z.strictObject(paginationQuery), req.query);
    await getOwnedJob(req, id);
    const all = await repo.listPages(ownerOf(req), id);
    const items = all.slice(query.offset, query.offset + query.limit);
    return pageEnvelope(items.map(serializePage), {
      total: all.length,
      limit: query.limit,
      offset: query.offset,
    });
  });

  app.get("/v1/extractions/:id/assets", readOnly, async (req) => {
    const { id } = parseOr400(uuidParam, req.params);
    const query = parseOr400(
      z.strictObject({ type: assetTypeEnum.optional(), ...paginationQuery }),
      req.query,
    );
    await getOwnedJob(req, id);
    const page = await repo.listAssets(ownerOf(req), id, {
      assetType: query.type,
      limit: query.limit,
      offset: query.offset,
    });
    return pageEnvelope(page.items.map(serializeAsset), page);
  });

  app.get("/v1/extractions/:id/screenshots", readOnly, async (req) => {
    const { id } = parseOr400(uuidParam, req.params);
    const query = parseOr400(z.strictObject(paginationQuery), req.query);
    await getOwnedJob(req, id);
    const page = await repo.listAssets(ownerOf(req), id, {
      assetType: "screenshot",
      limit: query.limit,
      offset: query.offset,
    });
    return pageEnvelope(
      page.items.map((asset) => ({
        ...serializeAsset(asset),
        viewport:
          typeof asset.sourceContext.viewport === "string"
            ? asset.sourceContext.viewport
            : null,
      })),
      page,
    );
  });

  /* --------------------- visual intelligence (M2) -------------------- */

  const tokenCategoryEnum = z.enum([
    "color",
    "typography",
    "spacing",
    "radius",
    "shadow",
    "breakpoint",
    "css-variable",
  ]);
  const componentTypeEnum = z.enum([
    "button",
    "card",
    "navbar",
    "hero",
    "form",
    "footer",
    "input",
    "badge",
  ]);

  app.get("/v1/extractions/:id/design", readOnly, async (req) => {
    const { id } = parseOr400(uuidParam, req.params);
    const query = parseOr400(
      z.strictObject({
        category: tokenCategoryEnum.optional(),
        ...paginationQuery,
      }),
      req.query,
    );
    const job = await getOwnedJob(req, id);
    const owner = ownerOf(req);
    const [tokens, regions, responsive] = await Promise.all([
      repo.listDesignTokens(owner, id, {
        category: query.category,
        limit: query.limit,
        offset: query.offset,
      }),
      repo.listLayoutRegions(owner, id, { limit: 200, offset: 0 }),
      repo.listResponsiveAnalyses(owner, id),
    ]);
    return {
      jobId: id,
      jobStatus: job.status,
      // Heuristic analysis: confidence + evidence on every item;
      // components are inferred visual patterns, not source code.
      design:
        (job.result?.design as Record<string, unknown> | undefined) ?? null,
      tokens: tokens.items.map(serializeDesignToken),
      pagination: {
        limit: tokens.limit,
        offset: tokens.offset,
        total: tokens.total,
      },
      layoutRegions: regions.items.map(serializeLayoutRegion),
      layoutRegionsTotal: regions.total,
      responsive: responsive.map((entry) => ({
        pageUrl: entry.pageUrl,
        changes: entry.changes,
      })),
    };
  });

  app.get("/v1/extractions/:id/components", readOnly, async (req) => {
    const { id } = parseOr400(uuidParam, req.params);
    const query = parseOr400(
      z.strictObject({
        type: componentTypeEnum.optional(),
        ...paginationQuery,
      }),
      req.query,
    );
    await getOwnedJob(req, id);
    const page = await repo.listComponents(ownerOf(req), id, {
      type: query.type,
      limit: query.limit,
      offset: query.offset,
    });
    return pageEnvelope(page.items.map(serializeComponent), page);
  });

  /* ------------------------------ exports ----------------------------- */

  app.post("/v1/extractions/:id/export", writeOnly, async (req, reply) => {
    const { id } = parseOr400(uuidParam, req.params);
    const body = parseOr400(
      z.strictObject({ format: z.enum(["zip", "json"]).default("zip") }),
      req.body ?? {},
    );
    const job = await getOwnedJob(req, id);
    try {
      const exp = await createQueuedExport(
        {
          repo,
          storageRoot: config.storageRoot,
          exportTtlMs: config.exportTtlMs,
          enqueue: (payload) => exportQueue.enqueue(payload),
        },
        ownerOf(req),
        job,
        body.format,
      );
      // Async generation (Tahap C): 202/queued; poll GET /v1/exports/:id.
      return reply
        .code(202)
        .header("location", `/v1/exports/${exp.id}`)
        .send(serializeExport(exp));
    } catch (error) {
      if (error instanceof ExportNotReadyError) {
        throw new ApiError(409, "EXPORT_NOT_READY", error.message);
      }
      if ((error as { code?: string }).code === "QUEUE_UNAVAILABLE") {
        throw new ApiError(
          503,
          "QUEUE_UNAVAILABLE",
          "Export could not be queued. Please retry.",
        );
      }
      req.log.error({ err: error }, "export queueing failed");
      throw new ApiError(500, "EXPORT_FAILED", "Export generation failed.");
    }
  });

  app.get("/v1/exports/:id", readOnly, async (req) => {
    const { id } = parseOr400(uuidParam, req.params);
    const exp = await repo.getExport(ownerOf(req), id);
    if (!exp) throw notFound("Export");
    return serializeExport(exp);
  });

  /* -------------------- signed download URLs (v1.1.0) -------------------- */

  /**
   * Resolve download access for one resource. With a bearer
   * principal: owner-scoped lookup (cross-owner = 404) + read scope.
   * Without one (auth hook let sig+exp through): load by id and
   * verify the HMAC signature bound to the row's owner; a tampered
   * or expired signature is 403, a missing row is 404.
   */
  const resolveDownload = async <T extends { ownerId: string }>(
    req: FastifyRequest,
    type: SignedResourceType,
    id: string,
    what: string,
    loadOwned: () => Promise<T | null>,
    loadById: () => Promise<T | null>,
  ): Promise<T> => {
    if (req.principal) {
      if (!hasScope(req.principal.scopes, READ_SCOPE)) {
        throw new ApiError(
          403,
          "FORBIDDEN",
          `This credential lacks the ${READ_SCOPE} scope.`,
        );
      }
      const record = await loadOwned();
      if (!record) throw notFound(what);
      return record;
    }
    const record = await loadById();
    if (!record) throw notFound(what);
    const query = req.query as Record<string, unknown>;
    const verdict = verifySignedDownload(config, {
      ownerId: record.ownerId,
      type,
      resourceId: id,
      exp: typeof query.exp === "string" ? query.exp : undefined,
      sig: typeof query.sig === "string" ? query.sig : undefined,
    });
    if (verdict !== "ok") {
      throw new ApiError(
        403,
        verdict === "expired" ? "SIGNED_URL_EXPIRED" : "SIGNED_URL_INVALID",
        verdict === "expired"
          ? "Signed download URL has expired. Mint a new one."
          : "Signed download URL is invalid.",
      );
    }
    return record;
  };

  const sendStoredFile = async (
    reply: FastifyReply,
    storageKey: string,
    contentType: string,
    filename: string,
  ) => {
    let absolute: string;
    try {
      absolute = resolveStoragePath(config.storageRoot, storageKey);
    } catch {
      throw new ApiError(
        410,
        "DOWNLOAD_UNAVAILABLE",
        "File is no longer available.",
      );
    }
    const fileStat = await stat(absolute).catch(() => null);
    if (!fileStat?.isFile()) {
      throw new ApiError(
        410,
        "DOWNLOAD_UNAVAILABLE",
        "File is no longer available.",
      );
    }
    return reply
      .header("content-type", contentType)
      .header("content-disposition", `attachment; filename="${filename}"`)
      .header("content-length", fileStat.size)
      .header("x-content-type-options", "nosniff")
      .header("cache-control", "private, no-store")
      .send(createReadStream(absolute));
  };

  app.get("/v1/exports/:id/download", async (req, reply) => {
    const { id } = parseOr400(uuidParam, req.params);
    const exp = await resolveDownload(
      req,
      "export",
      id,
      "Export",
      () => repo.getExport(ownerOf(req), id),
      () => repo.getExportById(id),
    );
    if (exp.status !== "completed" || !exp.storageKey) {
      throw new ApiError(
        409,
        "EXPORT_NOT_READY",
        "Export is not ready for download.",
      );
    }
    if (exp.expiresAt && exp.expiresAt <= new Date()) {
      throw new ApiError(
        410,
        "EXPORT_EXPIRED",
        "Export has expired. Create a new export.",
      );
    }
    const extension = exp.format === "json" ? "json" : "zip";
    return sendStoredFile(
      reply,
      exp.storageKey,
      exp.format === "json" ? "application/json" : "application/zip",
      `wde-export-${exp.id}.${extension}`,
    );
  });

  app.get("/v1/assets/:id/download", async (req, reply) => {
    const { id } = parseOr400(uuidParam, req.params);
    const asset = await resolveDownload(
      req,
      "asset",
      id,
      "Asset",
      () => repo.getAsset(ownerOf(req), id),
      () => repo.getAssetById(id),
    );
    if (!asset.storageKey) {
      throw new ApiError(
        410,
        "DOWNLOAD_UNAVAILABLE",
        "Asset bytes are not stored (download failed during extraction).",
      );
    }
    const extension = (asset.extension ?? "bin").replace(/[^a-z0-9]/gi, "");
    return sendStoredFile(
      reply,
      asset.storageKey,
      asset.mimeType ?? "application/octet-stream",
      `wde-asset-${asset.id}.${extension || "bin"}`,
    );
  });

  /* Minting signed URLs: owner-authenticated, read scope. The URL
     is a short-lived credential — responses are no-store. */
  const mintResponse = (
    req: FastifyRequest,
    type: SignedResourceType,
    resourceId: string,
  ) => {
    const signed = mintSignedDownloadUrl(config, {
      ownerId: (req.principal as AuthenticatedPrincipal).ownerId,
      type,
      resourceId,
    });
    return {
      url: signed.url,
      path: signed.path,
      expiresAt: signed.expiresAt.toISOString(),
      expiresInSeconds: signed.expiresInSeconds,
    };
  };

  app.post("/v1/exports/:id/download-url", readOnly, async (req, reply) => {
    const { id } = parseOr400(uuidParam, req.params);
    parseOr400(z.strictObject({}), req.body ?? {});
    const exp = await repo.getExport(ownerOf(req), id);
    if (!exp) throw notFound("Export");
    if (exp.status !== "completed" || !exp.storageKey) {
      throw new ApiError(
        409,
        "EXPORT_NOT_READY",
        "Export is not ready for download.",
      );
    }
    if (exp.expiresAt && exp.expiresAt <= new Date()) {
      throw new ApiError(
        410,
        "EXPORT_EXPIRED",
        "Export has expired. Create a new export.",
      );
    }
    return reply
      .header("cache-control", "private, no-store")
      .send(mintResponse(req, "export", id));
  });

  app.post("/v1/assets/:id/download-url", readOnly, async (req, reply) => {
    const { id } = parseOr400(uuidParam, req.params);
    parseOr400(z.strictObject({}), req.body ?? {});
    const asset = await repo.getAsset(ownerOf(req), id);
    if (!asset) throw notFound("Asset");
    if (!asset.storageKey) {
      throw new ApiError(
        410,
        "DOWNLOAD_UNAVAILABLE",
        "Asset bytes are not stored (download failed during extraction).",
      );
    }
    return reply
      .header("cache-control", "private, no-store")
      .send(mintResponse(req, "asset", id));
  });

  /* --------------------- OAuth device grant (v1.0.0) --------------------- */

  registerOAuthRoutes(app, { config, repo });

  /* --------------------------- MCP (Milestone 4) --------------------------- */

  // Streamable HTTP MCP at /mcp. The onRequest auth hook above has
  // already authenticated the Bearer API key (same as REST) and the
  // rate limiter applies per owner+IP; unauthenticated requests
  // never reach the SDK handler. Scope checks happen per tool.
  const mcpHandler = createMcpHttpHandler(
    { config, repo, queue, exportQueue },
    API_VERSION,
  );
  app.all(MCP_ENDPOINT, async (req, reply) => {
    const principal = req.principal as AuthenticatedPrincipal;
    const url = new URL(req.url, "http://localhost");
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (typeof value === "string") headers.set(name, value);
      else if (Array.isArray(value)) headers.set(name, value.join(", "));
    }
    const hasBody = req.method !== "GET" && req.method !== "HEAD";
    const request = new Request(url, {
      method: req.method,
      headers,
      body: hasBody && req.body != null ? JSON.stringify(req.body) : undefined,
    });
    const response = await mcpHandler.fetch(request, {
      authInfo: principalToAuthInfo(principal),
      parsedBody: hasBody ? req.body : undefined,
    });
    reply.code(response.status);
    response.headers.forEach((value, name) => reply.header(name, value));
    return reply.send(await response.text());
  });
  app.addHook("onClose", async () => {
    await mcpHandler.close().catch(() => undefined);
  });

  if (ownsExportQueue) {
    app.addHook("onClose", async () => {
      await exportQueue.close().catch(() => undefined);
    });
  }

  return app;
}
