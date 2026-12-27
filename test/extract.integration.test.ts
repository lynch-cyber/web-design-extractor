import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { extractWebsite } from "../src/core/extract.js";
import { TargetBlockedError } from "../src/security/url-policy.js";
import { startFixture, type Fixture } from "./fixture.js";

let fixture: Fixture;
beforeAll(async () => {
  fixture = await startFixture();
});
afterAll(async () => {
  await fixture.close();
});

describe("extractWebsite against local fixture", () => {
  it("captures lazy/CSS/font/inline-svg/srcset assets, dedupes, writes manifest+ZIP+screenshots, blocks redirect to private", async () => {
    const outDir = path.join(
      await mkdtemp(path.join(tmpdir(), "wde-test-")),
      "extraction",
    );
    const { manifest, zipPath } = await extractWebsite(fixture.baseUrl, {
      outDir,
      // Only the fixture origin is allowlisted; the redirect target
      // (different loopback port) must stay blocked.
      allowPrivateTargets: [fixture.origin],
    });

    const allSourceUrls = manifest.assets.flatMap((a) => a.sourceUrls);
    const has = (suffix: string) =>
      allSourceUrls.some((u) => u.endsWith(suffix));

    expect(manifest.title).toBe("Fixture Site");
    expect(has("/hero.png")).toBe(true);
    expect(has("/lazy.png")).toBe(true); // lazy, below the fold -> scroll worked
    expect(has("/style.css")).toBe(true);
    expect(has("/bg.svg")).toBe(true); // CSS background via stylesheet parsing
    expect(has("/font.woff2")).toBe(true); // @font-face via stylesheet parsing
    expect(has("/small.svg")).toBe(true);
    expect(has("/large.svg")).toBe(true); // srcset candidate
    expect(
      manifest.assets.some((a) => a.discoveredVia.includes("inline-svg")),
    ).toBe(true);

    // Dedupe: hero.png and hero-copy.png are byte-identical.
    const hero = manifest.assets.find((a) =>
      a.sourceUrls.some((u) => u.endsWith("/hero.png")),
    );
    expect(hero).toBeDefined();
    expect(hero?.sourceUrls.some((u) => u.endsWith("/hero-copy.png"))).toBe(
      true,
    );
    expect(hero?.sha256).toMatch(/^[0-9a-f]{64}$/);

    // Types classified.
    expect(manifest.summary.byType.font).toBe(1);
    expect(manifest.summary.byType.stylesheet).toBe(1);
    expect(manifest.summary.byType.svg).toBeGreaterThanOrEqual(3);
    expect(manifest.summary.byType.image).toBeGreaterThanOrEqual(2);

    // Design hints with frequency.
    expect(manifest.designHints.colors.length).toBeGreaterThan(0);
    expect(manifest.designHints.fonts.length).toBeGreaterThan(0);

    // Redirect-to-private probe never reached the secret server.
    expect(fixture.secretHits()).toBe(0);
    expect(
      manifest.blockedRequests.some((u) => u.includes("/secret.png")) ||
        manifest.failedAssets.some((f) =>
          f.sourceUrl.includes("redirect-private"),
        ),
    ).toBe(true);

    // Files on disk: manifest, screenshots, asset files, ZIP.
    const manifestOnDisk = JSON.parse(
      await readFile(path.join(outDir, "manifest.json"), "utf8"),
    ) as typeof manifest;
    expect(manifestOnDisk.summary.assetsDownloaded).toBe(
      manifest.summary.assetsDownloaded,
    );
    for (const shot of manifest.screenshots) {
      const info = await stat(path.join(outDir, shot.localPath));
      expect(info.size).toBeGreaterThan(0);
    }
    expect(manifest.screenshots.map((s) => s.name).sort()).toEqual([
      "desktop",
      "mobile",
    ]);
    for (const asset of manifest.assets) {
      const info = await stat(path.join(outDir, asset.localPath));
      expect(info.size).toBe(asset.sizeBytes);
      expect(asset.localPath).not.toContain("..");
    }
    const zip = await readFile(zipPath);
    expect(zip.subarray(0, 2).toString()).toBe("PK");
    expect(manifest.schemaVersion).toBe("1.0");
    expect(manifest.design.tokens.length).toBeGreaterThan(0);
    expect(manifest.pages.some((pg) => pg.status === "visited")).toBe(true);
    for (const entry of [
      "web-design-extractor-export/manifest.json",
      "web-design-extractor-export/pages/page-index.json",
      "web-design-extractor-export/screenshots/desktop/page-1.png",
      "web-design-extractor-export/screenshots/mobile/page-1.png",
      "web-design-extractor-export/design-system/colors.json",
      "web-design-extractor-export/assets/images/",
      "web-design-extractor-export/assets/fonts/",
    ]) {
      expect(zip.includes(Buffer.from(entry)), entry).toBe(true);
    }
  }, 90_000);

  it("rejects private targets when allowPrivateTargets is false", async () => {
    const outDir = path.join(
      await mkdtemp(path.join(tmpdir(), "wde-test-")),
      "blocked",
    );
    await expect(extractWebsite(fixture.baseUrl, { outDir })).rejects.toThrow(
      TargetBlockedError,
    );
    await expect(
      extractWebsite("http://localhost:3000/", { outDir }),
    ).rejects.toThrow(TargetBlockedError);
    await expect(
      extractWebsite("http://169.254.169.254/latest/meta-data/", { outDir }),
    ).rejects.toThrow(TargetBlockedError);
  });
});
