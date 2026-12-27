import type { AssetType, ExtractionManifest } from "./types.js";

/**
 * Export ZIP layout (brief §5.6):
 *
 * web-design-extractor-export/
 * ├── manifest.json
 * ├── pages/page-index.json
 * ├── assets/{images,svg,fonts,stylesheets,media}/
 * ├── screenshots/{desktop,mobile}/
 * └── design-system/{colors,typography,spacing,shadows,tokens}.json
 *
 * The job output folder uses the same layout without the root
 * prefix, so an export is a re-zip of the folder (plus synthesized
 * structure files for pre-1.0 job folders).
 */

export const EXPORT_ROOT = "web-design-extractor-export";

export const ASSET_DIRS: Record<string, string> = {
  image: "assets/images",
  svg: "assets/svg",
  font: "assets/fonts",
  stylesheet: "assets/stylesheets",
  video: "assets/media",
  audio: "assets/media",
  other: "assets/media",
  script: "assets/media",
};

export function assetDirFor(type: AssetType): string {
  return ASSET_DIRS[type] ?? "assets/media";
}

/** Directory entries always present in an export, even when empty. */
export const EXPORT_DIRECTORIES = [
  "pages",
  "assets/images",
  "assets/svg",
  "assets/fonts",
  "assets/stylesheets",
  "assets/media",
  "screenshots/desktop",
  "screenshots/mobile",
  "design-system",
];

/**
 * Sanitize a remote filename for use inside a generated archive
 * name. The result can never contain a path separator or `..`:
 * only [a-z0-9-_] survives, so a malicious name such as
 * `../../evil.png` becomes inert text. Final asset names are
 * hash-prefixed regardless (see engine).
 */
export function sanitizeBaseName(url: string): string {
  let base = "asset";
  try {
    const pathname = new URL(url).pathname;
    base = pathname.split("/").filter(Boolean).pop() ?? "asset";
    try {
      base = decodeURIComponent(base);
    } catch {
      /* keep raw */
    }
  } catch {
    base = url.split("/").pop() ?? "asset";
  }
  base = base.replace(/\.[a-z0-9]{1,8}$/i, "");
  base = base
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return (base || "asset").slice(0, 40);
}

const NOT_IMPLEMENTED = {
  status: "not-implemented",
  note: "This job predates Milestone 2 visual intelligence; no design tokens are claimed.",
} as const;

/**
 * design-system/*.json contents. For Milestone 2 manifests these are
 * the real analyzed tokens (with confidence + evidence), split by
 * category; pre-M2 manifests keep honest placeholders with raw
 * frequency observations, never fabricated tokens.
 */
export interface DesignObservationsSource {
  design?:
    | ExtractionManifest["design"]
    | {
        status?: string;
        tokens?: unknown[];
        components?: unknown[];
        layoutRegions?: unknown[];
        responsive?: unknown[];
        observations?: {
          colors?: unknown[];
          fonts?: unknown[];
          raw?: unknown[];
        };
      };
  designHints?: { colors: unknown[]; fonts: unknown[] };
}

export function designSystemFiles(
  manifest: DesignObservationsSource,
): Record<string, unknown> {
  const design = manifest.design;
  const tokens = (design?.tokens ?? []) as {
    category?: string;
  }[];
  const hasAnalysis =
    design !== undefined &&
    design.status !== "not-implemented" &&
    Array.isArray(design.tokens);
  if (!hasAnalysis) {
    const colors =
      design?.observations?.colors ?? manifest.designHints?.colors ?? [];
    const fonts =
      design?.observations?.fonts ?? manifest.designHints?.fonts ?? [];
    return {
      "design-system/colors.json": {
        ...NOT_IMPLEMENTED,
        observations: { kind: "raw-frequency", colors },
      },
      "design-system/typography.json": {
        ...NOT_IMPLEMENTED,
        observations: { kind: "raw-frequency", fonts },
      },
      "design-system/spacing.json": { ...NOT_IMPLEMENTED, observations: [] },
      "design-system/shadows.json": { ...NOT_IMPLEMENTED, observations: [] },
      "design-system/tokens.json": { ...NOT_IMPLEMENTED, tokens: [] },
    };
  }
  const byCategory = (...categories: string[]) =>
    tokens.filter((t) => categories.includes(t.category ?? ""));
  const header = {
    status: design.status,
    note:
      "Heuristic visual analysis: semantic names carry confidence + " +
      "evidence; components are inferred visual patterns, not source " +
      "components. Raw observations are in tokens.json.",
  };
  return {
    "design-system/colors.json": {
      ...header,
      tokens: byCategory("color", "css-variable"),
      observations: {
        kind: "raw-frequency",
        colors: design.observations?.colors ?? [],
      },
    },
    "design-system/typography.json": {
      ...header,
      tokens: byCategory("typography"),
      observations: {
        kind: "raw-frequency",
        fonts: design.observations?.fonts ?? [],
      },
    },
    "design-system/spacing.json": {
      ...header,
      tokens: byCategory("spacing", "radius", "breakpoint"),
    },
    "design-system/shadows.json": {
      ...header,
      tokens: byCategory("shadow"),
    },
    "design-system/tokens.json": {
      ...header,
      tokens,
      components: design.components ?? [],
      layoutRegions: design.layoutRegions ?? [],
      responsive: design.responsive ?? [],
      observations: design.observations ?? { kind: "raw-frequency" },
    },
  };
}

export function pageIndexFile(manifest: {
  pages?: ExtractionManifest["pages"];
  finalUrl?: string;
  title?: string;
}): unknown {
  if ("pages" in manifest && Array.isArray(manifest.pages)) {
    return { schemaVersion: "1.0", pages: manifest.pages };
  }
  // Pre-1.0 manifest fallback: single page.
  return {
    schemaVersion: "1.0",
    pages: [
      {
        url: manifest.finalUrl ?? "",
        title: manifest.title ?? "",
        status: "visited",
        depth: 0,
      },
    ],
  };
}

/**
 * Map a path inside a job folder to its export-layout path.
 * Handles the pre-1.0 layout (assets/image/, screenshots/desktop.png)
 * so old jobs still export into the v1.0 structure. Returns null for
 * anything unsafe (traversal, absolute, backslash, dotfiles/temp).
 */
export function toExportPath(relativePath: string): string | null {
  if (
    !relativePath ||
    relativePath.includes("\\") ||
    relativePath.includes("\0") ||
    relativePath.startsWith("/")
  ) {
    return null;
  }
  const segments = relativePath.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) return null;
  if (segments.some((s) => s.startsWith(".tmp") || s.includes(".tmp-"))) {
    return null;
  }
  const [head, second] = segments;
  if (head === "assets" && second && segments.length >= 3) {
    const dir = ASSET_DIRS[second];
    if (dir) return `${dir}/${segments.slice(2).join("/")}`;
    // Already a v1.0 plural dir (images/fonts/...) — ASSET_DIRS keys
    // are singular types, so check values too.
    if (Object.values(ASSET_DIRS).includes(`assets/${second}`)) {
      return relativePath;
    }
    return `assets/media/${segments.slice(1).join("/")}`;
  }
  if (head === "screenshots" && segments.length === 2) {
    const file = second as string;
    const viewport = file.replace(/\.[a-z0-9]+$/i, "");
    if (viewport === "desktop" || viewport === "mobile") {
      return `screenshots/${viewport}/${file}`;
    }
    return `screenshots/desktop/${file}`;
  }
  return relativePath;
}
