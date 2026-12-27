export type ExtractionMode = "quick" | "deep" | "visual";
export type AssetType =
  | "image"
  | "svg"
  | "font"
  | "stylesheet"
  | "script"
  | "video"
  | "audio"
  | "other";
export type JobStatus =
  "queued" | "running" | "completed" | "failed" | "cancelled";

export interface Viewport {
  name: string;
  width: number;
  height: number;
}
export interface ExtractionOptions {
  mode: ExtractionMode;
  maxPages: number;
  maxDepth: number;
  scrollPage: boolean;
  screenshots: boolean;
  includeExternalAssets: boolean;
  crawlExternal: boolean;
  viewports: Viewport[];
  extract: string[];
}
export interface CreateExtractionInput {
  url: string;
  options?: Partial<ExtractionOptions>;
}
export interface DiscoveredAsset {
  sourceUrl: string;
  assetType: AssetType;
  mimeType?: string;
  pageUrl: string;
  sourceContext?: Record<string, unknown>;
}
export interface PageSnapshot {
  url: string;
  title: string;
  assets: DiscoveredAsset[];
  colors: string[];
  fonts: string[];
}

/* ------------------------------------------------------------------ */
/* Milestone 1 core extractor — manifest schemaVersion "1.0" (Tahap C) */
/* ------------------------------------------------------------------ */

export type DiscoverySource =
  "network" | "dom" | "css-background" | "inline-svg" | "stylesheet-url";

/** Where an asset was seen. Page content is untrusted data. */
export interface AssetProvenance {
  pageUrl: string;
  method: DiscoverySource;
  /** DOM selector descriptor when discovered in the DOM. */
  selector?: string;
  /** CSS property when discovered via computed style / stylesheet. */
  property?: string;
  /** Untrusted page text (e.g. alt) stored as data only. */
  altText?: string;
}

export interface ManifestAsset {
  /** All URLs that produced these exact bytes (dedupe by SHA-256). */
  sourceUrls: string[];
  finalUrl?: string;
  assetType: AssetType;
  /** Alias of assetType for manifest consumers. */
  type: AssetType;
  mimeType?: string;
  /** MIME from file-signature validation, when recognized. */
  detectedMimeType?: string;
  sha256: string;
  sizeBytes: number;
  /** Path relative to the extraction output folder. */
  localPath: string;
  /** Path inside the export ZIP (with the export root folder). */
  path: string;
  discoveredVia: DiscoverySource[];
  provenance: AssetProvenance[];
}

export interface FailedAsset {
  sourceUrl: string;
  reason: string;
}

export interface FrequencyEntry {
  value: string;
  count: number;
}

export interface ManifestWarning {
  code: string;
  message: string;
  sourceUrl?: string;
  pageUrl?: string;
}

export type ManifestPageStatus = "visited" | "skipped" | "failed";

export interface ManifestPage {
  url: string;
  finalUrl?: string;
  title?: string;
  status: ManifestPageStatus;
  depth: number;
  statusCode?: number;
  canonicalUrl?: string;
  discoveredFrom?: string;
  skipReason?: string;
  /**
   * Untrusted page text, stored verbatim as data with provenance.
   * It is never interpreted as instructions (prompt-injection
   * boundary, brief §11).
   */
  untrustedText?: { title?: string; metaDescription?: string };
}

export interface ManifestScreenshot {
  /** Viewport name ("desktop" | "mobile"); legacy field. */
  name: string;
  viewport: string;
  pageUrl: string;
  width: number;
  height: number;
  localPath: string;
  path: string;
  sizeBytes: number;
}

/* ------------------------------------------------------------------ */
/* Milestone 2 — visual intelligence (brief §6). Observed facts are   */
/* kept apart from heuristic inferences: every token / region /       */
/* component carries confidence + evidence, raw observations are      */
/* retained, and components are explicitly inferred visual patterns,  */
/* never the site's original framework components.                    */
/* ------------------------------------------------------------------ */

export interface DesignEvidence {
  /** Where the observation came from, e.g. "computed-style". */
  source:
    | "computed-style"
    | "stylesheet"
    | "inline-style"
    | "dom-geometry"
    | "semantic-tag"
    | "media-query"
    | "viewport-comparison";
  pageUrl: string;
  /** Sanitized selector descriptor (tag/id/class only, no page text). */
  selector?: string;
  /** CSS property the value was read from. */
  property?: string;
  viewport?: string;
  /** Extra machine-readable detail (counts, contexts, variants). */
  detail?: Record<string, unknown>;
}

export type DesignTokenCategory =
  | "color"
  | "typography"
  | "spacing"
  | "radius"
  | "shadow"
  | "breakpoint"
  | "css-variable";

export interface DesignToken {
  category: DesignTokenCategory;
  /**
   * Semantic name only when evidence supports it (e.g. "primary"
   * requires a --primary/--brand variable or equivalent evidence);
   * otherwise a neutral cluster name such as "color-3".
   */
  name: string;
  value: string;
  /** How many observations support this token. */
  count: number;
  /** 0..1, calibrated: facts near 1, weak heuristics well below. */
  confidence: number;
  evidence: DesignEvidence;
  /** Near-duplicate values folded into this cluster, when any. */
  variants?: string[];
  metadata?: Record<string, unknown>;
}

/** Raw aggregated observation, retained even when unclassified. */
export interface RawDesignObservation {
  property: string;
  value: string;
  count: number;
  context: string;
  evidence: DesignEvidence;
}

