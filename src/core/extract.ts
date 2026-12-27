import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { chromium, type BrowserContext, type Page } from "playwright";
import { UrlPolicy } from "../security/url-policy.js";
import { LocalStorage, StorageLimitError } from "../storage/storage.js";
import {
  linkSkipReason,
  normalizeCrawlUrl,
  queryVariantKey,
  rawHrefSkipReason,
  MAX_QUERY_VARIANTS_PER_PATH,
  type SkippedPage,
} from "./crawl.js";
import {
  assetDirFor,
  designSystemFiles,
  EXPORT_DIRECTORIES,
  EXPORT_ROOT,
  pageIndexFile,
  sanitizeBaseName,
} from "./export-layout.js";
import { validateAssetBytes } from "./mime.js";
import { analyzeDesign, type CssSource } from "../visual/analyze.js";
import {
  collectVisualSnapshot,
  type PageVisualSnapshot,
} from "../visual/collect.js";
import { createZip, type ZipEntry } from "./zip.js";
import type {
  AssetProvenance,
  AssetType,
  DiscoverySource,
  ExtractOptions,
  ExtractResult,
  ExtractionManifest,
  ExtractionMode,
  FailedAsset,
  FrequencyEntry,
  ManifestAsset,
  ManifestPage,
  ManifestScreenshot,
  ManifestWarning,
} from "./types.js";

export { sanitizeBaseName } from "./export-layout.js";

const DEFAULTS = {
  maxAssetBytes: 25_000_000,
  maxTotalBytes: 200_000_000,
  maxAssets: 500,
  timeoutMs: 120_000,
  maxPages: 5,
  maxDepth: 2,
  userAgent:
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) " +
    "Chrome/131.0.0.0 Safari/537.36 WebDesignExtractor/0.5",
};

const DOWNLOADABLE: AssetType[] = [
  "image",
  "svg",
  "font",
  "stylesheet",
  "video",
  "audio",
];

export function classifyAsset(
  mimeType: string | undefined,
  url: string,
): AssetType {
  const mime = (mimeType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (mime === "image/svg+xml") return "svg";
  if (mime.startsWith("image/")) return "image";
  if (
    mime.startsWith("font/") ||
    mime.includes("font") ||
    mime === "application/vnd.ms-fontobject"
  )
    return "font";
  if (mime === "text/css") return "stylesheet";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  if (mime === "text/javascript" || mime === "application/javascript")
    return "script";

  let ext = "";
  try {
    ext = path.posix.extname(new URL(url).pathname).toLowerCase();
  } catch {
    ext = path.posix.extname(url).toLowerCase();
  }
  if (ext === ".svg") return "svg";
  if (
    [
      ".png",
      ".jpg",
      ".jpeg",
      ".gif",
      ".webp",
      ".avif",
      ".ico",
      ".bmp",
    ].includes(ext)
  )
    return "image";
  if ([".woff", ".woff2", ".ttf", ".otf", ".eot"].includes(ext)) return "font";
  if (ext === ".css") return "stylesheet";
  if ([".mp4", ".webm", ".mov", ".m4v"].includes(ext)) return "video";
  if ([".mp3", ".wav", ".ogg", ".m4a"].includes(ext)) return "audio";
  if ([".js", ".mjs"].includes(ext)) return "script";
  return "other";
}

const MIME_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/avif": "avif",
  "image/svg+xml": "svg",
  "image/x-icon": "ico",
  "image/vnd.microsoft.icon": "ico",
  "image/bmp": "bmp",
  "font/woff2": "woff2",
  "font/woff": "woff",
  "font/ttf": "ttf",
  "font/otf": "otf",
  "application/font-woff2": "woff2",
  "application/font-woff": "woff",
  "text/css": "css",
  "video/mp4": "mp4",
  "video/webm": "webm",
  "audio/mpeg": "mp3",
  "audio/ogg": "ogg",
  "audio/wav": "wav",
};

function extensionFor(
  mimeType: string | undefined,
  url: string,
  type: AssetType,
): string {
  const mime = (mimeType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (MIME_EXT[mime]) return MIME_EXT[mime] as string;
  try {
    const ext = path.posix
      .extname(new URL(url).pathname)
      .slice(1)
      .toLowerCase();
    if (/^[a-z0-9]{1,8}$/.test(ext)) return ext;
  } catch {
    /* fall through */
  }
  if (type === "svg") return "svg";
  if (type === "stylesheet") return "css";
  return "bin";
}

/** Extract url(...) references from CSS text, resolved against base. */
export function parseCssUrls(css: string, baseUrl: string): string[] {
  const found = new Set<string>();
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
  for (const match of withoutComments.matchAll(
    /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*?))\s*\)/gi,
  )) {
    const raw = (match[1] ?? match[2] ?? match[3] ?? "").trim();
    if (!raw || raw.startsWith("data:") || raw.startsWith("#")) continue;
    try {
      found.add(new URL(raw, baseUrl).href);
    } catch {
      /* ignore malformed */
    }
  }
  // @import "foo.css" form (without url())
  for (const match of withoutComments.matchAll(
    /@import\s+(?:"([^"]+)"|'([^']+)')/gi,
  )) {
    const raw = match[1] ?? match[2] ?? "";
    if (!raw || raw.startsWith("data:")) continue;
    try {
      found.add(new URL(raw, baseUrl).href);
    } catch {
      /* ignore */
    }
  }
  return [...found];
}

/* ------------------------------------------------------------------ */
/* Streaming asset download (Tahap C): bytes stream through Storage   */
/* with per-file + per-job caps enforced while streaming; nothing is  */
/* buffered unbounded in memory. SSRF policy revalidated per hop.     */
/* ------------------------------------------------------------------ */

