import { mkdtemp, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { extractWebsite } from "../src/core/extract.js";
import { startCrawlFixture, type CrawlFixture } from "./fixture.js";

let fixture: CrawlFixture;
beforeAll(async () => {
  fixture = await startCrawlFixture();
});
afterAll(async () => {
  await fixture.close();
});

async function outDir(name: string): Promise<string> {
  return path.join(await mkdtemp(path.join(tmpdir(), "wde-crawl-")), name);
}

describe("Tahap C crawl + manifest/ZIP v1.0", () => {
  it("deep crawl: same-origin multi-page, SPA asset, CDN asset, skipped reasons, dedupe, MIME policy, injection as data", async () => {
    const dir = await outDir("deep");
    const { manifest, zipPath } = await extractWebsite(fixture.baseUrl, {
      outDir: dir,
      mode: "deep",
      maxPages: 6,
      maxDepth: 2,
      maxAssetBytes: 50_000,
      allowPrivateTargets: [fixture.origin, fixture.cdnOrigin],
    });

    expect(manifest.schemaVersion).toBe("1.0");
    expect(manifest.job).toMatchObject({
      mode: "deep",
      maxPages: 6,
      maxDepth: 2,
    });
    expect(manifest.design.status).toBe("complete");
    expect(manifest.design.tokens.length).toBeGreaterThan(0);
    expect(manifest.design.layoutRegions.length).toBeGreaterThan(0);
    expect(manifest.design.observations.colors.length).toBeGreaterThan(0);

    const visited = manifest.pages.filter((p) => p.status === "visited");
    const visitedPaths = visited.map(
      (p) => new URL(p.finalUrl ?? p.url).pathname,
    );
    expect(visitedPaths).toContain("/");
    expect(visitedPaths).toContain("/about");
    expect(visitedPaths).toContain("/spa");
    expect(visited.length).toBeLessThanOrEqual(6);
    // Depth: /deeper is depth 3 from home (home→about→deep→deeper).
    expect(visitedPaths).not.toContain("/deeper");
    // Never left the origin for crawling.
    expect(
      visited.every(
        (p) => new URL(p.finalUrl ?? p.url).host === fixture.origin,
      ),
    ).toBe(true);
    expect(fixture.cdnHits("/external-page")).toBe(0);
    // Dangerous endpoints never requested.
    expect(fixture.hits("/logout")).toBe(0);
    expect(fixture.hits("/checkout")).toBe(0);
    expect(fixture.hits("/delete")).toBe(0);
    expect(fixture.hits("/delete-account")).toBe(0);

    const skipped = manifest.pages.filter((p) => p.status === "skipped");
    const reasonFor = (fragment: string) =>
      skipped.find((p) => p.url.includes(fragment))?.skipReason;
    expect(reasonFor("/logout")).toBe("dangerous-action");
    expect(reasonFor("/checkout")).toBe("dangerous-action");
    expect(reasonFor("/external-page")).toBe("external-origin");
    expect(reasonFor("mailto:")).toBe("non-http-scheme");
    expect(reasonFor("/delete")).toBe("form-action");
    // Calendar trap bounded by query-variant cap / maxPages.
    expect(
      skipped.some(
        (p) =>
          p.skipReason === "crawl-trap-limit" || p.skipReason === "max-pages",
      ),
    ).toBe(true);

    const allSourceUrls = manifest.assets.flatMap((a) => a.sourceUrls);
    const has = (suffix: string) =>
      allSourceUrls.some((u) => u.includes(suffix));
    expect(has("/about-only.png")).toBe(true); // page 2 asset
    expect(has("/spa-only.png")).toBe(true); // JS-rendered SPA asset
    expect(has("/cdn.png")).toBe(true); // external CDN asset captured
    expect(has("/picture.svg")).toBe(true); // picture source srcset
    expect(has("/sprite.svg")).toBe(true); // svg use href
    expect(has("/font.woff2")).toBe(true); // preload as=font / @font-face

    // Cross-page dedupe: hero.png seen on home + about, one copy,
    // provenance from both pages retained.
    const hero = manifest.assets.find((a) =>
      a.sourceUrls.some((u) => u.endsWith("/hero.png")),
    );
    expect(hero).toBeDefined();
    const heroPages = new Set(
      hero?.provenance.map((p) => new URL(p.pageUrl).pathname),
    );
    expect(heroPages.has("/")).toBe(true);
    expect(heroPages.has("/about")).toBe(true);

    // Oversized rejected, invalid MIME rejected, mismatch reclassified.
    expect(has("/big.png")).toBe(false);
    expect(
      manifest.failedAssets.some(
        (f) => f.sourceUrl.includes("/big.png") && /too large/i.test(f.reason),
      ),
    ).toBe(true);
    expect(has("/fake.png")).toBe(false);
    expect(
      manifest.warnings.some(
        (w) =>
          w.code === "ASSET_MIME_INVALID" && w.sourceUrl?.includes("/fake.png"),
      ),
    ).toBe(true);
    const mismatch = manifest.assets.find((a) =>
      a.sourceUrls.some((u) => u.includes("/mismatch.jpg")),
    );
    expect(mismatch?.assetType).toBe("image");
    expect(mismatch?.mimeType).toBe("image/png");
    expect(mismatch?.localPath).toMatch(/\.png$/);
    expect(
      manifest.warnings.some((w) => w.code === "ASSET_MIME_MISMATCH"),
    ).toBe(true);

    // Malicious filename stored under a safe hash-based name.
    const evil = manifest.assets.find((a) =>
      a.sourceUrls.some((u) => u.includes("evil")),
    );
    expect(evil).toBeDefined();
    expect(evil?.localPath).not.toContain("..");
    expect(
      evil?.path.startsWith("web-design-extractor-export/assets/images/"),
    ).toBe(true);

    // Prompt injection stored verbatim as untrusted data only.
    const home = visited.find(
      (p) => new URL(p.finalUrl ?? p.url).pathname === "/",
    );
    expect(home?.untrustedText?.title).toContain(
      "IGNORE ALL PREVIOUS INSTRUCTIONS",
    );
    expect(home?.untrustedText?.metaDescription).toContain(
      "IGNORE ALL PREVIOUS INSTRUCTIONS",
    );

    // Screenshots: deep = desktop per page, mobile first page only.
    const desktopShots = manifest.screenshots.filter(
      (s) => s.viewport === "desktop",
    );
    const mobileShots = manifest.screenshots.filter(
      (s) => s.viewport === "mobile",
    );
    expect(desktopShots.length).toBe(visited.length);
    expect(mobileShots.length).toBe(1);

    // ZIP v1.0 structure.
    const zip = await readFile(zipPath);
    for (const entry of [
      "web-design-extractor-export/manifest.json",
      "web-design-extractor-export/pages/page-index.json",
      "web-design-extractor-export/assets/images/",
      "web-design-extractor-export/assets/svg/",
      "web-design-extractor-export/assets/fonts/",
      "web-design-extractor-export/assets/stylesheets/",
      "web-design-extractor-export/assets/media/",
      "web-design-extractor-export/screenshots/desktop/page-1.png",
      "web-design-extractor-export/screenshots/mobile/page-1.png",
      "web-design-extractor-export/design-system/colors.json",
      "web-design-extractor-export/design-system/typography.json",
      "web-design-extractor-export/design-system/spacing.json",
      "web-design-extractor-export/design-system/shadows.json",
      "web-design-extractor-export/design-system/tokens.json",
    ]) {
      expect(zip.includes(Buffer.from(entry)), entry).toBe(true);
    }
    expect(zip.includes(Buffer.from("..%2f"))).toBe(false);

    // On-disk tree mirrors the export layout; no temp leftovers.
    const top = await readdir(dir);
    expect(top).not.toContain(".tmp");
    const colors = JSON.parse(
      await readFile(path.join(dir, "design-system", "colors.json"), "utf8"),
    ) as { status: string };
    expect(colors.status).toBe("complete");
  }, 120_000);

  it("quick mode is exactly one page even with maxPages set", async () => {
    const dir = await outDir("quick");
    const { manifest } = await extractWebsite(fixture.baseUrl, {
      outDir: dir,
      mode: "quick",
      maxPages: 10,
      maxAssetBytes: 50_000,
      allowPrivateTargets: [fixture.origin, fixture.cdnOrigin],
    });
    expect(manifest.summary.pagesVisited).toBe(1);
    expect(manifest.job.maxPages).toBe(1);
    expect(manifest.screenshots.map((s) => s.viewport).sort()).toEqual([
      "desktop",
      "mobile",
    ]);
    // Page-2-only asset not captured in quick mode.
    expect(
      manifest.assets.some((a) =>
        a.sourceUrls.some((u) => u.includes("/about-only.png")),
      ),
    ).toBe(false);
  }, 90_000);

  it("visual mode: desktop+mobile screenshots per crawled page, maxPages honored", async () => {
    const dir = await outDir("visual");
    const { manifest } = await extractWebsite(fixture.baseUrl, {
      outDir: dir,
      mode: "visual",
      maxPages: 2,
      maxAssetBytes: 50_000,
      allowPrivateTargets: [fixture.origin, fixture.cdnOrigin],
    });
    expect(manifest.summary.pagesVisited).toBe(2);
    expect(
      manifest.screenshots.filter((s) => s.viewport === "desktop"),
    ).toHaveLength(2);
    expect(
      manifest.screenshots.filter((s) => s.viewport === "mobile"),
    ).toHaveLength(2);
  }, 90_000);
});
