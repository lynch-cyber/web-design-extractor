import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  linkSkipReason,
  normalizeCrawlUrl,
  rawHrefSkipReason,
} from "../src/core/crawl.js";
import { sanitizeBaseName, toExportPath } from "../src/core/export-layout.js";
import { detectSignature, validateAssetBytes } from "../src/core/mime.js";
import { assertSafeEntryName, createZip } from "../src/core/zip.js";
import { buildExportZipEntries } from "../src/exports/generate.js";
import { LocalStorage, resolveStoragePath } from "../src/storage/storage.js";

describe("crawl URL normalization + link policy", () => {
  it("strips fragment, trailing slash, default port; keeps query variants", () => {
    expect(normalizeCrawlUrl("https://EXAMPLE.com:443/about/#team")).toBe(
      "https://example.com/about",
    );
    expect(normalizeCrawlUrl("http://example.com:80/a//b/?x=1&y=2")).toBe(
      "http://example.com/a/b?x=1&y=2",
    );
    expect(normalizeCrawlUrl("https://example.com/index.html")).toBe(
      "https://example.com/",
    );
    expect(normalizeCrawlUrl("/rel", "https://example.com/a/b")).toBe(
      "https://example.com/rel",
    );
    expect(normalizeCrawlUrl("mailto:a@b.c")).toBeNull();
    expect(normalizeCrawlUrl("https://user:pass@example.com/")).toBeNull();
  });

  it("skips dangerous, external, asset links; external is opt-in", () => {
    const origin = "https://example.com";
    expect(linkSkipReason("https://example.com/logout", origin)).toBe(
      "dangerous-action",
    );
    expect(linkSkipReason("https://example.com/cart/checkout", origin)).toBe(
      "dangerous-action",
    );
    expect(
      linkSkipReason("https://example.com/page?action=delete", origin),
    ).toBe("dangerous-action");
    expect(linkSkipReason("https://other.example/page", origin)).toBe(
      "external-origin",
    );
    expect(
      linkSkipReason("https://other.example/page", origin, {
        crawlExternal: true,
      }),
    ).toBeNull();
    expect(linkSkipReason("https://example.com/file.pdf", origin)).toBe(
      "asset-file",
    );
    expect(linkSkipReason("https://example.com/about", origin)).toBeNull();
    expect(rawHrefSkipReason("javascript:alert(1)")).toBe("non-http-scheme");
    expect(rawHrefSkipReason("tel:+123")).toBe("non-http-scheme");
  });
});

describe("MIME signature policy", () => {
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=",
    "base64",
  );

  it("detects common signatures", () => {
    expect(detectSignature(png)?.mimeType).toBe("image/png");
    expect(
      detectSignature(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))?.mimeType,
    ).toBe("image/jpeg");
    expect(detectSignature(Buffer.from("GIF89a...."))?.mimeType).toBe(
      "image/gif",
    );
    expect(
      detectSignature(
        Buffer.concat([
          Buffer.from("RIFF"),
          Buffer.alloc(4),
          Buffer.from("WEBP"),
        ]),
      )?.mimeType,
    ).toBe("image/webp");
    expect(
      detectSignature(
        Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'),
      )?.assetType,
    ).toBe("svg");
    expect(detectSignature(Buffer.from("wOF2...."))?.mimeType).toBe(
      "font/woff2",
    );
    expect(detectSignature(Buffer.from("wOFF...."))?.mimeType).toBe(
      "font/woff",
    );
  });

  it("signature wins over declared type (reclassify + mismatch)", () => {
    const verdict = validateAssetBytes(png, "image", "image/jpeg");
    expect(verdict).toMatchObject({
      ok: true,
      assetType: "image",
      mimeType: "image/png",
      mismatch: true,
    });
  });

  it("rejects HTML as image, fake svg/font, binary css", () => {
    expect(
      validateAssetBytes(
        Buffer.from("<!doctype html><html></html>"),
        "image",
        "image/png",
      ).ok,
    ).toBe(false);
    expect(
      validateAssetBytes(Buffer.from("not svg"), "svg", "image/svg+xml").ok,
    ).toBe(false);
    expect(
      validateAssetBytes(Buffer.from("not font"), "font", "font/woff2").ok,
    ).toBe(false);
    expect(
      validateAssetBytes(Buffer.from([0, 1, 2, 0, 3]), "stylesheet", "text/css")
        .ok,
    ).toBe(false);
    expect(
      validateAssetBytes(
        Buffer.from("body{color:red}"),
        "stylesheet",
        "text/css",
      ),
    ).toMatchObject({ ok: true, assetType: "stylesheet" });
  });
});