interface Candidate {
  url: string;
  via: Set<DiscoverySource>;
  mimeType?: string;
  provenance: AssetProvenance[];
}

async function downloadAssetToStorage(
  url: string,
  policy: UrlPolicy,
  storage: LocalStorage,
  tempKey: string,
  opts: {
    maxBytes: number;
    referer: string;
    userAgent: string;
    signal?: AbortSignal;
    onChunk?: (bytes: number) => void;
  },
): Promise<{
  mimeType?: string;
  finalUrl: string;
  sizeBytes: number;
  sha256: string;
  head: Buffer;
}> {
  let current = url;
  for (let hop = 0; hop <= 5; hop++) {
    await policy.assertAllowed(current); // revalidate every redirect hop
    const response = await fetch(current, {
      redirect: "manual",
      signal: opts.signal
        ? AbortSignal.any([AbortSignal.timeout(30_000), opts.signal])
        : AbortSignal.timeout(30_000),
      headers: {
        "user-agent": opts.userAgent,
        referer: opts.referer,
        accept: "*/*",
      },
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => undefined);
      if (!location)
        throw new Error(`HTTP ${response.status} without Location`);
      if (hop === 5) throw new Error("Too many redirects");
      current = new URL(location, current).href;
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`HTTP ${response.status}`);
    }
    const declared = Number(response.headers.get("content-length") ?? 0);
    if (declared > opts.maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`Asset too large (${declared} bytes > ${opts.maxBytes})`);
    }
    if (!response.body) throw new Error("Empty response body");
    const stored = await storage.put(
      tempKey,
      Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]),
      { maxBytes: opts.maxBytes, signal: opts.signal, onChunk: opts.onChunk },
    );
    return {
      mimeType: response.headers.get("content-type") ?? undefined,
      finalUrl: current,
      sizeBytes: stored.sizeBytes,
      sha256: stored.sha256,
      head: stored.head,
    };
  }
  throw new Error("Too many redirects");
}

/* ------------------------------------------------------------------ */

interface DomEntry {
  url: string;
  via: DiscoverySource;
  selector?: string;
  property?: string;
  altText?: string;
}

interface DomScan {
  title: string;
  metaDescription: string;
  canonicalUrl: string;
  urls: DomEntry[];
  links: string[];
  formActions: string[];
  inlineSvgs: string[];
  colors: FrequencyEntry[];
  fonts: FrequencyEntry[];
}

