import { randomUUID } from "node:crypto";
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
  type CreateOAuthDeviceCodeInput,
  type CreateOAuthTokenInput,
  type OAuthDeviceCodeRecord,
  type OAuthTokenRecord,
  type JobRecord,
  type LayoutRegionRecord,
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
 * In-memory Repository adapter with the same owner-scoping semantics
 * as PgRepository. For unit tests and local development without
 * Postgres — never for production (state is per-process).
 */
export class InMemoryRepository implements Repository {
  private projects = new Map<string, ProjectRecord>();
  private apiKeys = new Map<string, ApiKeyRecord>();
  private jobs = new Map<string, JobRecord>();
  private pages = new Map<string, PageRecord>();
  private assets = new Map<string, AssetRecord>();
  private exports = new Map<string, ExportRecord>();
  private designTokens = new Map<string, DesignTokenRecord>();
  private components = new Map<string, ComponentRecord>();
  private layoutRegions = new Map<string, LayoutRegionRecord>();
  private responsive = new Map<string, ResponsiveAnalysisRecord>();
  private oauthDeviceCodes = new Map<string, OAuthDeviceCodeRecord>();
  private oauthTokens = new Map<string, OAuthTokenRecord>();
  private sweepLockHeld = false;

  private ownedJob(owner: OwnerScope, jobId: string): JobRecord | null {
    const job = this.jobs.get(jobId);
    if (!job || job.ownerId !== owner.ownerId) return null;
    if (owner.projectId && job.projectId !== owner.projectId) return null;
    return job;
  }

  async createProject(
    owner: OwnerScope,
    input: { name: string },
  ): Promise<ProjectRecord> {
    const now = new Date();
    const record: ProjectRecord = {
      id: randomUUID(),
      ownerId: owner.ownerId,
      name: input.name,
      createdAt: now,
      updatedAt: now,
    };
    this.projects.set(record.id, record);
    return { ...record };
  }

  async getProject(
    owner: OwnerScope,
    projectId: string,
  ): Promise<ProjectRecord | null> {
    const p = this.projects.get(projectId);
    return p && p.ownerId === owner.ownerId ? { ...p } : null;
  }