describe("storage streaming + traversal safety", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "wde-storage-test-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("streams, hashes, enforces cap and deletes partials", async () => {
    const storage = new LocalStorage(root);
    const stored = await storage.put(
      "jobs/x/assets/images/a.png",
      Readable.from([Buffer.alloc(100, 1), Buffer.alloc(100, 2)]),
    );
    expect(stored.sizeBytes).toBe(200);
    expect(stored.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(await storage.exists("jobs/x/assets/images/a.png")).toBe(true);

    await expect(
      storage.put("jobs/x/big.bin", Readable.from([Buffer.alloc(1_000)]), {
        maxBytes: 100,
      }),
    ).rejects.toThrow(/too large/i);
    expect(await storage.exists("jobs/x/big.bin")).toBe(false);

    await storage.move(
      "jobs/x/assets/images/a.png",
      "jobs/x/assets/images/b.png",
    );
    expect(await storage.exists("jobs/x/assets/images/b.png")).toBe(true);
    await storage.delete("jobs/x/assets/images/b.png");
    expect(await storage.exists("jobs/x/assets/images/b.png")).toBe(false);
  });

  it("resolveStoragePath refuses traversal", () => {
    expect(() => resolveStoragePath(root, "../evil")).toThrow();
    expect(() => resolveStoragePath(root, "/etc/passwd")).toThrow();
    expect(() => resolveStoragePath(root, "a\\b")).toThrow();
    expect(resolveStoragePath(root, "jobs/x/manifest.json")).toContain(root);
  });
});

describe("ZIP slip / malicious filename safety", () => {
  it("createZip rejects traversal entry names", () => {
    for (const name of [
      "../evil.txt",
      "/abs.txt",
      "a/../../evil",
      "a\\evil",
      "C:/evil",
    ]) {
      expect(() => createZip([{ name, data: Buffer.from("x") }]), name).toThrow(
        /Unsafe ZIP/,
      );
      expect(() => assertSafeEntryName(name)).toThrow();
    }
    expect(() =>
      createZip([
        {
          name: "web-design-extractor-export/assets/images/",
          data: Buffer.alloc(0),
        },
      ]),
    ).not.toThrow();
  });

  it("sanitizeBaseName neutralizes malicious remote filenames", () => {
    expect(sanitizeBaseName("https://x.example/../../evil.png")).toBe("evil");
    expect(
      sanitizeBaseName("https://x.example/..%2f..%2fevil.png"),
    ).not.toContain("/");
    expect(
      sanitizeBaseName("https://x.example/..%2f..%2fevil.png"),
    ).not.toContain("..");
    expect(toExportPath("../../evil.png")).toBeNull();
    expect(toExportPath("assets/image/a.png")).toBe("assets/images/a.png");
    expect(toExportPath("screenshots/mobile.png")).toBe(
      "screenshots/mobile/mobile.png",
    );
  });

  it("export builder drops unsafe paths and synthesizes v1.0 structure", async () => {
    const jobDir = await mkdtemp(path.join(tmpdir(), "wde-export-test-"));
    try {
      await mkdir(path.join(jobDir, "assets", "image"), { recursive: true });
      await writeFile(
        path.join(jobDir, "manifest.json"),
        JSON.stringify({
          schemaVersion: 1,
          finalUrl: "https://example.com/",
          title: "X",
        }),
      );
      await writeFile(
        path.join(jobDir, "assets", "image", "a.png"),
        Buffer.from([1]),
      );
      // A file whose name looks like traversal stays a plain segment.
      await writeFile(
        path.join(jobDir, "assets", "image", "..%2f..%2fevil.png"),
        Buffer.from([2]),
      );
      const entries = await buildExportZipEntries(jobDir);
      const names = entries.map((e) => e.name);
      expect(names).toContain("web-design-extractor-export/manifest.json");
      expect(names).toContain(
        "web-design-extractor-export/pages/page-index.json",
      );
      expect(names).toContain(
        "web-design-extractor-export/design-system/tokens.json",
      );
      expect(names).toContain(
        "web-design-extractor-export/assets/images/a.png",
      );
      expect(names.every((n) => !n.split("/").includes(".."))).toBe(true);
      const zip = createZip(entries);
      expect(zip.subarray(0, 2).toString()).toBe("PK");
      const manifestOnDisk = await readFile(
        path.join(jobDir, "manifest.json"),
        "utf8",
      );
      expect(manifestOnDisk).toContain("example.com");
    } finally {
      await rm(jobDir, { recursive: true, force: true });
    }
  });
});
