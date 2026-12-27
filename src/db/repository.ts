import type { Pool, PoolClient, QueryResultRow } from "pg";
import {
  normalizePagination,
  type ApiKeyRecord,
  type AssetRecord,
  type CreateApiKeyInput,
  type CreateExportInput,
  type ComponentRecord,
  type CreateJobInput,
  type DesignTokenRecord,
  type ExportRecord,
  type InsertAssetInput,
  type InsertPageInput,
  type JobRecord,
  type LayoutRegionRecord,
  type CreateOAuthDeviceCodeInput,
  type CreateOAuthTokenInput,
  type OAuthDeviceCodeRecord,
  type OAuthDeviceCodeStatus,
  type OAuthTokenKind,
  type OAuthTokenRecord,
  type OwnerScope,
  type Page,
  type PageRecord,
  type Pagination,
  type ProjectRecord,
  type Repository,
  type ResponsiveAnalysisRecord,
  type StoredAssetType,
  type UpdateExportInput,
  type UpdateJobStatusInput,
} from "./types.js";
import type { DesignAnalysis, JobStatus } from "../core/types.js";

/**
 * Minimal SQL executor so the repository runs on a pg Pool in
 * production and on any compatible client in tests. `pg.Pool` and
 * `pg.PoolClient` both satisfy this shape.
 */
export interface SqlExecutor {
  query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    params?: unknown[],
  ): Promise<{ rows: R[]; rowCount: number | null }>;
}

/** Arbitrary stable key for the retention-sweeper advisory lock. */
const SWEEP_LOCK_KEY = 727_001;

export function poolExecutor(pool: Pool | PoolClient): SqlExecutor {
  return {
    query: (text, params) =>
      pool.query(text, params as never[]) as Promise<{
        rows: never[];
        rowCount: number | null;
      }>,
  };
}

/* Row shapes (snake_case, as returned by pg). Dates arrive as Date,
   BIGINT as string, JSONB already parsed. */