export type LayoutRegionType =
  | "header"
  | "navigation"
  | "hero"
  | "main"
  | "grid"
  | "list"
  | "cards"
  | "form"
  | "cta"
  | "footer"
  | "dialog";

export interface BoundingBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface LayoutRegion {
  type: LayoutRegionType;
  pageUrl: string;
  viewport: string;
  selector: string;
  boundingBox: BoundingBox;
  layout: {
    display: string;
    position: string;
    flexDirection?: string;
    gridTemplateColumns?: string;
    gap?: string;
  };
  confidence: number;
  evidence: DesignEvidence;
}

export type ComponentPatternType =
  "button" | "card" | "navbar" | "hero" | "form" | "footer" | "input" | "badge";

export interface ComponentPattern {
  type: ComponentPatternType;
  name: string;
  /** Always true: heuristic inference, not source components. */
  inferred: true;
  label: "inferred visual pattern";
  /** Occurrences folded into this pattern (dedupe of repeats). */
  count: number;
  examples: {
    pageUrl: string;
    viewport: string;
    selector: string;
    boundingBox: BoundingBox;
  }[];
  computedStyles: Record<string, string>;
  confidence: number;
  evidence: DesignEvidence;
}

export interface ResponsiveChange {
  kind:
    | "region-visibility"
    | "region-layout"
    | "grid-columns"
    | "navigation"
    | "component-count"
    | "typography"
    | "horizontal-overflow";
  selector?: string;
  property: string;
  desktop: string;
  mobile: string;
  confidence: number;
  evidence: DesignEvidence;
}

export interface ResponsivePageAnalysis {
  pageUrl: string;
  changes: ResponsiveChange[];
}

export interface DesignAnalysis {
  /**
   * "complete" = full analysis for the mode; "partial" = caps were
   * hit or a viewport could not be measured (see manifest warnings).
   */
  status: "complete" | "partial";
  /** Mode semantics are documented in docs/ARCHITECTURE.md. */
  mode: ExtractionMode;
  tokens: DesignToken[];
  components: ComponentPattern[];
  layoutRegions: LayoutRegion[];
  responsive: ResponsivePageAnalysis[];
  observations: {
    kind: "raw-frequency";
    colors: FrequencyEntry[];
    fonts: FrequencyEntry[];
    /** Aggregated raw observations (capped), classification or not. */
    raw: RawDesignObservation[];
  };
  summary: {
    tokens: number;
    components: number;
    layoutRegions: number;
    responsiveChanges: number;
    pagesAnalyzed: number;
    viewportsAnalyzed: string[];
  };
}

export interface ExtractionManifest {
  schemaVersion: "1.0";
  tool: "web-design-extractor";
  job: {
    id: string;
    targetUrl: string;
    finalUrl: string;
    mode: ExtractionMode;
    maxPages: number;
    maxDepth: number;
    startedAt: string;
    completedAt: string;
  };
  pages: ManifestPage[];
  assets: ManifestAsset[];
  screenshots: ManifestScreenshot[];
  design: DesignAnalysis;
  warnings: ManifestWarning[];
  /* Legacy convenience fields (pre-1.0 consumers / CLI). */
  extractedAt: string;
  requestedUrl: string;
  finalUrl: string;
  title: string;
  /** True only when private targets were explicitly allowed (tests). */
  allowPrivateTargets: boolean;
  summary: {
    pagesVisited: number;
    pagesSkipped: number;
    assetsDownloaded: number;
    assetsFailed: number;
    totalAssetBytes: number;
    byType: Partial<Record<AssetType, number>>;
    blockedRequests: number;
  };
  failedAssets: FailedAsset[];
  designHints: {
    colors: FrequencyEntry[];
    fonts: FrequencyEntry[];
  };
  blockedRequests: string[];
}

export interface ExtractOptions {
  /** Output folder; created if missing. ZIP is written next to it. */
  outDir: string;
  /** Job id recorded in manifest.job.id; generated when omitted. */
  jobId?: string;
  /**
   * Mode semantics (Tahap C):
   * - quick: exactly 1 page (maxPages ignored), desktop+mobile shots.
   * - deep: crawl up to maxPages, desktop shot per page, mobile
   *   shot for the first page only (time/bytes bound).
   * - visual: crawl up to maxPages, desktop+mobile per page.
   * Default "visual" to match the API default.
   */
  mode?: ExtractionMode;
  /** Crawl page cap (deep/visual); processor also caps by config. */
  maxPages?: number;
  /** Link depth cap from the target page. Default 2. */
  maxDepth?: number;
  /** Opt-in: follow links to other origins. Default same-origin. */
  crawlExternal?: boolean;
  /** Capture assets hosted on other origins (CDN). Default true. */
  includeExternalAssets?: boolean;
  /** DANGEROUS, tests only: allow private/loopback targets. */
  allowPrivateTargets?: boolean | string[];
  scrollPage?: boolean;
  screenshots?: boolean;
  maxAssetBytes?: number;
  maxTotalBytes?: number;
  maxAssets?: number;
  /** Overall wall-clock budget for browser + crawl + downloads. */
  timeoutMs?: number;
  userAgent?: string;
  /**
   * Cooperative cancellation (job cancel/timeout). Aborting closes the
   * browser immediately and stops the download phase; the promise
   * rejects. Optional — omitting it keeps the original behavior.
   */
  signal?: AbortSignal;
}

export interface ExtractResult {
  manifest: ExtractionManifest;
  outDir: string;
  zipPath: string;
}
