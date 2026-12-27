import type { ExtractionManifest } from "../../src/core/types.js";

/** Minimal valid manifest schemaVersion "1.0" for processor/queue tests. */
export function fakeManifest(
  overrides: Partial<ExtractionManifest> = {},
): ExtractionManifest {
  const now = new Date().toISOString();
  return {
    schemaVersion: "1.0",
    tool: "web-design-extractor",
    job: {
      id: "00000000-0000-4000-8000-000000000001",
      targetUrl: "https://example.com/",
      finalUrl: "https://example.com/",
      mode: "visual",
      maxPages: 5,
      maxDepth: 2,
      startedAt: now,
      completedAt: now,
    },
    pages: [
      {
        url: "https://example.com/",
        finalUrl: "https://example.com/",
        title: "Example",
        status: "visited",
        depth: 0,
        statusCode: 200,
      },
      {
        url: "https://example.com/logout",
        status: "skipped",
        depth: 1,
        skipReason: "dangerous-action",
        discoveredFrom: "https://example.com/",
      },
    ],
    assets: [
      {
        sourceUrls: ["https://example.com/a.png"],
        assetType: "image",
        type: "image",
        mimeType: "image/png",
        detectedMimeType: "image/png",
        sha256: "a".repeat(64),
        sizeBytes: 10,
        localPath: "assets/images/aaaa-a.png",
        path: "web-design-extractor-export/assets/images/aaaa-a.png",
        discoveredVia: ["dom"],
        provenance: [
          { pageUrl: "https://example.com/", method: "dom", selector: "img" },
        ],
      },
    ],
    screenshots: [],
    design: {
      status: "complete",
      mode: "visual",
      tokens: [],
      components: [],
      layoutRegions: [],
      responsive: [],
      observations: { kind: "raw-frequency", colors: [], fonts: [], raw: [] },
      summary: {
        tokens: 0,
        components: 0,
        layoutRegions: 0,
        responsiveChanges: 0,
        pagesAnalyzed: 1,
        viewportsAnalyzed: ["desktop", "mobile"],
      },
    },
    warnings: [
      {
        code: "ASSET_DOWNLOAD_FAILED",
        message: "HTTP 404",
        sourceUrl: "https://example.com/missing.png",
      },
      {
        code: "REQUESTS_BLOCKED_BY_POLICY",
        message: "2 request(s) were blocked by the network policy.",
      },
    ],
    extractedAt: now,
    requestedUrl: "https://example.com/",
    finalUrl: "https://example.com/",
    title: "Example",
    allowPrivateTargets: false,
    summary: {
      pagesVisited: 1,
      pagesSkipped: 1,
      assetsDownloaded: 1,
      assetsFailed: 1,
      totalAssetBytes: 10,
      byType: { image: 1 },
      blockedRequests: 2,
    },
    failedAssets: [
      { sourceUrl: "https://example.com/missing.png", reason: "HTTP 404" },
    ],
    designHints: { colors: [], fonts: [] },
    blockedRequests: ["https://blocked.example/x"],
    ...overrides,
  };
}