interface ProjectRow extends QueryResultRow {
  id: string;
  owner_id: string;
  name: string;
  created_at: Date;
  updated_at: Date;
}
interface ApiKeyRow extends QueryResultRow {
  id: string;
  owner_id: string;
  project_id: string | null;
  label: string;
  key_prefix: string;
  key_hash: string;
  scopes: string[];
  last_used_at: Date | null;
  expires_at: Date | null;
  revoked_at: Date | null;
  created_at: Date;
  updated_at: Date;
}
interface OAuthDeviceCodeRow extends QueryResultRow {
  id: string;
  client_id: string;
  device_code_hash: string;
  user_code_hash: string;
  requested_scopes: string[];
  granted_scopes: string[] | null;
  audience: string;
  status: OAuthDeviceCodeStatus;
  owner_id: string | null;
  project_id: string | null;
  approved_by_api_key_id: string | null;
  interval_seconds: number;
  last_polled_at: Date | null;
  expires_at: Date;
  approved_at: Date | null;
  consumed_at: Date | null;
  created_at: Date;
  updated_at: Date;
}
interface OAuthTokenRow extends QueryResultRow {
  id: string;
  kind: OAuthTokenKind;
  token_hash: string;
  family_id: string;
  owner_id: string;
  project_id: string | null;
  client_id: string;
  scopes: string[];
  audience: string;
  expires_at: Date;
  revoked_at: Date | null;
  replaced_by_id: string | null;
  last_used_at: Date | null;
  created_at: Date;
  updated_at: Date;
}
interface JobRow extends QueryResultRow {
  id: string;
  owner_id: string;
  project_id: string | null;
  target_url: string;
  normalized_origin: string;
  status: JobStatus;
  options: Record<string, unknown>;
  progress: JobRecord["progress"];
  warnings: JobRecord["warnings"];
  result: JobRecord["result"];
  error_code: string | null;
  error_message: string | null;
  cancel_requested_at: Date | null;
  attempt_count: number;
  started_at: Date | null;
  completed_at: Date | null;
  created_at: Date;
  updated_at: Date;
}
interface PageRow extends QueryResultRow {
  id: string;
  owner_id: string;
  job_id: string;
  url: string;
  title: string | null;
  status: PageRecord["status"];
  depth: number;
  skip_reason: string | null;
  status_code: number | null;
  viewport: Record<string, unknown> | null;
  screenshot_asset_id: string | null;
  metadata: Record<string, unknown>;
  created_at: Date;
}
interface AssetRow extends QueryResultRow {
  id: string;
  owner_id: string;
  job_id: string;
  page_id: string | null;
  source_url: string;
  final_url: string | null;
  asset_type: StoredAssetType;
  mime_type: string | null;
  extension: string | null;
  byte_size: string | null;
  sha256: string | null;
  storage_key: string | null;
  width: number | null;
  height: number | null;
  alt_text: string | null;
  source_context: Record<string, unknown>;
  created_at: Date;
}
interface ExportRow extends QueryResultRow {
  id: string;
  owner_id: string;
  job_id: string;
  format: ExportRecord["format"];
  status: ExportRecord["status"];
  storage_key: string | null;
  byte_size: string | null;
  sha256: string | null;
  error_code: string | null;
  error_message: string | null;
  expires_at: Date | null;
  completed_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

const toProject = (r: ProjectRow): ProjectRecord => ({
  id: r.id,
  ownerId: r.owner_id,
  name: r.name,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});
const toApiKey = (r: ApiKeyRow): ApiKeyRecord => ({
  id: r.id,
  ownerId: r.owner_id,
  projectId: r.project_id,
  label: r.label,
  keyPrefix: r.key_prefix,
  keyHash: r.key_hash,
  scopes: r.scopes,
  lastUsedAt: r.last_used_at,
  expiresAt: r.expires_at,
  revokedAt: r.revoked_at,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});
const toOAuthDeviceCode = (r: OAuthDeviceCodeRow): OAuthDeviceCodeRecord => ({
  id: r.id,
  clientId: r.client_id,
  deviceCodeHash: r.device_code_hash,
  userCodeHash: r.user_code_hash,
  requestedScopes: r.requested_scopes,
  grantedScopes: r.granted_scopes,
  audience: r.audience,
  status: r.status,
  ownerId: r.owner_id,
  projectId: r.project_id,
  approvedByApiKeyId: r.approved_by_api_key_id,
  intervalSeconds: r.interval_seconds,
  lastPolledAt: r.last_polled_at,
  expiresAt: r.expires_at,
  approvedAt: r.approved_at,
  consumedAt: r.consumed_at,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});
const toOAuthToken = (r: OAuthTokenRow): OAuthTokenRecord => ({
  id: r.id,
  kind: r.kind,
  tokenHash: r.token_hash,
  familyId: r.family_id,
  ownerId: r.owner_id,
  projectId: r.project_id,
  clientId: r.client_id,
  scopes: r.scopes,
  audience: r.audience,
  expiresAt: r.expires_at,
  revokedAt: r.revoked_at,
  replacedById: r.replaced_by_id,
  lastUsedAt: r.last_used_at,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});
const toJob = (r: JobRow): JobRecord => ({
  id: r.id,
  ownerId: r.owner_id,
  projectId: r.project_id,
  targetUrl: r.target_url,
  normalizedOrigin: r.normalized_origin,
  status: r.status,
  options: r.options ?? {},
  progress: r.progress ?? {},
  warnings: r.warnings ?? [],
  result: r.result ?? null,
  errorCode: r.error_code,
  errorMessage: r.error_message,
  cancelRequestedAt: r.cancel_requested_at,
  attemptCount: r.attempt_count,
  startedAt: r.started_at,
  completedAt: r.completed_at,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});
const toPage = (r: PageRow): PageRecord => ({
  id: r.id,
  ownerId: r.owner_id,
  jobId: r.job_id,
  url: r.url,
  title: r.title,
  status: r.status ?? "visited",
  depth: r.depth ?? 0,
  skipReason: r.skip_reason ?? null,
  statusCode: r.status_code,
  viewport: r.viewport,
  screenshotAssetId: r.screenshot_asset_id,
  metadata: r.metadata ?? {},
  createdAt: r.created_at,
});
const toAsset = (r: AssetRow): AssetRecord => ({
  id: r.id,
  ownerId: r.owner_id,
  jobId: r.job_id,
  pageId: r.page_id,
  sourceUrl: r.source_url,
  finalUrl: r.final_url,
  assetType: r.asset_type,
  mimeType: r.mime_type,
  extension: r.extension,
  byteSize: r.byte_size === null ? null : Number(r.byte_size),
  sha256: r.sha256,
  storageKey: r.storage_key,
  width: r.width,
  height: r.height,
  altText: r.alt_text,
  sourceContext: r.source_context ?? {},
  createdAt: r.created_at,
});
const toExport = (r: ExportRow): ExportRecord => ({
  id: r.id,
  ownerId: r.owner_id,
  jobId: r.job_id,
  format: r.format,
  status: r.status,
  storageKey: r.storage_key,
  byteSize: r.byte_size === null ? null : Number(r.byte_size),
  sha256: r.sha256,
  errorCode: r.error_code,
  errorMessage: r.error_message,
  expiresAt: r.expires_at,
  completedAt: r.completed_at,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

interface DesignTokenRow extends QueryResultRow {
  id: string;
  owner_id: string;
  job_id: string;
  category: string;
  token_name: string;
  token_value: unknown;
  occurrence_count: number;
  confidence: string | null;
  evidence: Record<string, unknown>;
  metadata: Record<string, unknown>;
  created_at: Date;
}
interface ComponentRow extends QueryResultRow {
  id: string;
  owner_id: string;
  job_id: string;
  page_id: string | null;
  component_type: string;
  selector: string | null;
  name: string | null;
  bounding_box: ComponentRecord["boundingBox"];
  computed_styles: Record<string, string>;
  confidence: string | null;
  evidence: Record<string, unknown>;
  occurrence_count: number;
  examples: ComponentRecord["examples"];
  inferred: boolean;
  viewport: string | null;
  created_at: Date;
}
interface LayoutRegionRow extends QueryResultRow {
  id: string;
  owner_id: string;
  job_id: string;
  page_id: string | null;
  page_url: string;
  region_type: string;
  viewport: string;
  selector: string;
  bounding_box: LayoutRegionRecord["boundingBox"];
  layout: LayoutRegionRecord["layout"];
  confidence: string | null;
  evidence: Record<string, unknown>;
  created_at: Date;
}
interface ResponsiveRow extends QueryResultRow {
  id: string;
  owner_id: string;
  job_id: string;
  page_url: string;
  changes: ResponsiveAnalysisRecord["changes"];
  created_at: Date;
}
const toDesignToken = (r: DesignTokenRow): DesignTokenRecord => {
  const stored = (r.token_value ?? {}) as {
    value?: string;
    variants?: string[];
  };
  return {
    id: r.id,
    ownerId: r.owner_id,
    jobId: r.job_id,
    category: r.category,
    name: r.token_name,
    value:
      typeof stored.value === "string"
        ? stored.value
        : String(r.token_value ?? ""),
    count: r.occurrence_count,
    confidence: r.confidence === null ? null : Number(r.confidence),
    evidence: r.evidence ?? {},
    variants: stored.variants ?? [],
    metadata: r.metadata ?? {},
    createdAt: r.created_at,
  };
};
const toComponent = (r: ComponentRow): ComponentRecord => ({
  id: r.id,
  ownerId: r.owner_id,
  jobId: r.job_id,
  pageId: r.page_id,
  type: r.component_type,
  name: r.name,
  selector: r.selector,
  viewport: r.viewport,
  boundingBox: r.bounding_box,
  computedStyles: r.computed_styles ?? {},
  inferred: true,
  label: "inferred visual pattern",
  count: r.occurrence_count,
  examples: r.examples ?? [],
  confidence: r.confidence === null ? null : Number(r.confidence),
  evidence: r.evidence ?? {},
  createdAt: r.created_at,
});
const toLayoutRegion = (r: LayoutRegionRow): LayoutRegionRecord => ({
  id: r.id,
  ownerId: r.owner_id,
  jobId: r.job_id,
  pageId: r.page_id,
  pageUrl: r.page_url,
  type: r.region_type,
  viewport: r.viewport,
  selector: r.selector,
  boundingBox: r.bounding_box,
  layout: r.layout ?? {},
  confidence: r.confidence === null ? null : Number(r.confidence),
  evidence: r.evidence ?? {},
  createdAt: r.created_at,
});
const toResponsive = (r: ResponsiveRow): ResponsiveAnalysisRecord => ({
  id: r.id,
  ownerId: r.owner_id,
  jobId: r.job_id,
  pageUrl: r.page_url,
  changes: r.changes ?? [],
  createdAt: r.created_at,
});

const json = (v: unknown): string => JSON.stringify(v ?? {});

/**
 * PostgreSQL repository. Every tenant query filters on owner_id (and
 * project_id when the scope carries one); child inserts join through
 * the parent job so a foreign job id can never receive rows.
 */
export class PgRepository implements Repository {
  constructor(
    private readonly db: SqlExecutor,
    /** When present, enables the cross-process sweep advisory lock. */
    private readonly pool?: Pool,
  ) {}

  /* ------------------------------ projects ------------------------------ */

  async createProject(
    owner: OwnerScope,
    input: { name: string },
  ): Promise<ProjectRecord> {
    const { rows } = await this.db.query<ProjectRow>(
      `INSERT INTO projects (owner_id, name) VALUES ($1, $2) RETURNING *`,
      [owner.ownerId, input.name],
    );
    return toProject(rows[0] as ProjectRow);
  }

  async getProject(
    owner: OwnerScope,
    projectId: string,
  ): Promise<ProjectRecord | null> {
    const { rows } = await this.db.query<ProjectRow>(
      `SELECT * FROM projects WHERE id = $1 AND owner_id = $2`,
      [projectId, owner.ownerId],
    );
    return rows[0] ? toProject(rows[0]) : null;
  }

  async listProjects(
    owner: OwnerScope,
    page: Pagination = {},
  ): Promise<Page<ProjectRecord>> {
    const { limit, offset } = normalizePagination(page);
    const total = await this.count(
      `SELECT count(*)::int AS n FROM projects WHERE owner_id = $1`,
      [owner.ownerId],
    );
    const { rows } = await this.db.query<ProjectRow>(
      `SELECT * FROM projects WHERE owner_id = $1
       ORDER BY created_at DESC, id DESC LIMIT $2 OFFSET $3`,
      [owner.ownerId, limit, offset],
    );
    return { items: rows.map(toProject), total, limit, offset };
  }

  /* ------------------------------ api keys ------------------------------ */

  async createApiKey(
    owner: OwnerScope,
    input: CreateApiKeyInput,
  ): Promise<ApiKeyRecord> {
    const { rows } = await this.db.query<ApiKeyRow>(
      `INSERT INTO api_keys
         (owner_id, project_id, label, key_prefix, key_hash, scopes, expires_at)
       SELECT $1, $2, $3, $4, $5, $6, $7
       WHERE $2::uuid IS NULL OR EXISTS (
         SELECT 1 FROM projects WHERE id = $2 AND owner_id = $1)
       RETURNING *`,
      [
        owner.ownerId,
        input.projectId ?? null,
        input.label,
        input.keyPrefix,
        input.keyHash,
        input.scopes ?? ["extract:read", "extract:write"],
        input.expiresAt ?? null,
      ],
    );
    if (!rows[0]) throw new Error("project not found for owner");
    return toApiKey(rows[0]);
  }

  async findApiKeysByPrefix(keyPrefix: string): Promise<ApiKeyRecord[]> {
    const { rows } = await this.db.query<ApiKeyRow>(
      `SELECT * FROM api_keys WHERE key_prefix = $1`,
      [keyPrefix],
    );
    return rows.map(toApiKey);
  }

  async revokeApiKey(
    owner: OwnerScope,
    apiKeyId: string,
  ): Promise<ApiKeyRecord | null> {
    const { rows } = await this.db.query<ApiKeyRow>(
      `UPDATE api_keys SET revoked_at = COALESCE(revoked_at, now())
       WHERE id = $1 AND owner_id = $2 RETURNING *`,
      [apiKeyId, owner.ownerId],
    );
    return rows[0] ? toApiKey(rows[0]) : null;
  }

  async touchApiKey(apiKeyId: string): Promise<void> {
    await this.db.query(
      `UPDATE api_keys SET last_used_at = now() WHERE id = $1`,
      [apiKeyId],
    );
  }

  /* --------------------- OAuth device grant --------------------- */

  async createOAuthDeviceCode(
    input: CreateOAuthDeviceCodeInput,
  ): Promise<OAuthDeviceCodeRecord> {
    const { rows } = await this.db.query<OAuthDeviceCodeRow>(
      `INSERT INTO oauth_device_codes
         (client_id, device_code_hash, user_code_hash, requested_scopes,
          audience, interval_seconds, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING *`,
      [
        input.clientId,
        input.deviceCodeHash,
        input.userCodeHash,
        input.requestedScopes,
        input.audience,
        input.intervalSeconds,
        input.expiresAt,
      ],
    );
    return toOAuthDeviceCode(rows[0] as OAuthDeviceCodeRow);
  }

  async findOAuthDeviceCodeByDeviceHash(
    deviceCodeHash: string,
  ): Promise<OAuthDeviceCodeRecord | null> {
    const { rows } = await this.db.query<OAuthDeviceCodeRow>(
      `SELECT * FROM oauth_device_codes WHERE device_code_hash = $1`,
      [deviceCodeHash],
    );
    return rows[0] ? toOAuthDeviceCode(rows[0]) : null;
  }

  async findOAuthDeviceCodeByUserHash(
    userCodeHash: string,
  ): Promise<OAuthDeviceCodeRecord | null> {
    const { rows } = await this.db.query<OAuthDeviceCodeRow>(
      `SELECT * FROM oauth_device_codes WHERE user_code_hash = $1`,
      [userCodeHash],
    );
    return rows[0] ? toOAuthDeviceCode(rows[0]) : null;
  }

  async touchOAuthDeviceCodePoll(id: string, at: Date): Promise<void> {
    await this.db.query(
      `UPDATE oauth_device_codes SET last_polled_at = $2 WHERE id = $1`,
      [id, at],
    );
  }

  async decideOAuthDeviceCode(
    id: string,
    decision: {
      status: "approved" | "denied";
      ownerId: string;
      projectId: string | null;
      approvedByApiKeyId: string;
      grantedScopes: string[];
      now: Date;
    },
  ): Promise<OAuthDeviceCodeRecord | null> {
    const { rows } = await this.db.query<OAuthDeviceCodeRow>(
      `UPDATE oauth_device_codes
         SET status = $2, owner_id = $3, project_id = $4,
             approved_by_api_key_id = $5, granted_scopes = $6,
             approved_at = CASE WHEN $2 = 'approved' THEN $7::timestamptz END
       WHERE id = $1 AND status = 'pending' AND expires_at > $7
       RETURNING *`,
      [
        id,
        decision.status,
        decision.ownerId,
        decision.projectId,
        decision.approvedByApiKeyId,
        decision.grantedScopes,
        decision.now,
      ],
    );
    return rows[0] ? toOAuthDeviceCode(rows[0]) : null;
  }

  async claimOAuthDeviceCode(
    id: string,
    now: Date,
  ): Promise<OAuthDeviceCodeRecord | null> {
    const { rows } = await this.db.query<OAuthDeviceCodeRow>(
      `UPDATE oauth_device_codes
         SET status = 'consumed', consumed_at = $2
       WHERE id = $1 AND status = 'approved' AND expires_at > $2
       RETURNING *`,
      [id, now],
    );
    return rows[0] ? toOAuthDeviceCode(rows[0]) : null;
  }

  async createOAuthToken(
    input: CreateOAuthTokenInput,
  ): Promise<OAuthTokenRecord> {
    const { rows } = await this.db.query<OAuthTokenRow>(
      `INSERT INTO oauth_tokens
         (kind, token_hash, family_id, owner_id, project_id, client_id,
          scopes, audience, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING *`,
      [
        input.kind,
        input.tokenHash,
        input.familyId,
        input.ownerId,
        input.projectId ?? null,
        input.clientId,
        input.scopes,
        input.audience,
        input.expiresAt,
      ],
    );
    return toOAuthToken(rows[0] as OAuthTokenRow);
  }

  async findOAuthTokenByHash(
    tokenHash: string,
  ): Promise<OAuthTokenRecord | null> {
    const { rows } = await this.db.query<OAuthTokenRow>(
      `SELECT * FROM oauth_tokens WHERE token_hash = $1`,
      [tokenHash],
    );
    return rows[0] ? toOAuthToken(rows[0]) : null;
  }

  async touchOAuthToken(id: string, at: Date): Promise<void> {
    await this.db.query(
      `UPDATE oauth_tokens SET last_used_at = $2 WHERE id = $1`,
      [id, at],
    );
  }

  async revokeOAuthToken(id: string, at: Date): Promise<void> {
    await this.db.query(
      `UPDATE oauth_tokens SET revoked_at = COALESCE(revoked_at, $2)
       WHERE id = $1`,
      [id, at],
    );
  }

  async revokeOAuthTokenFamily(familyId: string, at: Date): Promise<void> {
    await this.db.query(
      `UPDATE oauth_tokens SET revoked_at = COALESCE(revoked_at, $2)
       WHERE family_id = $1`,
      [familyId, at],
    );
  }

  async retireOAuthRefreshToken(
    id: string,
    replacedById: string,
    now: Date,
  ): Promise<boolean> {
    const { rows } = await this.db.query(
      `UPDATE oauth_tokens
         SET revoked_at = $3, replaced_by_id = $2
       WHERE id = $1 AND revoked_at IS NULL AND expires_at > $3
       RETURNING id`,
      [id, replacedById, now],
    );
    return rows.length > 0;
  }

  /* -------------------------------- jobs -------------------------------- */

  async createJob(
    owner: OwnerScope,
    input: CreateJobInput,
  ): Promise<JobRecord> {
    const projectId = input.projectId ?? owner.projectId ?? null;
    const { rows } = await this.db.query<JobRow>(
      `INSERT INTO extraction_jobs
         (owner_id, project_id, target_url, normalized_origin, options)
       SELECT $1, $2, $3, $4, $5::jsonb
       WHERE $2::uuid IS NULL OR EXISTS (
         SELECT 1 FROM projects WHERE id = $2 AND owner_id = $1)
       RETURNING *`,
      [
        owner.ownerId,
        projectId,
        input.targetUrl,
        input.normalizedOrigin,
        json(input.options),
      ],
    );
    if (!rows[0]) throw new Error("project not found for owner");
    return toJob(rows[0]);
  }

  async getJob(owner: OwnerScope, jobId: string): Promise<JobRecord | null> {
    const { rows } = await this.db.query<JobRow>(
      `SELECT * FROM extraction_jobs
       WHERE id = $1 AND owner_id = $2
         AND ($3::uuid IS NULL OR project_id = $3)`,
      [jobId, owner.ownerId, owner.projectId ?? null],
    );
    return rows[0] ? toJob(rows[0]) : null;
  }

  async listJobs(
    owner: OwnerScope,
    filter: { status?: JobStatus } & Pagination = {},
  ): Promise<Page<JobRecord>> {
    const { limit, offset } = normalizePagination(filter);
    const params = [
      owner.ownerId,
      owner.projectId ?? null,
      filter.status ?? null,
    ];
    const where = `owner_id = $1
      AND ($2::uuid IS NULL OR project_id = $2)
      AND ($3::text IS NULL OR status = $3)`;
    const total = await this.count(
      `SELECT count(*)::int AS n FROM extraction_jobs WHERE ${where}`,
      params,
    );
    const { rows } = await this.db.query<JobRow>(
      `SELECT * FROM extraction_jobs WHERE ${where}
       ORDER BY created_at DESC, id DESC LIMIT $4 OFFSET $5`,
      [...params, limit, offset],
    );
    return { items: rows.map(toJob), total, limit, offset };
  }

  async updateJobStatus(
    owner: OwnerScope,
    jobId: string,
    input: UpdateJobStatusInput,
  ): Promise<JobRecord | null> {
    const { rows } = await this.db.query<JobRow>(
      `UPDATE extraction_jobs SET
         status = $3,
         progress = COALESCE($4::jsonb, progress),
         warnings = COALESCE($5::jsonb, warnings),
         result = CASE WHEN $6::boolean THEN $7::jsonb ELSE result END,
         error_code = CASE WHEN $8::boolean THEN $9 ELSE error_code END,
         error_message = CASE WHEN $8::boolean THEN $10 ELSE error_message END,
         attempt_count = COALESCE($11, attempt_count),
         started_at = CASE WHEN $12::boolean THEN $13 ELSE started_at END,
         completed_at = CASE WHEN $14::boolean THEN $15 ELSE completed_at END
       WHERE id = $1 AND owner_id = $2
         AND ($16::uuid IS NULL OR project_id = $16)
       RETURNING *`,
      [
        jobId,
        owner.ownerId,
        input.status,
        input.progress === undefined ? null : json(input.progress),
        input.warnings === undefined ? null : json(input.warnings),
        input.result !== undefined,
        input.result ? json(input.result) : null,
        input.error !== undefined,
        input.error?.code ?? null,
        input.error?.message ?? null,
        input.attemptCount ?? null,
        input.startedAt !== undefined,
        input.startedAt ?? null,
        input.completedAt !== undefined,
        input.completedAt ?? null,
        owner.projectId ?? null,
      ],
    );
    return rows[0] ? toJob(rows[0]) : null;
  }

  async requestCancel(
    owner: OwnerScope,
    jobId: string,
  ): Promise<JobRecord | null> {
    const { rows } = await this.db.query<JobRow>(
      `UPDATE extraction_jobs SET
         cancel_requested_at = COALESCE(cancel_requested_at, now()),
         status = CASE WHEN status = 'queued' THEN 'cancelled' ELSE status END,
         completed_at = CASE
           WHEN status = 'queued' THEN COALESCE(completed_at, now())
           ELSE completed_at END
       WHERE id = $1 AND owner_id = $2
         AND ($3::uuid IS NULL OR project_id = $3)
         AND status IN ('queued', 'running')
       RETURNING *`,
      [jobId, owner.ownerId, owner.projectId ?? null],
    );
    if (rows[0]) return toJob(rows[0]);
    // Terminal (or foreign/missing): return current state if owned.
    return this.getJob(owner, jobId);
  }

  async isCancelRequested(owner: OwnerScope, jobId: string): Promise<boolean> {
    const { rows } = await this.db.query<{ requested: boolean }>(
      `SELECT (cancel_requested_at IS NOT NULL OR status = 'cancelled')
              AS requested
       FROM extraction_jobs WHERE id = $1 AND owner_id = $2`,
      [jobId, owner.ownerId],
    );
    return rows[0]?.requested ?? true; // missing job: stop work
  }

  async deleteJobResults(owner: OwnerScope, jobId: string): Promise<void> {
    const scope = `job_id = $1 AND owner_id = $2`;
    for (const table of [
      "responsive_analyses",
      "layout_regions",
      "components",
      "design_tokens",
    ]) {
      await this.db.query(`DELETE FROM ${table} WHERE ${scope}`, [
        jobId,
        owner.ownerId,
      ]);
    }
    await this.db.query(`DELETE FROM exports WHERE ${scope}`, [
      jobId,
      owner.ownerId,
    ]);
    await this.db.query(`DELETE FROM assets WHERE ${scope}`, [
      jobId,
      owner.ownerId,
    ]);
    await this.db.query(`DELETE FROM pages WHERE ${scope}`, [
      jobId,
      owner.ownerId,
    ]);
  }

  /* -------------------------------- pages ------------------------------- */

  async insertPage(
    owner: OwnerScope,
    jobId: string,
    input: InsertPageInput,
  ): Promise<PageRecord | null> {
    const { rows } = await this.db.query<PageRow>(
      `INSERT INTO pages
         (owner_id, job_id, url, title, status, depth, skip_reason,
          status_code, viewport, screenshot_asset_id, metadata)
       SELECT $1, j.id, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11::jsonb
       FROM extraction_jobs j
       WHERE j.id = $2 AND j.owner_id = $1
       RETURNING *`,
      [
        owner.ownerId,
        jobId,
        input.url,
        input.title ?? null,
        input.status ?? "visited",
        input.depth ?? 0,
        input.skipReason ?? null,
        input.statusCode ?? null,
        input.viewport ? json(input.viewport) : null,
        input.screenshotAssetId ?? null,
        json(input.metadata),
      ],
    );
    return rows[0] ? toPage(rows[0]) : null;
  }

  async listPages(owner: OwnerScope, jobId: string): Promise<PageRecord[]> {
    const { rows } = await this.db.query<PageRow>(
      `SELECT * FROM pages WHERE owner_id = $1 AND job_id = $2
       ORDER BY created_at, id`,
      [owner.ownerId, jobId],
    );
    return rows.map(toPage);
  }

  async updatePageScreenshot(
    owner: OwnerScope,
    pageId: string,
    screenshotAssetId: string,
  ): Promise<PageRecord | null> {
    const { rows } = await this.db.query<PageRow>(
      `UPDATE pages SET screenshot_asset_id = $3
       WHERE id = $1 AND owner_id = $2
         AND EXISTS (SELECT 1 FROM assets
                     WHERE id = $3 AND owner_id = $2 AND job_id = pages.job_id)
       RETURNING *`,
      [pageId, owner.ownerId, screenshotAssetId],
    );
    return rows[0] ? toPage(rows[0]) : null;
  }

  /* ------------------------------- assets ------------------------------- */

  async insertAsset(
    owner: OwnerScope,
    jobId: string,
    input: InsertAssetInput,
  ): Promise<AssetRecord | null> {
    const { rows } = await this.db.query<AssetRow>(
      `INSERT INTO assets
         (owner_id, job_id, page_id, source_url, final_url, asset_type,
          mime_type, extension, byte_size, sha256, storage_key,
          width, height, alt_text, source_context)
       SELECT $1, j.id, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
              $15::jsonb
       FROM extraction_jobs j
       WHERE j.id = $2 AND j.owner_id = $1
         AND ($3::uuid IS NULL OR EXISTS (
           SELECT 1 FROM pages
           WHERE id = $3 AND owner_id = $1 AND job_id = j.id))
       ON CONFLICT (job_id, sha256) WHERE sha256 IS NOT NULL DO NOTHING
       RETURNING *`,
      [
        owner.ownerId,
        jobId,
        input.pageId ?? null,
        input.sourceUrl,
        input.finalUrl ?? null,
        input.assetType,
        input.mimeType ?? null,
        input.extension ?? null,
        input.byteSize ?? null,
        input.sha256 ?? null,
        input.storageKey ?? null,
        input.width ?? null,
        input.height ?? null,
        input.altText ?? null,
        json(input.sourceContext),
      ],
    );
    if (rows[0]) return toAsset(rows[0]);
    // Either the job is foreign/missing, or this hash already exists
    // for the job (dedupe): return the existing row in the latter case.
    if (input.sha256) {
      const existing = await this.db.query<AssetRow>(
        `SELECT * FROM assets
         WHERE owner_id = $1 AND job_id = $2 AND sha256 = $3`,
        [owner.ownerId, jobId, input.sha256],
      );
      if (existing.rows[0]) return toAsset(existing.rows[0]);
    }
    return null;
  }

  async listAssets(
    owner: OwnerScope,
    jobId: string,
    filter: { assetType?: StoredAssetType } & Pagination = {},
  ): Promise<Page<AssetRecord>> {
    const { limit, offset } = normalizePagination(filter);
    const params = [owner.ownerId, jobId, filter.assetType ?? null];
    const where = `owner_id = $1 AND job_id = $2
      AND ($3::text IS NULL OR asset_type = $3)`;
    const total = await this.count(
      `SELECT count(*)::int AS n FROM assets WHERE ${where}`,
      params,
    );
    const { rows } = await this.db.query<AssetRow>(
      `SELECT * FROM assets WHERE ${where}
       ORDER BY created_at, id LIMIT $4 OFFSET $5`,
      [...params, limit, offset],
    );
    return { items: rows.map(toAsset), total, limit, offset };
  }

  async getAsset(
    owner: OwnerScope,
    assetId: string,
  ): Promise<AssetRecord | null> {
    const { rows } = await this.db.query<AssetRow>(
      `SELECT * FROM assets WHERE id = $1 AND owner_id = $2`,
      [assetId, owner.ownerId],
    );
    return rows[0] ? toAsset(rows[0]) : null;
  }

  /* ------------------------------- exports ------------------------------ */

  async createExport(
    owner: OwnerScope,
    jobId: string,
    input: CreateExportInput,
  ): Promise<ExportRecord | null> {
    const { rows } = await this.db.query<ExportRow>(
      `INSERT INTO exports (owner_id, job_id, format, expires_at)
       SELECT $1, j.id, $3, $4 FROM extraction_jobs j
       WHERE j.id = $2 AND j.owner_id = $1
       RETURNING *`,
      [owner.ownerId, jobId, input.format, input.expiresAt ?? null],
    );
    return rows[0] ? toExport(rows[0]) : null;
  }

  async getExport(
    owner: OwnerScope,
    exportId: string,
  ): Promise<ExportRecord | null> {
    const { rows } = await this.db.query<ExportRow>(
      `SELECT * FROM exports WHERE id = $1 AND owner_id = $2`,
      [exportId, owner.ownerId],
    );
    return rows[0] ? toExport(rows[0]) : null;
  }

  async listExports(owner: OwnerScope, jobId: string): Promise<ExportRecord[]> {
    const { rows } = await this.db.query<ExportRow>(
      `SELECT * FROM exports WHERE owner_id = $1 AND job_id = $2
       ORDER BY created_at DESC, id DESC`,
      [owner.ownerId, jobId],
    );
    return rows.map(toExport);
  }

  async updateExport(
    owner: OwnerScope,
    exportId: string,
    input: UpdateExportInput,
  ): Promise<ExportRecord | null> {
    const { rows } = await this.db.query<ExportRow>(
      `UPDATE exports SET
         status = $3,
         storage_key = CASE WHEN $4::boolean THEN $5 ELSE storage_key END,
         byte_size = CASE WHEN $6::boolean THEN $7 ELSE byte_size END,
         sha256 = CASE WHEN $8::boolean THEN $9 ELSE sha256 END,
         error_code = CASE WHEN $10::boolean THEN $11 ELSE error_code END,
         error_message = CASE WHEN $10::boolean THEN $12 ELSE error_message END,
         expires_at = CASE WHEN $13::boolean THEN $14 ELSE expires_at END,
         completed_at = CASE WHEN $15::boolean THEN $16 ELSE completed_at END
       WHERE id = $1 AND owner_id = $2
       RETURNING *`,
      [
        exportId,
        owner.ownerId,
        input.status,
        input.storageKey !== undefined,
        input.storageKey ?? null,
        input.byteSize !== undefined,
        input.byteSize ?? null,
        input.sha256 !== undefined,
        input.sha256 ?? null,
        input.error !== undefined,
        input.error?.code ?? null,
        input.error?.message ?? null,
        input.expiresAt !== undefined,
        input.expiresAt ?? null,
        input.completedAt !== undefined,
        input.completedAt ?? null,
      ],
    );
    return rows[0] ? toExport(rows[0]) : null;
  }

  /* --------------------- visual intelligence (M2) --------------------- */

  async replaceDesignAnalysis(
    owner: OwnerScope,
    jobId: string,
    design: DesignAnalysis,
    pageIdByUrl: Map<string, string> = new Map(),
  ): Promise<boolean> {
    const job = await this.getJob({ ownerId: owner.ownerId }, jobId);
    if (!job) return false;
    const scope = `job_id = $1 AND owner_id = $2`;
    for (const table of [
      "responsive_analyses",
      "layout_regions",
      "components",
      "design_tokens",
    ]) {
      await this.db.query(`DELETE FROM ${table} WHERE ${scope}`, [
        jobId,
        owner.ownerId,
      ]);
    }
    for (const token of design.tokens) {
      await this.db.query(
        `INSERT INTO design_tokens
           (owner_id, job_id, category, token_name, token_value,
            occurrence_count, confidence, evidence, metadata)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8::jsonb, $9::jsonb)`,
        [
          owner.ownerId,
          jobId,
          token.category,
          token.name,
          json({ value: token.value, variants: token.variants ?? [] }),
          token.count,
          token.confidence,
          json(token.evidence),
          json(token.metadata ?? {}),
        ],
      );
    }
    for (const component of design.components) {
      const first = component.examples[0];
      await this.db.query(
        `INSERT INTO components
           (owner_id, job_id, page_id, component_type, selector, name,
            bounding_box, computed_styles, confidence, evidence,
            occurrence_count, examples, inferred, viewport)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9,
                 $10::jsonb, $11, $12::jsonb, TRUE, $13)`,
        [
          owner.ownerId,
          jobId,
          first ? (pageIdByUrl.get(first.pageUrl) ?? null) : null,
          component.type,
          first?.selector ?? null,
          component.name,
          first ? json(first.boundingBox) : null,
          json(component.computedStyles),
          component.confidence,
          json(component.evidence),
          component.count,
          json(component.examples),
          first?.viewport ?? null,
        ],
      );
    }
    for (const region of design.layoutRegions) {
      await this.db.query(
        `INSERT INTO layout_regions
           (owner_id, job_id, page_id, page_url, region_type, viewport,
            selector, bounding_box, layout, confidence, evidence)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10,
                 $11::jsonb)`,
        [
          owner.ownerId,
          jobId,
          pageIdByUrl.get(region.pageUrl) ?? null,
          region.pageUrl,
          region.type,
          region.viewport,
          region.selector,
          json(region.boundingBox),
          json(region.layout),
          region.confidence,
          json(region.evidence),
        ],
      );
    }
    for (const entry of design.responsive) {
      await this.db.query(
        `INSERT INTO responsive_analyses
           (owner_id, job_id, page_url, changes)
         VALUES ($1, $2, $3, $4::jsonb)`,
        [owner.ownerId, jobId, entry.pageUrl, json(entry.changes)],
      );
    }
    return true;
  }

  async listDesignTokens(
    owner: OwnerScope,
    jobId: string,
    filter: { category?: string } & Pagination = {},
  ): Promise<Page<DesignTokenRecord>> {
    const { limit, offset } = normalizePagination(filter);
    const params = [owner.ownerId, jobId, filter.category ?? null];
    const where = `owner_id = $1 AND job_id = $2
      AND ($3::text IS NULL OR category = $3)`;
    const total = await this.count(
      `SELECT count(*)::int AS n FROM design_tokens WHERE ${where}`,
      params,
    );
    const { rows } = await this.db.query<DesignTokenRow>(
      `SELECT * FROM design_tokens WHERE ${where}
       ORDER BY category, created_at, id LIMIT $4 OFFSET $5`,
      [...params, limit, offset],
    );
    return { items: rows.map(toDesignToken), total, limit, offset };
  }

  async listComponents(
    owner: OwnerScope,
    jobId: string,
    filter: { type?: string } & Pagination = {},
  ): Promise<Page<ComponentRecord>> {
    const { limit, offset } = normalizePagination(filter);
    const params = [owner.ownerId, jobId, filter.type ?? null];
    const where = `owner_id = $1 AND job_id = $2
      AND ($3::text IS NULL OR component_type = $3)`;
    const total = await this.count(
      `SELECT count(*)::int AS n FROM components WHERE ${where}`,
      params,
    );
    const { rows } = await this.db.query<ComponentRow>(
      `SELECT * FROM components WHERE ${where}
       ORDER BY occurrence_count DESC, created_at, id LIMIT $4 OFFSET $5`,
      [...params, limit, offset],
    );
    return { items: rows.map(toComponent), total, limit, offset };
  }

  async listLayoutRegions(
    owner: OwnerScope,
    jobId: string,
    filter: { type?: string; viewport?: string } & Pagination = {},
  ): Promise<Page<LayoutRegionRecord>> {
    const { limit, offset } = normalizePagination(filter);
    const params = [
      owner.ownerId,
      jobId,
      filter.type ?? null,
      filter.viewport ?? null,
    ];
    const where = `owner_id = $1 AND job_id = $2
      AND ($3::text IS NULL OR region_type = $3)
      AND ($4::text IS NULL OR viewport = $4)`;
    const total = await this.count(
      `SELECT count(*)::int AS n FROM layout_regions WHERE ${where}`,
      params,
    );
    const { rows } = await this.db.query<LayoutRegionRow>(
      `SELECT * FROM layout_regions WHERE ${where}
       ORDER BY created_at, id LIMIT $5 OFFSET $6`,
      [...params, limit, offset],
    );
    return { items: rows.map(toLayoutRegion), total, limit, offset };
  }

  async listResponsiveAnalyses(
    owner: OwnerScope,
    jobId: string,
  ): Promise<ResponsiveAnalysisRecord[]> {
    const { rows } = await this.db.query<ResponsiveRow>(
      `SELECT * FROM responsive_analyses
       WHERE owner_id = $1 AND job_id = $2 ORDER BY created_at, id`,
      [owner.ownerId, jobId],
    );
    return rows.map(toResponsive);
  }

  /* ------------- signed downloads + retention sweeper (v1.1.0) ------------- */

  async getExportById(exportId: string): Promise<ExportRecord | null> {
    const { rows } = await this.db.query<ExportRow>(
      `SELECT * FROM exports WHERE id = $1`,
      [exportId],
    );
    return rows[0] ? toExport(rows[0]) : null;
  }

  async getAssetById(assetId: string): Promise<AssetRecord | null> {
    const { rows } = await this.db.query<AssetRow>(
      `SELECT * FROM assets WHERE id = $1`,
      [assetId],
    );
    return rows[0] ? toAsset(rows[0]) : null;
  }

  async listExpiredExports(now: Date, limit: number): Promise<ExportRecord[]> {
    const { rows } = await this.db.query<ExportRow>(
      `SELECT * FROM exports
       WHERE expires_at IS NOT NULL AND expires_at < $1
         AND status NOT IN ('queued', 'running')
       ORDER BY expires_at, id LIMIT $2`,
      [now, limit],
    );
    return rows.map(toExport);
  }

  async deleteExpiredExports(ids: string[], now: Date): Promise<number> {
    if (ids.length === 0) return 0;
    const { rowCount } = await this.db.query(
      `DELETE FROM exports
       WHERE id = ANY($1::uuid[]) AND expires_at IS NOT NULL
         AND expires_at < $2 AND status NOT IN ('queued', 'running')`,
      [ids, now],
    );
    return rowCount ?? 0;
  }

  async listRetentionJobs(cutoff: Date, limit: number): Promise<JobRecord[]> {
    const { rows } = await this.db.query<JobRow>(
      `SELECT * FROM extraction_jobs
       WHERE status IN ('completed', 'failed', 'cancelled')
         AND COALESCE(completed_at, updated_at) < $1
       ORDER BY COALESCE(completed_at, updated_at), id LIMIT $2`,
      [cutoff, limit],
    );
    return rows.map(toJob);
  }

  async deleteRetentionJobs(ids: string[], cutoff: Date): Promise<number> {
    if (ids.length === 0) return 0;
    // Child rows (pages/assets/exports/design) cascade via FK.
    const { rowCount } = await this.db.query(
      `DELETE FROM extraction_jobs
       WHERE id = ANY($1::uuid[])
         AND status IN ('completed', 'failed', 'cancelled')
         AND COALESCE(completed_at, updated_at) < $2`,
      [ids, cutoff],
    );
    return rowCount ?? 0;
  }

  async deleteExpiredOAuth(
    cutoff: Date,
    limit: number,
  ): Promise<{ deviceCodes: number; tokens: number }> {
    const codes = await this.db.query(
      `DELETE FROM oauth_device_codes WHERE id IN (
         SELECT id FROM oauth_device_codes
         WHERE expires_at < $1 ORDER BY expires_at, id LIMIT $2)`,
      [cutoff, limit],
    );
    const tokens = await this.db.query(
      `DELETE FROM oauth_tokens WHERE id IN (
         SELECT id FROM oauth_tokens
         WHERE expires_at < $1 ORDER BY expires_at, id LIMIT $2)`,
      [cutoff, limit],
    );
    return {
      deviceCodes: codes.rowCount ?? 0,
      tokens: tokens.rowCount ?? 0,
    };
  }

  async countExpiredOAuth(
    cutoff: Date,
    limit: number,
  ): Promise<{ deviceCodes: number; tokens: number }> {
    const codes = await this.db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM (
         SELECT 1 FROM oauth_device_codes WHERE expires_at < $1 LIMIT $2) t`,
      [cutoff, limit],
    );
    const tokens = await this.db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM (
         SELECT 1 FROM oauth_tokens WHERE expires_at < $1 LIMIT $2) t`,
      [cutoff, limit],
    );
    return {
      deviceCodes: codes.rows[0]?.n ?? 0,
      tokens: tokens.rows[0]?.n ?? 0,
    };
  }

  async withSweepLock<T>(fn: () => Promise<T>): Promise<T | null> {
    if (!this.pool) return fn();
    const client = await this.pool.connect();
    try {
      const { rows } = await client.query<{ locked: boolean }>(
        `SELECT pg_try_advisory_lock($1) AS locked`,
        [SWEEP_LOCK_KEY],
      );
      if (!rows[0]?.locked) return null;
      try {
        return await fn();
      } finally {
        await client
          .query(`SELECT pg_advisory_unlock($1)`, [SWEEP_LOCK_KEY])
          .catch(() => undefined);
      }
    } finally {
      client.release();
    }
  }

  private async count(sql: string, params: unknown[]): Promise<number> {
    const { rows } = await this.db.query<{ n: number }>(sql, params);
    return rows[0]?.n ?? 0;
  }
}
