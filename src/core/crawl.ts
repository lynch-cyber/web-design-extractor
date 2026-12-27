/**
 * Bounded same-origin crawl policy (Tahap C, brief §5.5).
 *
 * Pure functions so the policy is unit-testable without a browser:
 * URL normalization, dangerous-action link filtering, crawl-trap
 * limits. The engine never clicks anything and never submits forms;
 * it only follows `a[href]` links that pass this policy, and records
 * every skipped link with a reason.
 */

export type SkipReason =
  | "external-origin"
  | "dangerous-action"
  | "non-http-scheme"
  | "asset-file"
  | "form-action"
  | "duplicate"
  | "depth-limit"
  | "max-pages"
  | "crawl-trap-limit"
  | "timeout"
  | "blocked-by-policy"
  | "http-error"
  | "navigation-failed";

export interface SkippedPage {
  url: string;
  reason: SkipReason;
  sourcePageUrl?: string;
  depth?: number;
}

/**
 * Normalize a crawl URL: fragment removed, scheme/host lowercased and
 * default port dropped (both by the URL parser), duplicate slashes
 * collapsed, trailing slash removed except root, `index.html` folded
 * to its directory. The query string is preserved verbatim — it may
 * identify page variants, so it is never sorted or stripped.
 * Returns null for non-http(s) or unparseable URLs.
 */
export function normalizeCrawlUrl(raw: string, base?: string): string | null {
  let url: URL;
  try {
    url = new URL(raw, base);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  url.hash = "";
  let pathname = url.pathname.replace(/\/{2,}/g, "/");
  pathname = pathname.replace(/\/(index\.html?)$/i, "/");
  if (pathname.length > 1) pathname = pathname.replace(/\/+$/, "");
  url.pathname = pathname || "/";
  return url.href;
}

const DANGEROUS_SEGMENTS = new Set([
  "logout",
  "log-out",
  "signout",
  "sign-out",
  "delete",
  "remove",
  "destroy",
  "purchase",
  "checkout",
  "buy",
  "payment",
  "pay",
  "unsubscribe",
  "deactivate",
  "close-account",
]);

const ASSET_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".avif",
  ".svg",
  ".ico",
  ".css",
  ".js",
  ".mjs",
  ".json",
  ".xml",
  ".txt",
  ".pdf",
  ".zip",
  ".tar",
  ".gz",
  ".mp4",
  ".webm",
  ".mov",
  ".mp3",
  ".wav",
  ".ogg",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".eot",
  ".doc",
  ".docx",
  ".xls",
  ".xlsx",
  ".ppt",
  ".pptx",
  ".csv",
  ".rss",
  ".atom",
]);

/**
 * Why a discovered link must not be crawled, or null when it may.
 * `targetOrigin` is the extraction target's origin; external crawling
 * is opt-in (`crawlExternal`), default same-origin only.
 */
export function linkSkipReason(
  normalizedUrl: string,
  targetOrigin: string,
  options: { crawlExternal?: boolean } = {},
): SkipReason | null {
  const url = new URL(normalizedUrl);
  if (!options.crawlExternal && url.origin !== targetOrigin) {
    return "external-origin";
  }
  const segments = url.pathname
    .toLowerCase()
    .split("/")
    .filter(Boolean)
    .map((s) => {
      try {
        return decodeURIComponent(s);
      } catch {
        return s;
      }
    });
  for (const segment of segments) {
    const bare = segment.replace(/\.[a-z0-9]+$/, "");
    // Compound segments too: delete-account, account-delete, log-out.
    const parts = bare.split(/[-_]/).filter(Boolean);
    if (
      DANGEROUS_SEGMENTS.has(segment) ||
      DANGEROUS_SEGMENTS.has(bare) ||
      parts.some((part) => DANGEROUS_SEGMENTS.has(part))
    ) {
      return "dangerous-action";
    }
  }
  // Dangerous actions hiding in the query (?action=delete etc.).
  for (const value of url.searchParams.values()) {
    if (DANGEROUS_SEGMENTS.has(value.toLowerCase())) {
      return "dangerous-action";
    }
  }
  const last = segments[segments.length - 1] ?? "";
  const dot = last.lastIndexOf(".");
  if (dot > 0 && ASSET_EXTENSIONS.has(last.slice(dot))) {
    return "asset-file";
  }
  return null;
}

/** Scheme check for raw hrefs before normalization. */
export function rawHrefSkipReason(raw: string): SkipReason | null {
  const trimmed = raw.trim().toLowerCase();
  if (
    trimmed.startsWith("mailto:") ||
    trimmed.startsWith("tel:") ||
    trimmed.startsWith("javascript:") ||
    trimmed.startsWith("data:") ||
    trimmed.startsWith("blob:") ||
    trimmed.startsWith("#")
  ) {
    return "non-http-scheme";
  }
  return null;
}

/**
 * Crawl-trap guard: at most this many distinct query-string variants
 * of one pathname are queued (calendar/pagination traps). Combined
 * with maxPages + depth, total work stays bounded.
 */
export const MAX_QUERY_VARIANTS_PER_PATH = 10;

export function queryVariantKey(normalizedUrl: string): string {
  const url = new URL(normalizedUrl);
  return `${url.origin}${url.pathname}`;
}