async function scanDom(page: Page): Promise<DomScan> {
  // NOTE: no named function bindings inside evaluate callbacks — some
  // transpilers (tsx/esbuild keepNames) inject helpers that do not exist
  // in the page context.
  return page.evaluate((): DomScan => {
    const rawEntries: {
      raw: string | null;
      via: DiscoverySource;
      selector: string;
      property?: string;
      altText?: string;
    }[] = [];
    const describe = (el: Element): string => {
      let s = el.tagName.toLowerCase();
      if (el.id) s += `#${el.id}`;
      const cls = [...el.classList].slice(0, 3).join(".");
      if (cls) s += `.${cls}`;
      return s.slice(0, 120);
    };

    // img / picture source / video / audio / track: src, poster, srcset.
    document
      .querySelectorAll("img, picture source, source, video, audio, track")
      .forEach((el) => {
        const selector = describe(el);
        const altText = el.getAttribute("alt")?.slice(0, 300) ?? undefined;
        rawEntries.push({
          raw: el.getAttribute("src"),
          via: "dom",
          selector,
          altText,
        });
        rawEntries.push({
          raw: el.getAttribute("poster"),
          via: "dom",
          selector,
        });
        const srcset = el.getAttribute("srcset");
        if (srcset && !srcset.trim().startsWith("data:")) {
          for (const match of srcset.matchAll(
            /([^\s,]+)(?:\s+[\d.]+[wx])?\s*(?:,|$)/g,
          )) {
            rawEntries.push({
              raw: match[1] ?? null,
              via: "dom",
              selector,
              altText,
            });
          }
        }
      });
    // Stylesheets, icons, preloads (incl. as=font / as=image).
    document
      .querySelectorAll(
        'link[rel~="stylesheet"], link[rel~="icon"], link[rel~="preload"], link[rel~="apple-touch-icon"]',
      )
      .forEach((el) =>
        rawEntries.push({
          raw: el.getAttribute("href"),
          via: "dom",
          selector: describe(el),
          property: el.getAttribute("as")
            ? `preload as=${el.getAttribute("as")}`
            : undefined,
        }),
      );
    // SVG <use href> sprite references (fragment-only refs are inline).
    document.querySelectorAll("svg use, use").forEach((el) => {
      const href = el.getAttribute("href") ?? el.getAttribute("xlink:href");
      if (href && !href.startsWith("#")) {
        rawEntries.push({
          raw: href.split("#")[0] ?? href,
          via: "dom",
          selector: describe(el),
        });
      }
    });

    const inlineSvgs: string[] = [];
    document.querySelectorAll("svg").forEach((svg) => {
      const clone = svg.cloneNode(true) as SVGSVGElement;
      if (!clone.getAttribute("xmlns"))
        clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
      inlineSvgs.push(new XMLSerializer().serializeToString(clone));
    });

    const colorCounts = new Map<string, number>();
    const fontCounts = new Map<string, number>();
    const elements = document.querySelectorAll("body, body *");
    const limit = Math.min(elements.length, 3000);
    for (let i = 0; i < limit; i++) {
      const el = elements[i] as Element;
      const style = getComputedStyle(el);
      if (style.color)
        colorCounts.set(style.color, (colorCounts.get(style.color) ?? 0) + 1);
      const bg = style.backgroundColor;
      if (bg && bg !== "rgba(0, 0, 0, 0)" && bg !== "transparent")
        colorCounts.set(bg, (colorCounts.get(bg) ?? 0) + 1);
      const bgImage = style.backgroundImage;
      if (bgImage && bgImage !== "none") {
        for (const match of bgImage.matchAll(/url\(["']?(.*?)["']?\)/g)) {
          rawEntries.push({
            raw: match[1] ?? null,
            via: "css-background",
            selector: describe(el),
            property: "background-image",
          });
        }
      }
      const family = style.fontFamily
        ?.split(",")[0]
        ?.trim()
        .replace(/^["']|["']$/g, "");
      if (family) fontCounts.set(family, (fontCounts.get(family) ?? 0) + 1);
    }

    const urls: DomEntry[] = [];
    const seen = new Set<string>();
    for (const entry of rawEntries) {
      if (!entry.raw) continue;
      const trimmed = entry.raw.trim();
      if (
        !trimmed ||
        trimmed.startsWith("data:") ||
        trimmed.startsWith("blob:")
      )
        continue;
      try {
        const href = new URL(trimmed, location.href).href;
        const key = `${entry.via}:${href}:${entry.selector}`;
        if (!seen.has(key)) {
          seen.add(key);
          urls.push({
            url: href,
            via: entry.via,
            selector: entry.selector,
            property: entry.property,
            altText: entry.altText,
          });
        }
      } catch {
        /* ignore malformed */
      }
    }

    const links: string[] = [];
    document.querySelectorAll("a[href]").forEach((el) => {
      const href = el.getAttribute("href");
      if (href) links.push(href);
    });
    const formActions: string[] = [];
    document.querySelectorAll("form[action]").forEach((el) => {
      const action = el.getAttribute("action");
      if (action) formActions.push(action);
    });

    return {
      title: document.title,
      metaDescription:
        document
          .querySelector('meta[name="description"]')
          ?.getAttribute("content")
          ?.slice(0, 500) ?? "",
      canonicalUrl:
        document.querySelector('link[rel="canonical"]')?.getAttribute("href") ??
        "",
      urls,
      links: links.slice(0, 500),
      formActions: formActions.slice(0, 50),
      inlineSvgs,
      colors: [...colorCounts.entries()]
        .map(([value, count]) => ({ value, count }))
        .sort((x, y) => y.count - x.count)
        .slice(0, 24),
      fonts: [...fontCounts.entries()]
        .map(([value, count]) => ({ value, count }))
        .sort((x, y) => y.count - x.count)
        .slice(0, 12),
    };
  });
}

async function autoScroll(page: Page, deadline: number): Promise<void> {
  await page.evaluate(async (deadlineMs: number) => {
    let lastHeight = 0;
    for (let step = 0; step < 80; step++) {
      if (Date.now() > deadlineMs) break;
      const height = document.documentElement.scrollHeight;
      window.scrollBy(0, Math.floor(window.innerHeight * 0.8));
      await new Promise((r) => setTimeout(r, 200));
      const atBottom =
        window.scrollY + window.innerHeight >=
        document.documentElement.scrollHeight - 2;
      if (atBottom && height === lastHeight) break;
      lastHeight = height;
    }
    window.scrollTo(0, 0);
  }, deadline);
}

/**
 * Honor standard proxy environment variables for browser egress
 * (HTTPS_PROXY / https_proxy / ALL_PROXY / all_proxy, NO_PROXY bypass).
 * Only use a proxy you trust: it resolves hostnames again on its side,
 * so the DNS-rebinding note in docs/SECURITY.md applies doubly.
 */
function proxyFromEnv():
  | { server: string; username?: string; password?: string; bypass?: string }
  | undefined {
  const raw =
    process.env.HTTPS_PROXY ??
    process.env.https_proxy ??
    process.env.ALL_PROXY ??
    process.env.all_proxy;
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    return {
      server: `${parsed.protocol}//${parsed.host}`,
      username: parsed.username
        ? decodeURIComponent(parsed.username)
        : undefined,
      password: parsed.password
        ? decodeURIComponent(parsed.password)
        : undefined,
      bypass: process.env.NO_PROXY ?? process.env.no_proxy,
    };
  } catch {
    return undefined;
  }
}

interface QueuedPage {
  url: string;
  depth: number;
  discoveredFrom?: string;
}

export async function extractWebsite(
  rawUrl: string,
  options: ExtractOptions,
): Promise<ExtractResult> {
  const startedAt = new Date();
  const mode: ExtractionMode = options.mode ?? "visual";
  const maxAssetBytes = options.maxAssetBytes ?? DEFAULTS.maxAssetBytes;
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULTS.maxTotalBytes;
  const maxAssets = options.maxAssets ?? DEFAULTS.maxAssets;
  const timeoutMs = options.timeoutMs ?? DEFAULTS.timeoutMs;
  const userAgent = options.userAgent ?? DEFAULTS.userAgent;
  // Mode semantics: quick is always exactly one page.
  const maxPages =
    mode === "quick"
      ? 1
      : Math.max(1, Math.floor(options.maxPages ?? DEFAULTS.maxPages));
  const maxDepth = Math.max(
    0,
    Math.floor(options.maxDepth ?? DEFAULTS.maxDepth),
  );
  const crawlExternal = options.crawlExternal === true;
  const includeExternalAssets = options.includeExternalAssets !== false;
  const outDir = path.resolve(options.outDir);
  const storage = new LocalStorage(outDir);
  const policy = new UrlPolicy({
    allowPrivateTargets: options.allowPrivateTargets,
  });
  const deadline = Date.now() + timeoutMs;
  const signal = options.signal;
  const throwIfAborted = (): void => {
    if (signal?.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new DOMException("Extraction aborted", "AbortError");
    }
  };
  throwIfAborted();

  // Validate (incl. DNS) before launching anything.
  const target = await policy.assertAllowed(rawUrl);
  throwIfAborted();
  const targetOrigin = target.origin;
  const startUrl = normalizeCrawlUrl(target.href) ?? target.href;

  const candidates = new Map<string, Candidate>();
  const addCandidate = (
    url: string,
    via: DiscoverySource,
    provenance: AssetProvenance,
    mimeType?: string,
  ): void => {
    if (!/^https?:\/\//i.test(url)) return;
    if (!includeExternalAssets) {
      try {
        if (new URL(url).origin !== targetOrigin) return;
      } catch {
        return;
      }
    }
    const existing = candidates.get(url);
    if (existing) {
      existing.via.add(via);
      existing.mimeType ??= mimeType;
      if (
        existing.provenance.length < 20 &&
        !existing.provenance.some(
          (p) =>
            p.pageUrl === provenance.pageUrl &&
            p.method === provenance.method &&
            p.selector === provenance.selector,
        )
      ) {
        existing.provenance.push(provenance);
      }
    } else {
      candidates.set(url, {
        url,
        via: new Set([via]),
        mimeType,
        provenance: [provenance],
      });
    }
  };

  const warnings: ManifestWarning[] = [];
  const blockedRequests: string[] = [];
  const pages: ManifestPage[] = [];
  const skipped: SkippedPage[] = [];
  const skippedKeys = new Set<string>();
  const recordSkip = (entry: SkippedPage): void => {
    const key = `${entry.reason}:${entry.url}`;
    if (skippedKeys.has(key)) return;
    skippedKeys.add(key);
    skipped.push(entry);
  };

  const colorTotals = new Map<string, number>();
  const fontTotals = new Map<string, number>();
  const inlineSvgAssets: { svg: string; pageUrl: string; index: number }[] = [];
  const visualSnapshots: PageVisualSnapshot[] = [];
  const cssSources: CssSource[] = [];
  let visualCollectionFailed = false;
  const screenshotRecords: ManifestScreenshot[] = [];
  let currentPageUrl = startUrl;
  let firstFinalUrl = startUrl;
  let firstTitle = "";

  const proxy = proxyFromEnv();
  const browser = await chromium.launch({
    headless: true,
    ...(proxy ? { proxy } : {}),
  });
  const closeOnAbort = (): void => {
    void browser.close().catch(() => undefined);
  };
  signal?.addEventListener("abort", closeOnAbort, { once: true });

  try {
    const context: BrowserContext = await browser.newContext({
      acceptDownloads: false,
      userAgent,
      viewport: { width: 1440, height: 900 },
    });
    // tsx/esbuild keepNames injects __name() helpers into serialized
    // page.evaluate callbacks when running from TypeScript sources
    // (CLI/dev worker); define it in-page so evaluate works the same
    // as the compiled dist build.
    await context.addInitScript(() => {
      const w = window as unknown as Record<string, unknown>;
      w.__name ??= (fn: unknown) => fn;
    });
    // SSRF guard on every browser request (redirects + subresources).
    // route.continue() does NOT re-intercept redirect hops, so we
    // fetch each request ourselves with maxRedirects: 0 and follow
    // redirects manually, revalidating every hop against the policy.
    // Trade-off: Playwright buffers response bodies; oversized
    // non-document responses are aborted. The asset download phase
    // below streams through Storage instead.
    await context.route("**/*", async (route) => {
      const request = route.request();
      let url = request.url();
      if (!/^https?:\/\//i.test(url)) {
        await route.continue().catch(() => undefined);
        return;
      }
      let method = request.method();
      let postData: Buffer | undefined = request.postDataBuffer() ?? undefined;
      try {
        for (let hop = 0; hop <= 5; hop++) {
          if (!(await policy.isAllowed(url))) {
            blockedRequests.push(url);
            await route.abort("blockedbyclient").catch(() => undefined);
            return;
          }
          const response = await route.fetch({
            url,
            method,
            postData,
            maxRedirects: 0,
            timeout: 30_000,
          });
          const location = response.headers()["location"];
          if (
            [301, 302, 303, 307, 308].includes(response.status()) &&
            location
          ) {
            await response.dispose().catch(() => undefined);
            if (hop === 5) {
              await route.abort("failed").catch(() => undefined);
              return;
            }
            if (
              response.status() === 303 ||
              ((response.status() === 301 || response.status() === 302) &&
                method === "POST")
            ) {
              method = "GET";
              postData = undefined;
            }
            url = new URL(location, url).href;
            continue;
          }
          const declared = Number(response.headers()["content-length"] ?? 0);
          if (
            declared > maxAssetBytes &&
            request.resourceType() !== "document"
          ) {
            await response.dispose().catch(() => undefined);
            await route.abort("failed").catch(() => undefined);
            return;
          }
          const body = await response.body();
          const headers = { ...response.headers() };
          delete headers["content-encoding"];
          delete headers["content-length"];
          await route
            .fulfill({ status: response.status(), headers, body })
            .catch(() => undefined);
          await response.dispose().catch(() => undefined);
          return;
        }
      } catch {
        await route.abort("failed").catch(() => undefined);
      }
    });

    const page = await context.newPage();
    page.on("response", (response) => {
      const mime = response.headers()["content-type"];
      const type = classifyAsset(mime, response.url());
      if (DOWNLOADABLE.includes(type) && response.status() < 400) {
        addCandidate(
          response.url(),
          "network",
          { pageUrl: currentPageUrl, method: "network" },
          mime,
        );
      }
    });

    /* ------------------------- crawl (BFS) ------------------------- */
    const queue: QueuedPage[] = [{ url: startUrl, depth: 0 }];
    const seen = new Set<string>([startUrl]);
    const queryVariants = new Map<string, number>();
    let visitedCount = 0;

    while (queue.length > 0) {
      throwIfAborted();
      const next = queue.shift() as QueuedPage;
      if (visitedCount >= maxPages) {
        recordSkip({
          url: next.url,
          reason: "max-pages",
          sourcePageUrl: next.discoveredFrom,
          depth: next.depth,
        });
        continue;
      }
      if (Date.now() > deadline) {
        recordSkip({
          url: next.url,
          reason: "timeout",
          sourcePageUrl: next.discoveredFrom,
          depth: next.depth,
        });
        continue;
      }
      const isFirst = visitedCount === 0;
      currentPageUrl = next.url;
      let statusCode: number | undefined;
      try {
        const response = await page.goto(next.url, {
          waitUntil: "domcontentloaded",
          timeout: Math.max(5_000, Math.min(30_000, deadline - Date.now())),
        });
        statusCode = response?.status();
      } catch (error) {
        throwIfAborted();
        if (isFirst) throw error;
        pages.push({
          url: next.url,
          status: "failed",
          depth: next.depth,
          discoveredFrom: next.discoveredFrom,
          skipReason: "navigation-failed",
        });
        warnings.push({
          code: "PAGE_NAVIGATION_FAILED",
          message: `Page could not be loaded: ${next.url}`,
          pageUrl: next.url,
        });
        continue;
      }
      await page
        .waitForLoadState("networkidle", { timeout: 8_000 })
        .catch(() => undefined);
      if (options.scrollPage !== false) {
        await autoScroll(page, deadline);
        await page
          .waitForLoadState("networkidle", { timeout: 8_000 })
          .catch(() => undefined);
        await page.waitForTimeout(400);
      }

      const finalUrl = page.url();
      currentPageUrl = finalUrl;
      const normalizedFinal = normalizeCrawlUrl(finalUrl);
      if (normalizedFinal) seen.add(normalizedFinal);
      const scan = await scanDom(page);
      visitedCount++;
      const pageIndex = visitedCount;
      if (isFirst) {
        firstFinalUrl = finalUrl;
        firstTitle = scan.title;
      }
      if (statusCode !== undefined && statusCode >= 400 && !isFirst) {
        warnings.push({
          code: "PAGE_HTTP_ERROR",
          message: `Page returned HTTP ${statusCode}: ${finalUrl}`,
          pageUrl: finalUrl,
        });
      }
      pages.push({
        url: next.url,
        finalUrl,
        title: scan.title,
        status: "visited",
        depth: next.depth,
        statusCode,
        canonicalUrl: scan.canonicalUrl
          ? (normalizeCrawlUrl(scan.canonicalUrl, finalUrl) ?? undefined)
          : undefined,
        discoveredFrom: next.discoveredFrom,
        untrustedText: {
          title: scan.title || undefined,
          metaDescription: scan.metaDescription || undefined,
        },
      });
      for (const entry of scan.urls) {
        addCandidate(entry.url, entry.via, {
          pageUrl: finalUrl,
          method: entry.via,
          selector: entry.selector,
          property: entry.property,
          altText: entry.altText,
        });
      }
      scan.inlineSvgs.forEach((svg, index) => {
        inlineSvgAssets.push({ svg, pageUrl: finalUrl, index });
      });
      for (const c of scan.colors)
        colorTotals.set(c.value, (colorTotals.get(c.value) ?? 0) + c.count);
      for (const f of scan.fonts)
        fontTotals.set(f.value, (fontTotals.get(f.value) ?? 0) + f.count);

      /* Visual intelligence snapshot (Milestone 2): desktop for
         every visited page in every mode. Collection failure must
         not fail extraction; it downgrades design to partial. */
      try {
        const snapshot = await collectVisualSnapshot(page, "desktop");
        visualSnapshots.push(snapshot);
        for (const css of snapshot.inlineCss)
          cssSources.push({ css, pageUrl: finalUrl });
      } catch {
        visualCollectionFailed = true;
      }

      /* Screenshots: visual = desktop+mobile per page; deep =
         desktop per page + mobile first page; quick = both (1 page). */
      {
        /* Mode semantics (visual analysis): visual/quick measure
           desktop+mobile on every visited page (quick = 1 page);
           deep measures desktop per page + mobile on the first page
           only, mirroring its screenshot policy. */
        const wantMobile = mode !== "deep" || isFirst;
        if (options.screenshots !== false) {
          const desktop = await page.screenshot({
            fullPage: true,
            type: "png",
          });
          const desktopPath = `screenshots/desktop/page-${pageIndex}.png`;
          await storage.put(desktopPath, desktop);
          screenshotRecords.push({
            name: "desktop",
            viewport: "desktop",
            pageUrl: finalUrl,
            width: 1440,
            height: 900,
            localPath: desktopPath,
            path: `${EXPORT_ROOT}/${desktopPath}`,
            sizeBytes: desktop.length,
          });
        }
        if (wantMobile) {
          const mobilePage = await context.newPage();
          try {
            await mobilePage.setViewportSize({ width: 390, height: 844 });
            currentPageUrl = finalUrl;
            await mobilePage
              .goto(finalUrl, {
                waitUntil: "domcontentloaded",
                timeout: 30_000,
              })
              .catch(() => undefined);
            await mobilePage.waitForTimeout(600);
            try {
              const snapshot = await collectVisualSnapshot(
                mobilePage,
                "mobile",
              );
              visualSnapshots.push(snapshot);
              for (const css of snapshot.inlineCss)
                cssSources.push({ css, pageUrl: finalUrl });
            } catch {
              visualCollectionFailed = true;
            }
            if (options.screenshots !== false) {
              const mobile = await mobilePage.screenshot({
                fullPage: true,
                type: "png",
              });
              const mobilePath = `screenshots/mobile/page-${pageIndex}.png`;
              await storage.put(mobilePath, mobile);
              screenshotRecords.push({
                name: "mobile",
                viewport: "mobile",
                pageUrl: finalUrl,
                width: 390,
                height: 844,
                localPath: mobilePath,
                path: `${EXPORT_ROOT}/${mobilePath}`,
                sizeBytes: mobile.length,
              });
            }
          } finally {
            await mobilePage.close().catch(() => undefined);
          }
        }
      }

      /* Discover crawl links (never click, never submit forms). */
      for (const action of scan.formActions) {
        const normalized = normalizeCrawlUrl(action, finalUrl);
        recordSkip({
          url: normalized ?? action,
          reason: "form-action",
          sourcePageUrl: finalUrl,
          depth: next.depth + 1,
        });
      }
      if (mode === "quick") continue;
      for (const rawHref of scan.links) {
        const rawReason = rawHrefSkipReason(rawHref);
        if (rawReason) {
          // Fragment-only links point at the current page: not a skip.
          if (!rawHref.trim().startsWith("#")) {
            recordSkip({
              url: rawHref,
              reason: rawReason,
              sourcePageUrl: finalUrl,
              depth: next.depth + 1,
            });
          }
          continue;
        }
        const normalized = normalizeCrawlUrl(rawHref, finalUrl);
        if (!normalized) {
          recordSkip({
            url: rawHref,
            reason: "non-http-scheme",
            sourcePageUrl: finalUrl,
            depth: next.depth + 1,
          });
          continue;
        }
        if (seen.has(normalized)) continue; // duplicate: silent dedupe
        const reason = linkSkipReason(normalized, targetOrigin, {
          crawlExternal,
        });
        if (reason) {
          recordSkip({
            url: normalized,
            reason,
            sourcePageUrl: finalUrl,
            depth: next.depth + 1,
          });
          continue;
        }
        if (next.depth + 1 > maxDepth) {
          recordSkip({
            url: normalized,
            reason: "depth-limit",
            sourcePageUrl: finalUrl,
            depth: next.depth + 1,
          });
          continue;
        }
        const variantKey = queryVariantKey(normalized);
        const variantCount = queryVariants.get(variantKey) ?? 0;
        if (
          new URL(normalized).search &&
          variantCount >= MAX_QUERY_VARIANTS_PER_PATH
        ) {
          recordSkip({
            url: normalized,
            reason: "crawl-trap-limit",
            sourcePageUrl: finalUrl,
            depth: next.depth + 1,
          });
          continue;
        }
        if (new URL(normalized).search) {
          queryVariants.set(variantKey, variantCount + 1);
        }
        seen.add(normalized);
        queue.push({
          url: normalized,
          depth: next.depth + 1,
          discoveredFrom: finalUrl,
        });
      }
    }
    await context.close().catch(() => undefined);
  } finally {
    signal?.removeEventListener("abort", closeOnAbort);
    await browser.close().catch(() => undefined);
  }
  throwIfAborted();

  for (const entry of skipped) {
    pages.push({
      url: entry.url,
      status: "skipped",
      depth: entry.depth ?? 0,
      discoveredFrom: entry.sourcePageUrl,
      skipReason: entry.reason,
    });
  }
  if (skipped.length > 0) {
    warnings.push({
      code: "PAGES_SKIPPED",
      message: `${skipped.length} link(s)/page(s) were skipped during crawl (see pages with status "skipped").`,
    });
  }

  /* ---------------- download + dedupe phase ---------------- */
  const byHash = new Map<string, ManifestAsset>();
  const failedAssets: FailedAsset[] = [];
  let totalBytes = 0;
  let inFlightBytes = 0;

  const registerAsset = (
    sha256: string,
    sizeBytes: number,
    sourceUrl: string,
    finalUrl: string | undefined,
    assetType: AssetType,
    mimeType: string | undefined,
    detectedMimeType: string | undefined,
    localPath: string,
    via: DiscoverySource[],
    provenance: AssetProvenance[],
  ): boolean => {
    const existing = byHash.get(sha256);
    if (existing) {
      if (!existing.sourceUrls.includes(sourceUrl))
        existing.sourceUrls.push(sourceUrl);
      for (const v of via)
        if (!existing.discoveredVia.includes(v)) existing.discoveredVia.push(v);
      for (const p of provenance) {
        if (
          existing.provenance.length < 20 &&
          !existing.provenance.some(
            (x) =>
              x.pageUrl === p.pageUrl &&
              x.method === p.method &&
              x.selector === p.selector,
          )
        ) {
          existing.provenance.push(p);
        }
      }
      return false;
    }
    byHash.set(sha256, {
      sourceUrls: [sourceUrl],
      finalUrl,
      assetType,
      type: assetType,
      mimeType,
      detectedMimeType,
      sha256,
      sizeBytes,
      localPath,
      path: `${EXPORT_ROOT}/${localPath}`,
      discoveredVia: [...via],
      provenance: [...provenance],
    });
    return true;
  };

  // Inline SVGs come from the DOM, no download needed.
  for (const inline of inlineSvgAssets) {
    const data = Buffer.from(inline.svg, "utf8");
    const sha256 = createHash("sha256").update(data).digest("hex");
    const sourceUrl = `${inline.pageUrl}#inline-svg-${inline.index + 1}`;
    if (byHash.has(sha256)) {
      registerAsset(
        sha256,
        data.length,
        sourceUrl,
        undefined,
        "svg",
        "image/svg+xml",
        "image/svg+xml",
        "",
        ["inline-svg"],
        [{ pageUrl: inline.pageUrl, method: "inline-svg", selector: "svg" }],
      );
      continue;
    }
    if (byHash.size >= maxAssets || totalBytes + data.length > maxTotalBytes) {
      failedAssets.push({
        sourceUrl,
        reason: "Asset count/total size limit reached",
      });
      continue;
    }
    const localPath = `assets/svg/${sha256.slice(0, 16)}-inline-svg-${inline.index + 1}.svg`;
    await storage.put(localPath, data);
    totalBytes += data.length;
    registerAsset(
      sha256,
      data.length,
      sourceUrl,
      undefined,
      "svg",
      "image/svg+xml",
      "image/svg+xml",
      localPath,
      ["inline-svg"],
      [{ pageUrl: inline.pageUrl, method: "inline-svg", selector: "svg" }],
    );
  }

  const downloadedUrls = new Set<string>();
  // A few rounds: stylesheets discovered in round N reveal url() assets
  // (backgrounds, @font-face fonts) for round N+1.
  for (let round = 0; round < 3; round++) {
    const pending = [...candidates.values()].filter(
      (c) => !downloadedUrls.has(c.url),
    );
    if (pending.length === 0) break;
    pending.sort((x, y) => {
      const xs = classifyAsset(x.mimeType, x.url) === "stylesheet" ? 0 : 1;
      const ys = classifyAsset(y.mimeType, y.url) === "stylesheet" ? 0 : 1;
      return xs - ys;
    });

    throwIfAborted();
    let cursor = 0;
    const workers = Array.from({ length: 6 }, async () => {
      while (cursor < pending.length) {
        throwIfAborted();
        const candidate = pending[cursor++] as Candidate;
        downloadedUrls.add(candidate.url);
        const hintedType = classifyAsset(candidate.mimeType, candidate.url);
        if (!DOWNLOADABLE.includes(hintedType) && hintedType !== "other")
          continue;
        if (byHash.size >= maxAssets) {
          failedAssets.push({
            sourceUrl: candidate.url,
            reason: `Asset count limit (${maxAssets}) reached`,
          });
          continue;
        }
        const tempKey = `.tmp/${randomUUID()}`;
        let counted = 0;
        try {
          const downloaded = await downloadAssetToStorage(
            candidate.url,
            policy,
            storage,
            tempKey,
            {
              maxBytes: maxAssetBytes,
              referer: candidate.provenance[0]?.pageUrl ?? firstFinalUrl,
              userAgent,
              signal,
              onChunk: (bytes) => {
                // Per-job total enforced during streaming, counting
                // committed + in-flight bytes across workers.
                if (totalBytes + inFlightBytes + bytes > maxTotalBytes) {
                  throw new StorageLimitError(
                    `Total size limit (${maxTotalBytes} bytes) reached`,
                  );
                }
                inFlightBytes += bytes;
                counted += bytes;
              },
            },
          );
          const effectiveMime = downloaded.mimeType ?? candidate.mimeType;
          const declaredType = classifyAsset(
            effectiveMime,
            downloaded.finalUrl,
          );
          if (!DOWNLOADABLE.includes(declaredType)) {
            await storage.delete(tempKey).catch(() => undefined);
            continue; // e.g. HTML error page with a non-asset type
          }
          const verdict = validateAssetBytes(
            downloaded.head,
            declaredType,
            effectiveMime,
          );
          if (!verdict.ok) {
            await storage.delete(tempKey).catch(() => undefined);
            failedAssets.push({
              sourceUrl: candidate.url,
              reason: verdict.reason,
            });
            warnings.push({
              code: "ASSET_MIME_INVALID",
              message: verdict.reason,
              sourceUrl: candidate.url,
            });
            continue;
          }
          if (verdict.mismatch) {
            warnings.push({
              code: "ASSET_MIME_MISMATCH",
              message: `Declared ${effectiveMime ?? declaredType} but signature is ${verdict.detectedMimeType}; reclassified as ${verdict.assetType}.`,
              sourceUrl: candidate.url,
            });
          }
          const ext = extensionFor(
            verdict.mimeType,
            downloaded.finalUrl,
            verdict.assetType,
          );
          const localPath =
            `${assetDirFor(verdict.assetType)}/${downloaded.sha256.slice(0, 16)}-` +
            `${sanitizeBaseName(candidate.url)}.${ext}`;
          const isNew = !byHash.has(downloaded.sha256);
          if (isNew) {
            await storage.move(tempKey, localPath);
            totalBytes += downloaded.sizeBytes;
          } else {
            await storage.delete(tempKey).catch(() => undefined);
          }
          registerAsset(
            downloaded.sha256,
            downloaded.sizeBytes,
            candidate.url,
            downloaded.finalUrl !== candidate.url
              ? downloaded.finalUrl
              : undefined,
            verdict.assetType,
            verdict.mimeType,
            verdict.detectedMimeType,
            localPath,
            [...candidate.via],
            candidate.provenance,
          );
          if (verdict.assetType === "stylesheet") {
            const css = await readFile(
              path.join(outDir, localPath),
              "utf8",
            ).catch(() => "");
            if (css) {
              cssSources.push({
                css,
                pageUrl: candidate.provenance[0]?.pageUrl ?? firstFinalUrl,
                sourceUrl: downloaded.finalUrl,
              });
            }
            for (const cssUrl of parseCssUrls(css, downloaded.finalUrl)) {
              addCandidate(cssUrl, "stylesheet-url", {
                pageUrl: candidate.provenance[0]?.pageUrl ?? firstFinalUrl,
                method: "stylesheet-url",
                property: "url()",
              });
            }
          }
        } catch (error) {
          await storage.delete(tempKey).catch(() => undefined);
          if (signal?.aborted) throw error;
          failedAssets.push({
            sourceUrl: candidate.url,
            reason: error instanceof Error ? error.message : String(error),
          });
        } finally {
          inFlightBytes -= counted;
        }
      }
    });
    await Promise.all(workers);
  }
  await rm(path.join(outDir, ".tmp"), { recursive: true, force: true }).catch(
    () => undefined,
  );

  /* ---------------- manifest + export tree ---------------- */
  throwIfAborted();
  const assets = [...byHash.values()].sort((x, y) =>
    x.localPath.localeCompare(y.localPath),
  );
  const byType: Partial<Record<AssetType, number>> = {};
  for (const asset of assets)
    byType[asset.assetType] = (byType[asset.assetType] ?? 0) + 1;

  const colors = [...colorTotals.entries()]
    .map(([value, count]) => ({ value, count }))
    .sort((x, y) => y.count - x.count)
    .slice(0, 24);
  const fonts = [...fontTotals.entries()]
    .map(([value, count]) => ({ value, count }))
    .sort((x, y) => y.count - x.count)
    .slice(0, 12);

  if (blockedRequests.length > 0) {
    warnings.push({
      code: "REQUESTS_BLOCKED_BY_POLICY",
      message: `${blockedRequests.length} request(s) were blocked by the network policy.`,
    });
  }
  for (const failed of failedAssets.slice(0, 100)) {
    if (
      !warnings.some(
        (w) =>
          w.sourceUrl === failed.sourceUrl && w.code.startsWith("ASSET_MIME"),
      )
    ) {
      warnings.push({
        code: "ASSET_DOWNLOAD_FAILED",
        message: failed.reason,
        sourceUrl: failed.sourceUrl,
      });
    }
  }

  const { design: designAnalysis, warnings: designWarnings } = analyzeDesign({
    snapshots: visualSnapshots,
    cssSources,
    mode,
    colors,
    fonts,
  });
  if (visualCollectionFailed) {
    designAnalysis.status = "partial";
    warnings.push({
      code: "VISUAL_COLLECTION_FAILED",
      message:
        "Visual snapshot collection failed on at least one page/viewport; design output is partial.",
    });
  }
  warnings.push(...designWarnings);

  const completedAt = new Date();
  const manifest: ExtractionManifest = {
    schemaVersion: "1.0",
    tool: "web-design-extractor",
    job: {
      id: options.jobId ?? randomUUID(),
      targetUrl: rawUrl,
      finalUrl: firstFinalUrl,
      mode,
      maxPages,
      maxDepth,
      startedAt: startedAt.toISOString(),
      completedAt: completedAt.toISOString(),
    },
    pages,
    assets,
    screenshots: screenshotRecords,
    design: designAnalysis,
    warnings,
    extractedAt: completedAt.toISOString(),
    requestedUrl: rawUrl,
    finalUrl: firstFinalUrl,
    title: firstTitle,
    allowPrivateTargets: Boolean(options.allowPrivateTargets),
    summary: {
      pagesVisited: pages.filter((p) => p.status === "visited").length,
      pagesSkipped: pages.filter((p) => p.status === "skipped").length,
      assetsDownloaded: assets.length,
      assetsFailed: failedAssets.length,
      totalAssetBytes: totalBytes,
      byType,
      blockedRequests: blockedRequests.length,
    },
    failedAssets,
    designHints: { colors, fonts },
    blockedRequests,
  };

  // Write the v1.0 export tree into the output folder.
  for (const dir of EXPORT_DIRECTORIES) {
    await mkdir(path.join(outDir, dir), { recursive: true });
  }
  const manifestJson = Buffer.from(
    JSON.stringify(manifest, null, 2) + "\n",
    "utf8",
  );
  await writeFile(path.join(outDir, "manifest.json"), manifestJson);
  const pageIndexJson = Buffer.from(
    JSON.stringify(pageIndexFile(manifest), null, 2) + "\n",
    "utf8",
  );
  await writeFile(path.join(outDir, "pages", "page-index.json"), pageIndexJson);
  const designFiles = designSystemFiles(manifest);
  for (const [name, content] of Object.entries(designFiles)) {
    await writeFile(
      path.join(outDir, name),
      JSON.stringify(content, null, 2) + "\n",
    );
  }

  const zipEntries: ZipEntry[] = [];
  for (const dir of EXPORT_DIRECTORIES) {
    zipEntries.push({ name: `${EXPORT_ROOT}/${dir}/`, data: Buffer.alloc(0) });
  }
  zipEntries.push({ name: `${EXPORT_ROOT}/manifest.json`, data: manifestJson });
  zipEntries.push({
    name: `${EXPORT_ROOT}/pages/page-index.json`,
    data: pageIndexJson,
  });
  for (const [name, content] of Object.entries(designFiles)) {
    zipEntries.push({
      name: `${EXPORT_ROOT}/${name}`,
      data: Buffer.from(JSON.stringify(content, null, 2) + "\n", "utf8"),
    });
  }
  for (const asset of assets) {
    zipEntries.push({
      name: asset.path,
      data: await readFile(path.join(outDir, asset.localPath)),
    });
  }
  for (const shot of screenshotRecords) {
    zipEntries.push({
      name: shot.path,
      data: await readFile(path.join(outDir, shot.localPath)),
    });
  }
  zipEntries.sort((x, y) => x.name.localeCompare(y.name));

  const zipPath = `${outDir}.zip`;
  await writeFile(zipPath, createZip(zipEntries));

  return { manifest, outDir, zipPath };
}