  async listProjects(
    owner: OwnerScope,
    page: Pagination = {},
  ): Promise<Page<ProjectRecord>> {
    const { limit, offset } = normalizePagination(page);
    const all = [...this.projects.values()]
      .filter((p) => p.ownerId === owner.ownerId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    return {
      items: all.slice(offset, offset + limit).map((p) => ({ ...p })),
      total: all.length,
      limit,
      offset,
    };
  }

  async createApiKey(
    owner: OwnerScope,
    input: CreateApiKeyInput,
  ): Promise<ApiKeyRecord> {
    if (input.projectId && !(await this.getProject(owner, input.projectId))) {
      throw new Error("project not found for owner");
    }
    const now = new Date();
    const record: ApiKeyRecord = {
      id: randomUUID(),
      ownerId: owner.ownerId,
      projectId: input.projectId ?? null,
      label: input.label,
      keyPrefix: input.keyPrefix,
      keyHash: input.keyHash,
      scopes: input.scopes ?? ["extract:read", "extract:write"],
      lastUsedAt: null,
      expiresAt: input.expiresAt ?? null,
      revokedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    this.apiKeys.set(record.id, record);
    return { ...record };
  }

  async findApiKeysByPrefix(keyPrefix: string): Promise<ApiKeyRecord[]> {
    return [...this.apiKeys.values()]
      .filter((k) => k.keyPrefix === keyPrefix)
      .map((k) => ({ ...k }));
  }

  async revokeApiKey(
    owner: OwnerScope,
    apiKeyId: string,
  ): Promise<ApiKeyRecord | null> {
    const k = this.apiKeys.get(apiKeyId);
    if (!k || k.ownerId !== owner.ownerId) return null;
    k.revokedAt ??= new Date();
    k.updatedAt = new Date();
    return { ...k };
  }

  async touchApiKey(apiKeyId: string): Promise<void> {
    const k = this.apiKeys.get(apiKeyId);
    if (k) k.lastUsedAt = new Date();
  }

  /* --------------------- OAuth device grant --------------------- */

  async createOAuthDeviceCode(
    input: CreateOAuthDeviceCodeInput,
  ): Promise<OAuthDeviceCodeRecord> {
    const now = new Date();
    const record: OAuthDeviceCodeRecord = {
      id: randomUUID(),
      clientId: input.clientId,
      deviceCodeHash: input.deviceCodeHash,
      userCodeHash: input.userCodeHash,
      requestedScopes: [...input.requestedScopes],
      grantedScopes: null,
      audience: input.audience,
      status: "pending",
      ownerId: null,
      projectId: null,
      approvedByApiKeyId: null,
      intervalSeconds: input.intervalSeconds,
      lastPolledAt: null,
      expiresAt: input.expiresAt,
      approvedAt: null,
      consumedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    this.oauthDeviceCodes.set(record.id, record);
    return structuredClone(record);
  }

  async findOAuthDeviceCodeByDeviceHash(
    deviceCodeHash: string,
  ): Promise<OAuthDeviceCodeRecord | null> {
    const found = [...this.oauthDeviceCodes.values()].find(
      (c) => c.deviceCodeHash === deviceCodeHash,
    );
    return found ? structuredClone(found) : null;
  }

  async findOAuthDeviceCodeByUserHash(
    userCodeHash: string,
  ): Promise<OAuthDeviceCodeRecord | null> {
    const found = [...this.oauthDeviceCodes.values()].find(
      (c) => c.userCodeHash === userCodeHash,
    );
    return found ? structuredClone(found) : null;
  }

  async touchOAuthDeviceCodePoll(id: string, at: Date): Promise<void> {
    const c = this.oauthDeviceCodes.get(id);
    if (c) {
      c.lastPolledAt = at;
      c.updatedAt = at;
    }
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
    const c = this.oauthDeviceCodes.get(id);
    if (!c || c.status !== "pending" || c.expiresAt <= decision.now)
      return null;
    c.status = decision.status;
    c.ownerId = decision.ownerId;
    c.projectId = decision.projectId;
    c.approvedByApiKeyId = decision.approvedByApiKeyId;
    c.grantedScopes = [...decision.grantedScopes];
    c.approvedAt = decision.status === "approved" ? decision.now : null;
    c.updatedAt = decision.now;
    return structuredClone(c);
  }

  async claimOAuthDeviceCode(
    id: string,
    now: Date,
  ): Promise<OAuthDeviceCodeRecord | null> {
    const c = this.oauthDeviceCodes.get(id);
    if (!c || c.status !== "approved" || c.expiresAt <= now) return null;
    c.status = "consumed";
    c.consumedAt = now;
    c.updatedAt = now;
    return structuredClone(c);
  }

  async createOAuthToken(
    input: CreateOAuthTokenInput,
  ): Promise<OAuthTokenRecord> {
    const now = new Date();
    const record: OAuthTokenRecord = {
      id: randomUUID(),
      kind: input.kind,
      tokenHash: input.tokenHash,
      familyId: input.familyId,
      ownerId: input.ownerId,
      projectId: input.projectId ?? null,
      clientId: input.clientId,
      scopes: [...input.scopes],
      audience: input.audience,
      expiresAt: input.expiresAt,
      revokedAt: null,
      replacedById: null,
      lastUsedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    this.oauthTokens.set(record.id, record);
    return structuredClone(record);
  }

  async findOAuthTokenByHash(
    tokenHash: string,
  ): Promise<OAuthTokenRecord | null> {
    const found = [...this.oauthTokens.values()].find(
      (t) => t.tokenHash === tokenHash,
    );
    return found ? structuredClone(found) : null;
  }

  async touchOAuthToken(id: string, at: Date): Promise<void> {
    const t = this.oauthTokens.get(id);
    if (t) {
      t.lastUsedAt = at;
      t.updatedAt = at;
    }
  }

  async revokeOAuthToken(id: string, at: Date): Promise<void> {
    const t = this.oauthTokens.get(id);
    if (t) {
      t.revokedAt ??= at;
      t.updatedAt = at;
    }
  }

  async revokeOAuthTokenFamily(familyId: string, at: Date): Promise<void> {
    for (const t of this.oauthTokens.values()) {
      if (t.familyId === familyId) {
        t.revokedAt ??= at;
        t.updatedAt = at;
      }
    }
  }

  async retireOAuthRefreshToken(
    id: string,
    replacedById: string,
    now: Date,
  ): Promise<boolean> {
    const t = this.oauthTokens.get(id);
    if (!t || t.revokedAt || t.expiresAt <= now) return false;
    t.revokedAt = now;
    t.replacedById = replacedById;
    t.updatedAt = now;
    return true;
  }

  async createJob(
    owner: OwnerScope,
    input: CreateJobInput,
  ): Promise<JobRecord> {
    const projectId = input.projectId ?? owner.projectId ?? null;
    if (projectId && !(await this.getProject(owner, projectId))) {
      throw new Error("project not found for owner");
    }
    const now = new Date();
    const record: JobRecord = {
      id: randomUUID(),
      ownerId: owner.ownerId,
      projectId,
      targetUrl: input.targetUrl,
      normalizedOrigin: input.normalizedOrigin,
      status: "queued",
      options: input.options ?? {},
      progress: {},
      warnings: [],
      result: null,
      errorCode: null,
      errorMessage: null,
      cancelRequestedAt: null,
      attemptCount: 0,
      startedAt: null,
      completedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    this.jobs.set(record.id, record);
    return structuredClone(record);
  }

  async getJob(owner: OwnerScope, jobId: string): Promise<JobRecord | null> {
    const job = this.ownedJob(owner, jobId);
    return job ? structuredClone(job) : null;
  }

  async listJobs(
    owner: OwnerScope,
    filter: { status?: JobStatus } & Pagination = {},
  ): Promise<Page<JobRecord>> {
    const { limit, offset } = normalizePagination(filter);
    const all = [...this.jobs.values()]
      .filter((j) => j.ownerId === owner.ownerId)
      .filter((j) => !owner.projectId || j.projectId === owner.projectId)
      .filter((j) => !filter.status || j.status === filter.status)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    return {
      items: all.slice(offset, offset + limit).map((j) => structuredClone(j)),
      total: all.length,
      limit,
      offset,
    };
  }

  async updateJobStatus(
    owner: OwnerScope,
    jobId: string,
    input: UpdateJobStatusInput,
  ): Promise<JobRecord | null> {
    const job = this.ownedJob(owner, jobId);
    if (!job) return null;
    job.status = input.status;
    if (input.progress !== undefined) job.progress = input.progress;
    if (input.warnings !== undefined) job.warnings = input.warnings;
    if (input.result !== undefined) job.result = input.result;
    if (input.error !== undefined) {
      job.errorCode = input.error?.code ?? null;
      job.errorMessage = input.error?.message ?? null;
    }
    if (input.attemptCount !== undefined) job.attemptCount = input.attemptCount;
    if (input.startedAt !== undefined) job.startedAt = input.startedAt;
    if (input.completedAt !== undefined) job.completedAt = input.completedAt;
    job.updatedAt = new Date();
    return structuredClone(job);
  }

  async requestCancel(
    owner: OwnerScope,
    jobId: string,
  ): Promise<JobRecord | null> {
    const job = this.ownedJob(owner, jobId);
    if (!job) return null;
    if (job.status === "queued" || job.status === "running") {
      job.cancelRequestedAt ??= new Date();
      if (job.status === "queued") {
        job.status = "cancelled";
        job.completedAt ??= new Date();
      }
      job.updatedAt = new Date();
    }
    return structuredClone(job);
  }

  async isCancelRequested(owner: OwnerScope, jobId: string): Promise<boolean> {
    const job = this.jobs.get(jobId);
    if (!job || job.ownerId !== owner.ownerId) return true;
    return job.cancelRequestedAt !== null || job.status === "cancelled";
  }

  async deleteJobResults(owner: OwnerScope, jobId: string): Promise<void> {
    for (const map of [
      this.designTokens,
      this.components,
      this.layoutRegions,
      this.responsive,
    ]) {
      for (const [id, row] of map) {
        if (row.jobId === jobId && row.ownerId === owner.ownerId) {
          map.delete(id);
        }
      }
    }
    for (const [id, e] of this.exports) {
      if (e.jobId === jobId && e.ownerId === owner.ownerId) {
        this.exports.delete(id);
      }
    }
    for (const [id, a] of this.assets) {
      if (a.jobId === jobId && a.ownerId === owner.ownerId) {
        this.assets.delete(id);
      }
    }
    for (const [id, p] of this.pages) {
      if (p.jobId === jobId && p.ownerId === owner.ownerId) {
        this.pages.delete(id);
      }
    }
  }

  async insertPage(
    owner: OwnerScope,
    jobId: string,
    input: InsertPageInput,
  ): Promise<PageRecord | null> {
    if (!this.ownedJob({ ownerId: owner.ownerId }, jobId)) return null;
    const record: PageRecord = {
      id: randomUUID(),
      ownerId: owner.ownerId,
      jobId,
      url: input.url,
      title: input.title ?? null,
      status: input.status ?? "visited",
      depth: input.depth ?? 0,
      skipReason: input.skipReason ?? null,
      statusCode: input.statusCode ?? null,
      viewport: input.viewport ?? null,
      screenshotAssetId: input.screenshotAssetId ?? null,
      metadata: input.metadata ?? {},
      createdAt: new Date(),
    };
    this.pages.set(record.id, record);
    return { ...record };
  }

  async listPages(owner: OwnerScope, jobId: string): Promise<PageRecord[]> {
    return [...this.pages.values()]
      .filter((p) => p.ownerId === owner.ownerId && p.jobId === jobId)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .map((p) => ({ ...p }));
  }

  async updatePageScreenshot(
    owner: OwnerScope,
    pageId: string,
    screenshotAssetId: string,
  ): Promise<PageRecord | null> {
    const page = this.pages.get(pageId);
    const asset = this.assets.get(screenshotAssetId);
    if (!page || page.ownerId !== owner.ownerId) return null;
    if (
      !asset ||
      asset.ownerId !== owner.ownerId ||
      asset.jobId !== page.jobId
    ) {
      return null;
    }
    page.screenshotAssetId = screenshotAssetId;
    return { ...page };
  }

  async insertAsset(
    owner: OwnerScope,
    jobId: string,
    input: InsertAssetInput,
  ): Promise<AssetRecord | null> {
    if (!this.ownedJob({ ownerId: owner.ownerId }, jobId)) return null;
    if (input.pageId) {
      const page = this.pages.get(input.pageId);
      if (!page || page.ownerId !== owner.ownerId || page.jobId !== jobId) {
        return null;
      }
    }
    if (input.sha256) {
      const existing = [...this.assets.values()].find(
        (a) =>
          a.ownerId === owner.ownerId &&
          a.jobId === jobId &&
          a.sha256 === input.sha256,
      );
      if (existing) return { ...existing };
    }
    const record: AssetRecord = {
      id: randomUUID(),
      ownerId: owner.ownerId,
      jobId,
      pageId: input.pageId ?? null,
      sourceUrl: input.sourceUrl,
      finalUrl: input.finalUrl ?? null,
      assetType: input.assetType,
      mimeType: input.mimeType ?? null,
      extension: input.extension ?? null,
      byteSize: input.byteSize ?? null,
      sha256: input.sha256 ?? null,
      storageKey: input.storageKey ?? null,
      width: input.width ?? null,
      height: input.height ?? null,
      altText: input.altText ?? null,
      sourceContext: input.sourceContext ?? {},
      createdAt: new Date(),
    };
    this.assets.set(record.id, record);
    return { ...record };
  }

  async listAssets(
    owner: OwnerScope,
    jobId: string,
    filter: { assetType?: StoredAssetType } & Pagination = {},
  ): Promise<Page<AssetRecord>> {
    const { limit, offset } = normalizePagination(filter);
    const all = [...this.assets.values()]
      .filter((a) => a.ownerId === owner.ownerId && a.jobId === jobId)
      .filter((a) => !filter.assetType || a.assetType === filter.assetType)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    return {
      items: all.slice(offset, offset + limit).map((a) => ({ ...a })),
      total: all.length,
      limit,
      offset,
    };
  }

  async getAsset(
    owner: OwnerScope,
    assetId: string,
  ): Promise<AssetRecord | null> {
    const a = this.assets.get(assetId);
    return a && a.ownerId === owner.ownerId ? { ...a } : null;
  }

  async createExport(
    owner: OwnerScope,
    jobId: string,
    input: CreateExportInput,
  ): Promise<ExportRecord | null> {
    if (!this.ownedJob({ ownerId: owner.ownerId }, jobId)) return null;
    const now = new Date();
    const record: ExportRecord = {
      id: randomUUID(),
      ownerId: owner.ownerId,
      jobId,
      format: input.format,
      status: "queued",
      storageKey: null,
      byteSize: null,
      sha256: null,
      errorCode: null,
      errorMessage: null,
      expiresAt: input.expiresAt ?? null,
      completedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    this.exports.set(record.id, record);
    return { ...record };
  }

  async getExport(
    owner: OwnerScope,
    exportId: string,
  ): Promise<ExportRecord | null> {
    const e = this.exports.get(exportId);
    return e && e.ownerId === owner.ownerId ? { ...e } : null;
  }

  async listExports(owner: OwnerScope, jobId: string): Promise<ExportRecord[]> {
    return [...this.exports.values()]
      .filter((e) => e.ownerId === owner.ownerId && e.jobId === jobId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .map((e) => ({ ...e }));
  }

  async updateExport(
    owner: OwnerScope,
    exportId: string,
    input: UpdateExportInput,
  ): Promise<ExportRecord | null> {
    const e = this.exports.get(exportId);
    if (!e || e.ownerId !== owner.ownerId) return null;
    e.status = input.status;
    if (input.storageKey !== undefined) e.storageKey = input.storageKey;
    if (input.byteSize !== undefined) e.byteSize = input.byteSize;
    if (input.sha256 !== undefined) e.sha256 = input.sha256;
    if (input.error !== undefined) {
      e.errorCode = input.error?.code ?? null;
      e.errorMessage = input.error?.message ?? null;
    }
    if (input.expiresAt !== undefined) e.expiresAt = input.expiresAt;
    if (input.completedAt !== undefined) e.completedAt = input.completedAt;
    e.updatedAt = new Date();
    return { ...e };
  }
  async replaceDesignAnalysis(
    owner: OwnerScope,
    jobId: string,
    design: DesignAnalysis,
    pageIdByUrl: Map<string, string> = new Map(),
  ): Promise<boolean> {
    if (!this.ownedJob({ ownerId: owner.ownerId }, jobId)) return false;
    for (const map of [
      this.designTokens,
      this.components,
      this.layoutRegions,
      this.responsive,
    ]) {
      for (const [id, row] of map) {
        if (row.jobId === jobId && row.ownerId === owner.ownerId)
          map.delete(id);
      }
    }
    const now = new Date();
    for (const token of design.tokens) {
      const record: DesignTokenRecord = {
        id: randomUUID(),
        ownerId: owner.ownerId,
        jobId,
        category: token.category,
        name: token.name,
        value: token.value,
        count: token.count,
        confidence: token.confidence,
        evidence: structuredClone(token.evidence),
        variants: token.variants ?? [],
        metadata: token.metadata ?? {},
        createdAt: now,
      };
      this.designTokens.set(record.id, record);
    }
    for (const component of design.components) {
      const first = component.examples[0];
      const record: ComponentRecord = {
        id: randomUUID(),
        ownerId: owner.ownerId,
        jobId,
        pageId: first ? (pageIdByUrl.get(first.pageUrl) ?? null) : null,
        type: component.type,
        name: component.name,
        selector: first?.selector ?? null,
        viewport: first?.viewport ?? null,
        boundingBox: first?.boundingBox ?? null,
        computedStyles: { ...component.computedStyles },
        inferred: true,
        label: "inferred visual pattern",
        count: component.count,
        examples: structuredClone(component.examples),
        confidence: component.confidence,
        evidence: structuredClone(component.evidence),
        createdAt: now,
      };
      this.components.set(record.id, record);
    }
    for (const region of design.layoutRegions) {
      const record: LayoutRegionRecord = {
        id: randomUUID(),
        ownerId: owner.ownerId,
        jobId,
        pageId: pageIdByUrl.get(region.pageUrl) ?? null,
        pageUrl: region.pageUrl,
        type: region.type,
        viewport: region.viewport,
        selector: region.selector,
        boundingBox: { ...region.boundingBox },
        layout: { ...region.layout },
        confidence: region.confidence,
        evidence: structuredClone(region.evidence),
        createdAt: now,
      };
      this.layoutRegions.set(record.id, record);
    }
    for (const entry of design.responsive) {
      const record: ResponsiveAnalysisRecord = {
        id: randomUUID(),
        ownerId: owner.ownerId,
        jobId,
        pageUrl: entry.pageUrl,
        changes: structuredClone(entry.changes),
        createdAt: now,
      };
      this.responsive.set(record.id, record);
    }
    return true;
  }

  async listDesignTokens(
    owner: OwnerScope,
    jobId: string,
    filter: { category?: string } & Pagination = {},
  ): Promise<Page<DesignTokenRecord>> {
    const { limit, offset } = normalizePagination(filter);
    const all = [...this.designTokens.values()]
      .filter((t) => t.ownerId === owner.ownerId && t.jobId === jobId)
      .filter((t) => !filter.category || t.category === filter.category);
    return {
      items: all.slice(offset, offset + limit).map((t) => structuredClone(t)),
      total: all.length,
      limit,
      offset,
    };
  }

  async listComponents(
    owner: OwnerScope,
    jobId: string,
    filter: { type?: string } & Pagination = {},
  ): Promise<Page<ComponentRecord>> {
    const { limit, offset } = normalizePagination(filter);
    const all = [...this.components.values()]
      .filter((c) => c.ownerId === owner.ownerId && c.jobId === jobId)
      .filter((c) => !filter.type || c.type === filter.type)
      .sort((x, y) => y.count - x.count);
    return {
      items: all.slice(offset, offset + limit).map((c) => structuredClone(c)),
      total: all.length,
      limit,
      offset,
    };
  }

  async listLayoutRegions(
    owner: OwnerScope,
    jobId: string,
    filter: { type?: string; viewport?: string } & Pagination = {},
  ): Promise<Page<LayoutRegionRecord>> {
    const { limit, offset } = normalizePagination(filter);
    const all = [...this.layoutRegions.values()]
      .filter((r) => r.ownerId === owner.ownerId && r.jobId === jobId)
      .filter((r) => !filter.type || r.type === filter.type)
      .filter((r) => !filter.viewport || r.viewport === filter.viewport);
    return {
      items: all.slice(offset, offset + limit).map((r) => structuredClone(r)),
      total: all.length,
      limit,
      offset,
    };
  }

  async listResponsiveAnalyses(
    owner: OwnerScope,
    jobId: string,
  ): Promise<ResponsiveAnalysisRecord[]> {
    return [...this.responsive.values()]
      .filter((r) => r.ownerId === owner.ownerId && r.jobId === jobId)
      .map((r) => structuredClone(r));
  }

  /* ------------- signed downloads + retention sweeper (v1.1.0) ------------- */

  async getExportById(exportId: string): Promise<ExportRecord | null> {
    const e = this.exports.get(exportId);
    return e ? structuredClone(e) : null;
  }

  async getAssetById(assetId: string): Promise<AssetRecord | null> {
    const a = this.assets.get(assetId);
    return a ? structuredClone(a) : null;
  }

  private expiredExports(now: Date): ExportRecord[] {
    return [...this.exports.values()]
      .filter(
        (e) =>
          e.expiresAt !== null &&
          e.expiresAt < now &&
          e.status !== "queued" &&
          e.status !== "running",
      )
      .sort(
        (a, b) =>
          (a.expiresAt as Date).getTime() - (b.expiresAt as Date).getTime(),
      );
  }

  async listExpiredExports(now: Date, limit: number): Promise<ExportRecord[]> {
    return this.expiredExports(now)
      .slice(0, limit)
      .map((e) => structuredClone(e));
  }

  async deleteExpiredExports(ids: string[], now: Date): Promise<number> {
    const eligible = new Set(this.expiredExports(now).map((e) => e.id));
    let deleted = 0;
    for (const id of ids) {
      if (eligible.has(id) && this.exports.delete(id)) deleted++;
    }
    return deleted;
  }

  private retentionJobs(cutoff: Date): JobRecord[] {
    const terminal = new Set(["completed", "failed", "cancelled"]);
    return [...this.jobs.values()]
      .filter(
        (j) =>
          terminal.has(j.status) && (j.completedAt ?? j.updatedAt) < cutoff,
      )
      .sort(
        (a, b) =>
          (a.completedAt ?? a.updatedAt).getTime() -
          (b.completedAt ?? b.updatedAt).getTime(),
      );
  }

  async listRetentionJobs(cutoff: Date, limit: number): Promise<JobRecord[]> {
    return this.retentionJobs(cutoff)
      .slice(0, limit)
      .map((j) => structuredClone(j));
  }

  async deleteRetentionJobs(ids: string[], cutoff: Date): Promise<number> {
    const eligible = new Map(this.retentionJobs(cutoff).map((j) => [j.id, j]));
    let deleted = 0;
    for (const id of ids) {
      const job = eligible.get(id);
      if (!job) continue;
      // Cascade like the FKs: results first, then the job row.
      await this.deleteJobResults({ ownerId: job.ownerId }, id);
      if (this.jobs.delete(id)) deleted++;
    }
    return deleted;
  }

  async deleteExpiredOAuth(
    cutoff: Date,
    limit: number,
  ): Promise<{ deviceCodes: number; tokens: number }> {
    let deviceCodes = 0;
    for (const [id, c] of this.oauthDeviceCodes) {
      if (deviceCodes >= limit) break;
      if (c.expiresAt < cutoff && this.oauthDeviceCodes.delete(id)) {
        deviceCodes++;
      }
    }
    let tokens = 0;
    for (const [id, t] of this.oauthTokens) {
      if (tokens >= limit) break;
      if (t.expiresAt < cutoff && this.oauthTokens.delete(id)) tokens++;
    }
    return { deviceCodes, tokens };
  }

  async countExpiredOAuth(
    cutoff: Date,
    limit: number,
  ): Promise<{ deviceCodes: number; tokens: number }> {
    const count = <T extends { expiresAt: Date }>(rows: Iterable<T>) =>
      Math.min(limit, [...rows].filter((r) => r.expiresAt < cutoff).length);
    return {
      deviceCodes: count(this.oauthDeviceCodes.values()),
      tokens: count(this.oauthTokens.values()),
    };
  }

  async withSweepLock<T>(fn: () => Promise<T>): Promise<T | null> {
    if (this.sweepLockHeld) return null;
    this.sweepLockHeld = true;
    try {
      return await fn();
    } finally {
      this.sweepLockHeld = false;
    }
  }
}
