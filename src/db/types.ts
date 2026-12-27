import type {
  AssetType,
  BoundingBox,
  ComponentPattern,
  DesignAnalysis,
  DesignEvidence,
  DesignToken,
  JobStatus,
  LayoutRegion,
  ResponsiveChange,
} from "../core/types.js";

/**
 * Repository contracts (Tahap A). Tahap B (REST) must go through these
 * interfaces — never raw SQL — so owner scoping cannot be forgotten.
 *
 * Owner model: `ownerId` is the tenant principal (resolved from an API
 * key in Tahap B). `projectId` is optional grouping under an owner.
 * Every method that touches a job/page/asset/export/api-key takes an
 * OwnerScope and filters on it; a cross-owner id behaves exactly like
 * a non-existent id (null / empty / no-op), never an error that leaks
 * existence. The single exception is `findApiKeysByPrefix`, which is
 * the authentication lookup itself (prefix is non-secret; the caller
 * must compare hashes in constant time and check revoked/expires).
 */

export interface OwnerScope {
  ownerId: string;
  projectId?: string;
}

export interface ProjectRecord {
  id: string;
  ownerId: string;
  name: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface ApiKeyRecord {
  id: string;
  ownerId: string;
  projectId: string | null;
  label: string;
  keyPrefix: string;
  /** SHA-256 hex of the full key. The raw key is never stored. */
  keyHash: string;
  scopes: string[];
  lastUsedAt: Date | null;
  expiresAt: Date | null;
  revokedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

/* ----------------- OAuth device grant (RFC 8628, v1.0.0) ----------------- */

export type OAuthDeviceCodeStatus =
  "pending" | "approved" | "denied" | "consumed";

export interface OAuthDeviceCodeRecord {
  id: string;
  clientId: string;
  /** SHA-256 hex of the device code. The raw code is never stored. */
  deviceCodeHash: string;
  /** SHA-256 hex of the normalized user code (no dash, uppercase). */
  userCodeHash: string;
  requestedScopes: string[];
  grantedScopes: string[] | null;
  audience: string;
  status: OAuthDeviceCodeStatus;
  ownerId: string | null;
  projectId: string | null;
  approvedByApiKeyId: string | null;
  intervalSeconds: number;
  lastPolledAt: Date | null;
  expiresAt: Date;
  approvedAt: Date | null;
  consumedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export type OAuthTokenKind = "access" | "refresh";

export interface OAuthTokenRecord {
  id: string;
  kind: OAuthTokenKind;
  /** SHA-256 hex of the token. The raw token is never stored. */
  tokenHash: string;
  familyId: string;
  ownerId: string;
  projectId: string | null;
  clientId: string;
  scopes: string[];
  audience: string;
  expiresAt: Date;
  revokedAt: Date | null;
  replacedById: string | null;
  lastUsedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface CreateOAuthDeviceCodeInput {
  clientId: string;
  deviceCodeHash: string;
  userCodeHash: string;
  requestedScopes: string[];
  audience: string;
  intervalSeconds: number;
  expiresAt: Date;
}

export interface CreateOAuthTokenInput {
  kind: OAuthTokenKind;
  tokenHash: string;
  familyId: string;
  ownerId: string;
  projectId?: string | null;
  clientId: string;
  scopes: string[];
  audience: string;
  expiresAt: Date;
}

export interface JobWarning {
  code: string;
  message: string;
  sourceUrl?: string;
}

export interface JobProgress {
  stage?: string;
  percent?: number;
  [key: string]: unknown;
}

export interface JobResult {
  manifestStorageKey?: string;
  zipStorageKey?: string;
  summary?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface JobRecord {
  id: string;
  ownerId: string;
  projectId: string | null;
  targetUrl: string;
  normalizedOrigin: string;
  status: JobStatus;
  options: Record<string, unknown>;
  progress: JobProgress;
  warnings: JobWarning[];
  result: JobResult | null;
  errorCode: string | null;
  errorMessage: string | null;
  cancelRequestedAt: Date | null;
  attemptCount: number;
  startedAt: Date | null;
  completedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export type PageStatus = "visited" | "skipped" | "failed";

export interface PageRecord {
  id: string;
  ownerId: string;
  jobId: string;
  url: string;
  title: string | null;
  status: PageStatus;
  depth: number;
  skipReason: string | null;
  statusCode: number | null;
  viewport: Record<string, unknown> | null;
  screenshotAssetId: string | null;
  metadata: Record<string, unknown>;
  createdAt: Date;
}

export type StoredAssetType = AssetType | "screenshot";

export interface AssetRecord {
  id: string;
  ownerId: string;
  jobId: string;
  pageId: string | null;
  sourceUrl: string;
  finalUrl: string | null;
  assetType: StoredAssetType;
  mimeType: string | null;
  extension: string | null;
  byteSize: number | null;
  sha256: string | null;
  storageKey: string | null;
  width: number | null;
  height: number | null;
  altText: string | null;
  sourceContext: Record<string, unknown>;
  createdAt: Date;
}

export type ExportFormat = "zip" | "json";
export type ExportStatus =
  "queued" | "running" | "completed" | "failed" | "cancelled";

export interface ExportRecord {
  id: string;
  ownerId: string;
  jobId: string;
  format: ExportFormat;
  status: ExportStatus;
  storageKey: string | null;
  byteSize: number | null;
  sha256: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  expiresAt: Date | null;
  completedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

/* --------------------- visual intelligence (M2) --------------------- */

export interface DesignTokenRecord {
  id: string;
  ownerId: string;
  jobId: string;
  category: string;
  name: string;
  value: string;
  count: number;
  confidence: number | null;
  evidence: DesignEvidence | Record<string, unknown>;
  variants: string[];
  metadata: Record<string, unknown>;
  createdAt: Date;
}

export interface ComponentRecord {
  id: string;
  ownerId: string;
  jobId: string;
  pageId: string | null;
  type: string;
  name: string | null;
  selector: string | null;
  viewport: string | null;
  boundingBox: BoundingBox | null;
  computedStyles: Record<string, string>;
  /** Always true: inferred visual pattern, not a source component. */
  inferred: boolean;
  label: "inferred visual pattern";
  count: number;
  examples: ComponentPattern["examples"];
  confidence: number | null;
  evidence: DesignEvidence | Record<string, unknown>;
  createdAt: Date;
}

export interface LayoutRegionRecord {
  id: string;
  ownerId: string;
  jobId: string;
  pageId: string | null;
  pageUrl: string;
  type: string;
  viewport: string;
  selector: string;
  boundingBox: BoundingBox;
  layout: LayoutRegion["layout"];
  confidence: number | null;
  evidence: DesignEvidence | Record<string, unknown>;
  createdAt: Date;
}

export interface ResponsiveAnalysisRecord {
  id: string;
  ownerId: string;
  jobId: string;
  pageUrl: string;
  changes: ResponsiveChange[];
  createdAt: Date;
}

export interface Page<T> {
  items: T[];
  total: number;
  limit: number;
  offset: number;
}

export interface Pagination {
  limit?: number;
  offset?: number;
}

/** Clamp pagination to safe bounds (shared by all adapters). */
export function normalizePagination(p: Pagination = {}): {
  limit: number;
  offset: number;
} {
  const limit = Math.min(200, Math.max(1, Math.floor(p.limit ?? 50)));
  const offset = Math.max(0, Math.floor(p.offset ?? 0));
  return { limit, offset };
}

/* ------------------------------ inputs ------------------------------ */

export interface CreateApiKeyInput {
  label: string;
  keyPrefix: string;
  keyHash: string;
  scopes?: string[];
  projectId?: string;
  expiresAt?: Date;
}

export interface CreateJobInput {
  targetUrl: string;
  normalizedOrigin: string;
  projectId?: string;
  options?: Record<string, unknown>;
}

export interface UpdateJobStatusInput {
  status: JobStatus;
  progress?: JobProgress;
  warnings?: JobWarning[];
  result?: JobResult | null;
  /** Sanitized error; pass null to clear. */
  error?: { code: string; message: string } | null;
  attemptCount?: number;
  startedAt?: Date | null;
  completedAt?: Date | null;
}

export interface InsertPageInput {
  url: string;
  title?: string;
  status?: PageStatus;
  depth?: number;
  skipReason?: string;
  statusCode?: number;
  viewport?: Record<string, unknown>;
  screenshotAssetId?: string;
  metadata?: Record<string, unknown>;
}

export interface InsertAssetInput {
  pageId?: string;
  sourceUrl: string;
  finalUrl?: string;
  assetType: StoredAssetType;
  mimeType?: string;
  extension?: string;
  byteSize?: number;
  sha256?: string;
  storageKey?: string;
  width?: number;
  height?: number;
  altText?: string;
  sourceContext?: Record<string, unknown>;
}

export interface CreateExportInput {
  format: ExportFormat;
  expiresAt?: Date;
}

export interface UpdateExportInput {
  status: ExportStatus;
  storageKey?: string | null;
  byteSize?: number | null;
  sha256?: string | null;
  error?: { code: string; message: string } | null;
  expiresAt?: Date | null;
  completedAt?: Date | null;
}

/* ---------------------------- repository ---------------------------- */

export interface Repository {
  createProject(
    owner: OwnerScope,
    input: { name: string },
  ): Promise<ProjectRecord>;
  getProject(
    owner: OwnerScope,
    projectId: string,
  ): Promise<ProjectRecord | null>;
  listProjects(
    owner: OwnerScope,
    page?: Pagination,
  ): Promise<Page<ProjectRecord>>;

  createApiKey(
    owner: OwnerScope,
    input: CreateApiKeyInput,
  ): Promise<ApiKeyRecord>;
  /** Auth lookup exception: not owner-scoped. See file header. */
  findApiKeysByPrefix(keyPrefix: string): Promise<ApiKeyRecord[]>;
  revokeApiKey(
    owner: OwnerScope,
    apiKeyId: string,
  ): Promise<ApiKeyRecord | null>;
  touchApiKey(apiKeyId: string): Promise<void>;

  /* OAuth device grant. Like findApiKeysByPrefix, the hash lookups
     below are authentication lookups (hashes are SHA-256 of
     high-entropy values); callers must not leak existence. State
     transitions are conditional updates so a code/token can be
     claimed exactly once even under concurrent polling. */
  createOAuthDeviceCode(
    input: CreateOAuthDeviceCodeInput,
  ): Promise<OAuthDeviceCodeRecord>;
  findOAuthDeviceCodeByDeviceHash(
    deviceCodeHash: string,
  ): Promise<OAuthDeviceCodeRecord | null>;
  findOAuthDeviceCodeByUserHash(
    userCodeHash: string,
  ): Promise<OAuthDeviceCodeRecord | null>;
  /** Record a token-endpoint poll (slow_down enforcement). */
  touchOAuthDeviceCodePoll(id: string, at: Date): Promise<void>;
  /**
   * pending -> approved/denied, only while unexpired. Returns the
   * updated record, or null when the code was not pending (already
   * decided/consumed/expired) — approval is single-decision.
   */
  decideOAuthDeviceCode(
    id: string,
    decision: {
      status: "approved" | "denied";
      ownerId: string;
      projectId: string | null;
      approvedByApiKeyId: string;
      grantedScopes: string[];
      now: Date;
    },
  ): Promise<OAuthDeviceCodeRecord | null>;
  /**
   * approved -> consumed, only while unexpired. Exactly one caller
   * wins; everyone else gets null (tokens are issued once).
   */
  claimOAuthDeviceCode(
    id: string,
    now: Date,
  ): Promise<OAuthDeviceCodeRecord | null>;

  createOAuthToken(input: CreateOAuthTokenInput): Promise<OAuthTokenRecord>;
  findOAuthTokenByHash(tokenHash: string): Promise<OAuthTokenRecord | null>;
  touchOAuthToken(id: string, at: Date): Promise<void>;
  revokeOAuthToken(id: string, at: Date): Promise<void>;
  revokeOAuthTokenFamily(familyId: string, at: Date): Promise<void>;
  /**
   * Atomically retire a refresh token in favour of its replacement:
   * sets revoked_at + replaced_by_id only if still active. Returns
   * false when the token was already revoked/expired (reuse).
   */
  retireOAuthRefreshToken(
    id: string,
    replacedById: string,
    now: Date,
  ): Promise<boolean>;

  createJob(owner: OwnerScope, input: CreateJobInput): Promise<JobRecord>;
  getJob(owner: OwnerScope, jobId: string): Promise<JobRecord | null>;
  listJobs(
    owner: OwnerScope,
    filter?: { status?: JobStatus } & Pagination,
  ): Promise<Page<JobRecord>>;
  updateJobStatus(
    owner: OwnerScope,
    jobId: string,
    input: UpdateJobStatusInput,
  ): Promise<JobRecord | null>;
  /**
   * Request cancellation. A queued job becomes `cancelled` immediately
   * (the worker will skip it); a running job only gets the flag and the
   * worker finalizes it as `cancelled`. Terminal jobs are unchanged.
   */
  requestCancel(owner: OwnerScope, jobId: string): Promise<JobRecord | null>;
  isCancelRequested(owner: OwnerScope, jobId: string): Promise<boolean>;
  /** Remove persisted pages/assets/exports of a job (retry idempotency). */
  deleteJobResults(owner: OwnerScope, jobId: string): Promise<void>;

  /** Returns null when the job does not belong to the owner. */
  insertPage(
    owner: OwnerScope,
    jobId: string,
    input: InsertPageInput,
  ): Promise<PageRecord | null>;
  listPages(owner: OwnerScope, jobId: string): Promise<PageRecord[]>;
  updatePageScreenshot(
    owner: OwnerScope,
    pageId: string,
    screenshotAssetId: string,
  ): Promise<PageRecord | null>;

  /** Returns null when the job does not belong to the owner. */
  insertAsset(
    owner: OwnerScope,
    jobId: string,
    input: InsertAssetInput,
  ): Promise<AssetRecord | null>;
  listAssets(
    owner: OwnerScope,
    jobId: string,
    filter?: { assetType?: StoredAssetType } & Pagination,
  ): Promise<Page<AssetRecord>>;
  getAsset(owner: OwnerScope, assetId: string): Promise<AssetRecord | null>;

  /** Returns null when the job does not belong to the owner. */
  createExport(
    owner: OwnerScope,
    jobId: string,
    input: CreateExportInput,
  ): Promise<ExportRecord | null>;
  getExport(owner: OwnerScope, exportId: string): Promise<ExportRecord | null>;
  listExports(owner: OwnerScope, jobId: string): Promise<ExportRecord[]>;
  updateExport(
    owner: OwnerScope,
    exportId: string,
    input: UpdateExportInput,
  ): Promise<ExportRecord | null>;

  /**
   * Replace all visual-intelligence rows of a job (retry idempotency).
   * Returns false when the job does not belong to the owner.
   * pageIdByUrl links regions/components to persisted pages when known.
   */
  replaceDesignAnalysis(
    owner: OwnerScope,
    jobId: string,
    design: DesignAnalysis,
    pageIdByUrl?: Map<string, string>,
  ): Promise<boolean>;
  listDesignTokens(
    owner: OwnerScope,
    jobId: string,
    filter?: { category?: string } & Pagination,
  ): Promise<Page<DesignTokenRecord>>;
  listComponents(
    owner: OwnerScope,
    jobId: string,
    filter?: { type?: string } & Pagination,
  ): Promise<Page<ComponentRecord>>;
  listLayoutRegions(
    owner: OwnerScope,
    jobId: string,
    filter?: { type?: string; viewport?: string } & Pagination,
  ): Promise<Page<LayoutRegionRecord>>;
  listResponsiveAnalyses(
    owner: OwnerScope,
    jobId: string,
  ): Promise<ResponsiveAnalysisRecord[]>;

  /* Signed download URLs (v1.1.0). Auth-lookup exception like
     findApiKeysByPrefix: the caller verifies an HMAC signature
     bound to the row's owner before serving anything, and must
     return 404 when the row does not exist. Never expose these
     records without that check. */
  getExportById(exportId: string): Promise<ExportRecord | null>;
  getAssetById(assetId: string): Promise<AssetRecord | null>;

  /* Retention sweeper (v1.1.0). System-level, not owner-scoped:
     only the sweeper service calls these. Deletes are conditional
     (re-checking expiry/status) so concurrent sweepers and state
     changes cannot delete active work. */
  /** Expired exports in a terminal state, oldest first. */
  listExpiredExports(now: Date, limit: number): Promise<ExportRecord[]>;
  deleteExpiredExports(ids: string[], now: Date): Promise<number>;
  /** Terminal jobs whose completion/update predates the cutoff. */
  listRetentionJobs(cutoff: Date, limit: number): Promise<JobRecord[]>;
  deleteRetentionJobs(ids: string[], cutoff: Date): Promise<number>;
  /**
   * Delete OAuth device codes and tokens whose expiry predates
   * `cutoff` (now - grace), bounded per table. Returns counts.
   */
  deleteExpiredOAuth(
    cutoff: Date,
    limit: number,
  ): Promise<{ deviceCodes: number; tokens: number }>;
  /** Count-only variant for dry-run sweeps. */
  countExpiredOAuth(
    cutoff: Date,
    limit: number,
  ): Promise<{ deviceCodes: number; tokens: number }>;
  /**
   * Run `fn` under a cross-process sweep lock when the adapter
   * supports one. Resolves null when another sweeper holds it.
   */
  withSweepLock<T>(fn: () => Promise<T>): Promise<T | null>;
}

export type { DesignToken };
