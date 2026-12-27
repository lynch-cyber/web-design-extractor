import type {
  AssetRecord,
  ComponentRecord,
  DesignTokenRecord,
  ExportRecord,
  JobRecord,
  LayoutRegionRecord,
  PageRecord,
} from "../db/types.js";

/**
 * Wire serializers shared by REST (src/api/app.ts) and MCP
 * (src/mcp/tools.ts) so both surfaces return identical shapes.
 * Internal fields (storageKey, key hashes) are never exposed.
 */

/* ---------------------------- serializers ---------------------------- */

const iso = (d: Date | null) => (d ? d.toISOString() : null);

export function serializeJob(job: JobRecord) {
  const result = job.result
    ? {
        finalUrl: job.result.finalUrl ?? null,
        title: job.result.title ?? null,
        summary: job.result.summary ?? null,
        design: job.result.design ?? null,
      }
    : null;
  return {
    id: job.id,
    status: job.status,
    targetUrl: job.targetUrl,
    normalizedOrigin: job.normalizedOrigin,
    projectId: job.projectId,
    options: job.options,
    progress: job.progress,
    warnings: job.warnings,
    result,
    error: job.errorCode
      ? { code: job.errorCode, message: job.errorMessage }
      : null,
    attemptCount: job.attemptCount,
    cancelRequestedAt: iso(job.cancelRequestedAt),
    startedAt: iso(job.startedAt),
    completedAt: iso(job.completedAt),
    createdAt: iso(job.createdAt),
    updatedAt: iso(job.updatedAt),
    links: {
      self: `/v1/extractions/${job.id}`,
      pages: `/v1/extractions/${job.id}/pages`,
      assets: `/v1/extractions/${job.id}/assets`,
      screenshots: `/v1/extractions/${job.id}/screenshots`,
      design: `/v1/extractions/${job.id}/design`,
      components: `/v1/extractions/${job.id}/components`,
    },
  };
}

export function serializePage(page: PageRecord) {
  return {
    id: page.id,
    jobId: page.jobId,
    url: page.url,
    title: page.title,
    status: page.status,
    depth: page.depth,
    skipReason: page.skipReason,
    statusCode: page.statusCode,
    viewport: page.viewport,
    screenshotAssetId: page.screenshotAssetId,
    metadata: page.metadata,
    createdAt: iso(page.createdAt),
  };
}

export function serializeAsset(asset: AssetRecord) {
  // storageKey is an internal filesystem key: never exposed.
  return {
    id: asset.id,
    jobId: asset.jobId,
    pageId: asset.pageId,
    type: asset.assetType,
    sourceUrl: asset.sourceUrl,
    finalUrl: asset.finalUrl,
    mimeType: asset.mimeType,
    extension: asset.extension,
    byteSize: asset.byteSize,
    sha256: asset.sha256,
    width: asset.width,
    height: asset.height,
    altText: asset.altText,
    sourceContext: asset.sourceContext,
    createdAt: iso(asset.createdAt),
  };
}

export function serializeExport(exp: ExportRecord) {
  return {
    id: exp.id,
    jobId: exp.jobId,
    format: exp.format,
    status: exp.status,
    byteSize: exp.byteSize,
    sha256: exp.sha256,
    error: exp.errorCode
      ? { code: exp.errorCode, message: exp.errorMessage }
      : null,
    expiresAt: iso(exp.expiresAt),
    completedAt: iso(exp.completedAt),
    createdAt: iso(exp.createdAt),
    updatedAt: iso(exp.updatedAt),
    links: {
      self: `/v1/exports/${exp.id}`,
      ...(exp.status === "completed"
        ? { download: `/v1/exports/${exp.id}/download` }
        : {}),
    },
  };
}

export function serializeDesignToken(token: DesignTokenRecord) {
  return {
    id: token.id,
    jobId: token.jobId,
    category: token.category,
    name: token.name,
    value: token.value,
    count: token.count,
    confidence: token.confidence,
    evidence: token.evidence,
    variants: token.variants,
    metadata: token.metadata,
    createdAt: iso(token.createdAt),
  };
}

export function serializeComponent(component: ComponentRecord) {
  return {
    id: component.id,
    jobId: component.jobId,
    pageId: component.pageId,
    type: component.type,
    name: component.name,
    // Explicitly heuristic: never the site's source component.
    inferred: true,
    label: "inferred visual pattern",
    count: component.count,
    selector: component.selector,
    viewport: component.viewport,
    boundingBox: component.boundingBox,
    computedStyles: component.computedStyles,
    examples: component.examples,
    confidence: component.confidence,
    evidence: component.evidence,
    createdAt: iso(component.createdAt),
  };
}

export function serializeLayoutRegion(region: LayoutRegionRecord) {
  return {
    id: region.id,
    jobId: region.jobId,
    pageId: region.pageId,
    pageUrl: region.pageUrl,
    type: region.type,
    viewport: region.viewport,
    selector: region.selector,
    boundingBox: region.boundingBox,
    layout: region.layout,
    confidence: region.confidence,
    evidence: region.evidence,
    createdAt: iso(region.createdAt),
  };
}

export function pageEnvelope<T>(
  items: T[],
  page: { total: number; limit: number; offset: number },
) {
  return {
    data: items,
    pagination: { limit: page.limit, offset: page.offset, total: page.total },
  };
}
