import type {
  ComponentPattern,
  ComponentPatternType,
  DesignAnalysis,
  DesignEvidence,
  DesignToken,
  ExtractionMode,
  FrequencyEntry,
  LayoutRegion,
  LayoutRegionType,
  ManifestWarning,
  RawDesignObservation,
  ResponsiveChange,
  ResponsivePageAnalysis,
} from "../core/types.js";
import type { CollectedCandidate, PageVisualSnapshot } from "./collect.js";

/**
 * Visual intelligence analyzer (Milestone 2, brief §6).
 *
 * Pure function over collected snapshots + downloaded CSS text.
 * Observed facts (computed values, CSS declarations, media queries)
 * get high confidence; semantic classification (background, accent,
 * hero, card...) is heuristic and scored accordingly. A color is
 * only named "primary" with explicit evidence (a --primary/--brand
 * custom property or a primary/brand class on a call-to-action);
 * otherwise colors stay neutral clusters. Components are inferred
 * visual patterns, never original framework components.
 */

export interface CssSource {
  css: string;
  pageUrl: string;
  /** Stylesheet URL when downloaded; omitted for inline <style>. */
  sourceUrl?: string;
}

export interface AnalyzeInput {
  snapshots: PageVisualSnapshot[];
  cssSources: CssSource[];
  mode: ExtractionMode;
  colors: FrequencyEntry[];
  fonts: FrequencyEntry[];
}

const MAX_TOKENS = 300;
const MAX_RAW_OBSERVATIONS = 500;
const MAX_REGIONS = 200;
const MAX_COMPONENT_PATTERNS = 100;

const clamp01 = (n: number): number =>
  Math.round(Math.min(0.99, Math.max(0.05, n)) * 1000) / 1000;

/* ------------------------------ colors ------------------------------ */

export interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

export function parseColor(value: string): Rgba | null {
  const v = value.trim().toLowerCase();
  const hex = /^#([0-9a-f]{3,8})$/.exec(v);
  if (hex) {
    const h = hex[1] as string;
    if (h.length === 3 || h.length === 4) {
      return {
        r: parseInt(h[0] + h[0], 16),
        g: parseInt(h[1] + h[1], 16),
        b: parseInt(h[2] + h[2], 16),
        a: h.length === 4 ? parseInt(h[3] + h[3], 16) / 255 : 1,
      };
    }
    if (h.length === 6 || h.length === 8) {
      return {
        r: parseInt(h.slice(0, 2), 16),
        g: parseInt(h.slice(2, 4), 16),
        b: parseInt(h.slice(4, 6), 16),
        a: h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1,
      };
    }
    return null;
  }
  const rgb =
    /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:\s*[/,]\s*([\d.]+%?))?\s*\)$/.exec(
      v,
    );
  if (rgb) {
    const alphaRaw = rgb[4];
    const a =
      alphaRaw === undefined
        ? 1
        : alphaRaw.endsWith("%")
          ? parseFloat(alphaRaw) / 100
          : parseFloat(alphaRaw);
    return {
      r: Math.round(parseFloat(rgb[1] as string)),
      g: Math.round(parseFloat(rgb[2] as string)),
      b: Math.round(parseFloat(rgb[3] as string)),
      a,
    };
  }
  const hsl =
    /^hsla?\(\s*([\d.]+)(?:deg)?[\s,]+([\d.]+)%[\s,]+([\d.]+)%(?:\s*[/,]\s*([\d.]+%?))?\s*\)$/.exec(
      v,
    );
  if (hsl) {
    const h = (parseFloat(hsl[1] as string) % 360) / 360;
    const s = parseFloat(hsl[2] as string) / 100;
    const l = parseFloat(hsl[3] as string) / 100;
    const alphaRaw = hsl[4];
    const a =
      alphaRaw === undefined
        ? 1
        : alphaRaw.endsWith("%")
          ? parseFloat(alphaRaw) / 100
          : parseFloat(alphaRaw);
    const f = (n: number): number => {
      const k = (n + h * 12) % 12;
      return Math.round(
        255 *
          (l -
            s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1))),
      );
    };
    return { r: f(0), g: f(8), b: f(4), a };
  }
  return null;
}

export function normalizeColor(value: string): string | null {
  const c = parseColor(value);
  if (!c || c.a <= 0) return null;
  if (c.a >= 1) {
    const hex = (n: number) => n.toString(16).padStart(2, "0");
    return `#${hex(c.r)}${hex(c.g)}${hex(c.b)}`;
  }
  return `rgba(${c.r}, ${c.g}, ${c.b}, ${Math.round(c.a * 100) / 100})`;
}

const colorDistance = (x: Rgba, y: Rgba): number =>
  Math.sqrt((x.r - y.r) ** 2 + (x.g - y.g) ** 2 + (x.b - y.b) ** 2);

const saturationSpread = (c: Rgba): number =>
  Math.max(c.r, c.g, c.b) - Math.min(c.r, c.g, c.b);

/* --------------------------- CSS parsing ---------------------------- */

export interface CssCustomProperty {
  name: string;
  value: string;
  selector: string;
  pageUrl: string;
  sourceUrl?: string;
}

export interface CssBreakpoint {
  feature: "max-width" | "min-width";
  valuePx: number;
  pageUrl: string;
  sourceUrl?: string;
  condition: string;
}

const sanitizeCssValue = (value: string): string | null => {
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
  // Angle brackets have no place in a token value; dropping them
  // keeps markup/prompt-injection text out of design output.
  if (!cleaned || /[<>]/.test(cleaned)) return null;
  return cleaned;
};

/** Parse custom properties + width breakpoints from CSS text (data). */
export function parseCssDesign(source: CssSource): {
  customProperties: CssCustomProperty[];
  breakpoints: CssBreakpoint[];
} {
  const css = source.css.slice(0, 1_000_000).replace(/\/\*[\s\S]*?\*\//g, "");
  const customProperties: CssCustomProperty[] = [];
  for (const block of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectorRaw = (block[1] as string).trim().split(",").pop() ?? "";
    const selector = /:root|html|body/.test(selectorRaw)
      ? ":root"
      : selectorRaw.replace(/[^a-zA-Z0-9#._:\-[\]="' ]/g, "").slice(0, 80) ||
        "stylesheet";
    for (const decl of (block[2] as string).matchAll(
      /(--[a-zA-Z][a-zA-Z0-9-_]*)\s*:\s*([^;{}]+)/g,
    )) {
      const value = sanitizeCssValue(decl[2] as string);
      if (!value) continue;
      customProperties.push({
        name: decl[1] as string,
        value,
        selector,
        pageUrl: source.pageUrl,
        sourceUrl: source.sourceUrl,
      });
      if (customProperties.length >= 200) break;
    }
    if (customProperties.length >= 200) break;
  }
  const breakpoints: CssBreakpoint[] = [];
  for (const media of css.matchAll(/@media\s*([^{]+)\{/g)) {
    const condition = (media[1] as string).trim().slice(0, 200);
    for (const feature of condition.matchAll(
      /(max|min)-width\s*:\s*([\d.]+)(px|em|rem)/gi,
    )) {
      const amount = parseFloat(feature[2] as string);
      const valuePx = Math.round(
        (feature[3] as string).toLowerCase() === "px" ? amount : amount * 16,
      );
      breakpoints.push({
        feature: `${(feature[1] as string).toLowerCase()}-width` as
          "max-width" | "min-width",
        valuePx,
        pageUrl: source.pageUrl,
        sourceUrl: source.sourceUrl,
        condition,
      });
    }
  }
  return { customProperties, breakpoints };
}

function breakpointsFromCondition(
  condition: string,
  pageUrl: string,
): CssBreakpoint[] {
  return parseCssDesign({
    css: `@media ${condition} {}`,
    pageUrl,
  }).breakpoints;
}

/* --------------------------- observations --------------------------- */

interface AggregatedObservation extends RawDesignObservation {
  selectors: string[];
}

function aggregateObservations(
  snapshots: PageVisualSnapshot[],
): AggregatedObservation[] {
  const map = new Map<string, AggregatedObservation>();
  for (const snapshot of snapshots) {
    for (const obs of snapshot.observations) {
      const key = `${obs.property}|${obs.value}|${obs.context}`;
      const existing = map.get(key);
      if (existing) {
        existing.count += obs.count;
        if (
          existing.selectors.length < 5 &&
          !existing.selectors.includes(obs.selector)
        )
          existing.selectors.push(obs.selector);
      } else {
        map.set(key, {
          property: obs.property,
          value: obs.value,
          count: obs.count,
          context: obs.context,
          selectors: [obs.selector],
          evidence: {
            source: "computed-style",
            pageUrl: snapshot.pageUrl,
            selector: obs.selector,
            property: obs.property,
            viewport: snapshot.viewport,
          },
        });
      }
    }
  }
  return [...map.values()].sort((x, y) => y.count - x.count);
}

/* ------------------------------ tokens ------------------------------ */

interface ColorCluster {
  value: string;
  rgba: Rgba;
  count: number;
  variants: string[];
  /** key: `${property}|${context}` */
  usage: Map<
    string,
    { count: number; evidence: DesignEvidence; selectors: string[] }
  >;
}

function buildColorClusters(
  observations: AggregatedObservation[],
): ColorCluster[] {
  const exact = new Map<string, ColorCluster>();
  for (const obs of observations) {
    if (!["color", "background-color", "border-color"].includes(obs.property))
      continue;
    const normalized = normalizeColor(obs.value);
    if (!normalized) continue;
    const rgba = parseColor(normalized) as Rgba;
    let cluster = exact.get(normalized);
    if (!cluster) {
      cluster = {
        value: normalized,
        rgba,
        count: 0,
        variants: [],
        usage: new Map(),
      };
      exact.set(normalized, cluster);
    }
    cluster.count += obs.count;
    const usageKey = `${obs.property}|${obs.context}`;
    const usage = cluster.usage.get(usageKey);
    if (usage) {
      usage.count += obs.count;
      for (const s of obs.selectors)
        if (usage.selectors.length < 5 && !usage.selectors.includes(s))
          usage.selectors.push(s);
    } else {
      cluster.usage.set(usageKey, {
        count: obs.count,
        evidence: obs.evidence,
        selectors: [...obs.selectors],
      });
    }
  }
  // Fold near-duplicates into the most frequent representative.
  const sorted = [...exact.values()].sort((x, y) => y.count - x.count);
  const clusters: ColorCluster[] = [];
  for (const candidate of sorted) {
    const host = clusters.find(
      (c) =>
        Math.abs(c.rgba.a - candidate.rgba.a) < 0.05 &&
        colorDistance(c.rgba, candidate.rgba) <= 8,
    );
    if (host) {
      host.count += candidate.count;
      host.variants.push(candidate.value);
      for (const [key, usage] of candidate.usage) {
        const existing = host.usage.get(key);
        if (existing) existing.count += usage.count;
        else host.usage.set(key, usage);
      }
    } else {
      clusters.push(candidate);
    }
  }
  return clusters.sort((x, y) => y.count - x.count);
}

function usageOf(
  cluster: ColorCluster,
  property: string,
  contexts: string[],
): { count: number; evidence: DesignEvidence; selectors: string[] } | null {
  let best: {
    count: number;
    evidence: DesignEvidence;
    selectors: string[];
  } | null = null;
  for (const context of contexts) {
    const usage = cluster.usage.get(`${property}|${context}`);
    if (usage && (!best || usage.count > best.count)) best = usage;
  }
  return best;
}

function colorTokens(
  clusters: ColorCluster[],
  customProperties: CssCustomProperty[],
): DesignToken[] {
  const tokens: DesignToken[] = [];
  const named = new Set<string>();
  const varByColor = new Map<string, CssCustomProperty[]>();
  for (const prop of customProperties) {
    const normalized = normalizeColor(prop.value);
    if (!normalized) continue;
    const list = varByColor.get(normalized) ?? [];
    list.push(prop);
    varByColor.set(normalized, list);
  }
  const varsFor = (cluster: ColorCluster): CssCustomProperty[] => [
    ...(varByColor.get(cluster.value) ?? []),
    ...cluster.variants.flatMap((v) => varByColor.get(v) ?? []),
  ];
  const push = (
    cluster: ColorCluster,
    name: string,
    confidence: number,
    evidence: DesignEvidence,
    count: number,
  ): void => {
    if (tokens.some((t) => t.category === "color" && t.name === name)) return;
    named.add(cluster.value);
    tokens.push({
      category: "color",
      name,
      value: cluster.value,
      count,
      confidence: clamp01(confidence),
      evidence: {
        ...evidence,
        detail: {
          contexts: Object.fromEntries(
            [...cluster.usage.entries()].map(([k, u]) => [k, u.count]),
          ),
        },
      },
      variants: cluster.variants.length ? cluster.variants : undefined,
    });
  };
  const bestBy = (
    property: string,
    contexts: string[],
    exclude: Set<string> = new Set(),
  ): {
    cluster: ColorCluster;
    usage: NonNullable<ReturnType<typeof usageOf>>;
  } | null => {
    let best: {
      cluster: ColorCluster;
      usage: NonNullable<ReturnType<typeof usageOf>>;
    } | null = null;
    for (const cluster of clusters) {
      if (exclude.has(cluster.value)) continue;
      const usage = usageOf(cluster, property, contexts);
      if (usage && (!best || usage.count > best.usage.count))
        best = { cluster, usage };
    }
    return best;
  };

  // background: dominant body background (observed fact-ish).
  const background = bestBy("background-color", ["body"]);
  if (background)
    push(
      background.cluster,
      "background",
      0.92,
      background.usage.evidence,
      background.usage.count,
    );

  // text: dominant body/text color.
  const text = bestBy("color", ["body", "text"]);
  if (text)
    push(text.cluster, "text", 0.9, text.usage.evidence, text.usage.count);
  const headingText = bestBy(
    "color",
    ["heading"],
    new Set(text ? [text.cluster.value] : []),
  );
  if (headingText && headingText.usage.count >= 1)
    push(
      headingText.cluster,
      "text-heading",
      0.7,
      headingText.usage.evidence,
      headingText.usage.count,
    );

  // surface(s): frequent container backgrounds distinct from background.
  const surfaceExclude = new Set(background ? [background.cluster.value] : []);
  for (const [index, name] of ["surface", "surface-2"].entries()) {
    const surface = bestBy(
      "background-color",
      ["surface", "card", "header", "form", "navigation", "footer"],
      surfaceExclude,
    );
    if (!surface || surface.usage.count < 2) break;
    push(
      surface.cluster,
      name,
      index === 0 ? 0.74 : 0.62,
      surface.usage.evidence,
      surface.usage.count,
    );
    surfaceExclude.add(surface.cluster.value);
  }

  // border: dominant border color.
  const border = bestBy("border-color", [
    "card",
    "input",
    "surface",
    "button",
    "form",
    "text",
  ]);
  if (border)
    push(
      border.cluster,
      "border",
      0.8,
      border.usage.evidence,
      border.usage.count,
    );

  // accent / primary: CTA background or link color, saturated.
  const ctaCandidates = clusters
    .map((cluster) => {
      const button = usageOf(cluster, "background-color", ["button"]);
      const link = usageOf(cluster, "color", ["link"]);
      const usage = button ?? link;
      return usage ? { cluster, usage, viaButton: Boolean(button) } : null;
    })
    .filter(
      (c): c is NonNullable<typeof c> =>
        c !== null && saturationSpread(c.cluster.rgba) >= 40,
    )
    .sort((x, y) => y.usage.count - x.usage.count);
  const cta = ctaCandidates[0];
  if (cta) {
    const vars = varsFor(cta.cluster);
    const primaryVar = vars.find((v) => /primary|brand/i.test(v.name));
    const accentVar = vars.find((v) => /accent/i.test(v.name));
    const primaryClass = cta.usage.selectors.some((s) =>
      /primary|brand/i.test(s),
    );
    if (primaryVar) {
      push(
        cta.cluster,
        "primary",
        0.9,
        {
          source: "stylesheet",
          pageUrl: primaryVar.pageUrl,
          selector: primaryVar.selector,
          property: primaryVar.name,
          detail: { ctaEvidence: cta.usage.evidence },
        },
        cta.usage.count,
      );
    } else if (primaryClass && cta.viaButton) {
      push(cta.cluster, "primary", 0.76, cta.usage.evidence, cta.usage.count);
    } else if (accentVar) {
      push(
        cta.cluster,
        "accent",
        0.86,
        {
          source: "stylesheet",
          pageUrl: accentVar.pageUrl,
          selector: accentVar.selector,
          property: accentVar.name,
          detail: { ctaEvidence: cta.usage.evidence },
        },
        cta.usage.count,
      );
    } else {
      // No primary evidence: honest neutral classification.
      push(cta.cluster, "accent", 0.66, cta.usage.evidence, cta.usage.count);
    }
  }

  // semantic colors: only with variable-name or semantic-context proof.
  const semanticNames = ["success", "warning", "danger", "info"] as const;
  for (const name of semanticNames) {
    const pattern = name === "danger" ? /danger|error/i : new RegExp(name, "i");
    const byVar = clusters.find((c) =>
      varsFor(c).some((v) => pattern.test(v.name)),
    );
    if (byVar) {
      const prop = varsFor(byVar).find((v) =>
        pattern.test(v.name),
      ) as CssCustomProperty;
      push(
        byVar,
        name,
        0.88,
        {
          source: "stylesheet",
          pageUrl: prop.pageUrl,
          selector: prop.selector,
          property: prop.name,
        },
        byVar.count,
      );
      continue;
    }
    const byContext = bestBy("background-color", ["semantic"]);
    if (byContext && !named.has(byContext.cluster.value)) {
      const { r, g, b } = byContext.cluster.rgba;
      const hueMatches =
        (name === "success" && g > r && g > b) ||
        (name === "warning" && r > 180 && g > 100 && b < 100) ||
        (name === "danger" && r > g + 40 && r > b + 40) ||
        (name === "info" && b > r && b >= g);
      if (hueMatches)
        push(
          byContext.cluster,
          name,
          0.58,
          byContext.usage.evidence,
          byContext.usage.count,
        );
    }
  }

  // Remaining clusters stay raw and neutrally named.
  let index = 1;
  for (const cluster of clusters) {
    if (named.has(cluster.value)) continue;
    const strongest = [...cluster.usage.values()].sort(
      (x, y) => y.count - x.count,
    )[0];
    if (!strongest) continue;
    push(
      cluster,
      `color-${index++}`,
      0.45 + 0.3 * Math.min(1, cluster.count / 50),
      strongest.evidence,
      cluster.count,
    );
  }
  return tokens;
}

const pxValue = (value: string): number | null => {
  const match = /^(-?[\d.]+)px$/.exec(value.trim());
  return match ? parseFloat(match[1] as string) : null;
};

function scaleTokens(
  observations: AggregatedObservation[],
  property: string,
  category: DesignToken["category"],
  namePrefix: string,
  confidence: number,
): DesignToken[] {
  const byValue = new Map<
    string,
    { count: number; evidence: DesignEvidence; contexts: Set<string> }
  >();
  for (const obs of observations) {
    if (obs.property !== property) continue;
    const entry = byValue.get(obs.value) ?? {
      count: 0,
      evidence: obs.evidence,
      contexts: new Set<string>(),
    };
    entry.count += obs.count;
    entry.contexts.add(obs.context);
    byValue.set(obs.value, entry);
  }
  const entries = [...byValue.entries()].sort((x, y) => {
    const px = pxValue(x[0]);
    const py = pxValue(y[0]);
    if (px !== null && py !== null) return px - py;
    return y[1].count - x[1].count;
  });
  return entries.slice(0, 40).map(([value, entry], i) => ({
    category,
    name: `${namePrefix}-${i + 1}`,
    value,
    count: entry.count,
    confidence: clamp01(entry.count >= 3 ? confidence : confidence - 0.12),
    evidence: entry.evidence,
    metadata: { contexts: [...entry.contexts] },
  }));
}

function typographyTokens(
  observations: AggregatedObservation[],
): DesignToken[] {
  const tokens: DesignToken[] = [];
  // Font families by role context.
  const families = new Map<
    string,
    { count: number; evidence: DesignEvidence; contexts: Map<string, number> }
  >();
  for (const obs of observations) {
    if (obs.property !== "font-family") continue;
    const entry = families.get(obs.value) ?? {
      count: 0,
      evidence: obs.evidence,
      contexts: new Map<string, number>(),
    };
    entry.count += obs.count;
    entry.contexts.set(
      obs.context,
      (entry.contexts.get(obs.context) ?? 0) + obs.count,
    );
    families.set(obs.value, entry);
  }
  const sortedFamilies = [...families.entries()].sort(
    (x, y) => y[1].count - x[1].count,
  );
  sortedFamilies.slice(0, 12).forEach(([value, entry], i) => {
    const headingCount = entry.contexts.get("heading") ?? 0;
    const bodyCount =
      (entry.contexts.get("body") ?? 0) + (entry.contexts.get("text") ?? 0);
    const name =
      i === 0 && bodyCount >= headingCount
        ? "font-family-body"
        : headingCount > bodyCount
          ? "font-family-heading"
          : `font-family-${i + 1}`;
    tokens.push({
      category: "typography",
      name: tokens.some((t) => t.name === name) ? `font-family-${i + 1}` : name,
      value,
      count: entry.count,
      confidence: clamp01(entry.count >= 5 ? 0.92 : 0.78),
      evidence: entry.evidence,
      metadata: { contexts: Object.fromEntries(entry.contexts) },
    });
  });
  tokens.push(
    ...scaleTokens(observations, "font-size", "typography", "font-size", 0.95),
    ...scaleTokens(
      observations,
      "font-weight",
      "typography",
      "font-weight",
      0.95,
    ),
    ...scaleTokens(
      observations,
      "line-height",
      "typography",
      "line-height",
      0.9,
    ),
    ...scaleTokens(
      observations,
      "letter-spacing",
      "typography",
      "letter-spacing",
      0.9,
    ),
  );
  return tokens;
}

/* ------------------------- regions/components ------------------------ */

const classText = (c: CollectedCandidate): string => c.classes.join(" ");
const hasClass = (c: CollectedCandidate, pattern: RegExp): boolean =>
  pattern.test(classText(c));

function isHero(c: CollectedCandidate, snapshot: PageVisualSnapshot): number {
  if (hasClass(c, /(^|[-_])hero([-_]|$)/i) && c.visible) return 0.82;
  if (
    c.visible &&
    ["section", "div"].includes(c.tag) &&
    c.hasHeading &&
    c.boundingBox.y < snapshot.height &&
    c.boundingBox.height >= 240 &&
    c.boundingBox.width >= snapshot.width * 0.6
  )
    return 0.62;
  return 0;
}

function layoutRegions(snapshots: PageVisualSnapshot[]): LayoutRegion[] {
  const regions: LayoutRegion[] = [];
  const seen = new Set<string>();
  for (const snapshot of snapshots) {
    let ctaCount = 0;
    for (const c of snapshot.candidates) {
      let type: LayoutRegionType | null = null;
      let confidence = 0;
      let source: DesignEvidence["source"] = "dom-geometry";
      if (c.tag === "dialog" || c.role === "dialog") {
        if (!c.visible) continue; // only when safely observed
        type = "dialog";
        confidence = 0.95;
        source = "semantic-tag";
      } else if (c.tag === "header" || c.role === "banner") {
        type = "header";
        confidence = 0.92;
        source = "semantic-tag";
      } else if (c.tag === "nav" || c.role === "navigation") {
        type = "navigation";
        confidence = 0.92;
        source = "semantic-tag";
      } else if (hasClass(c, /navbar/i) && c.linkCount >= 2) {
        type = "navigation";
        confidence = 0.78;
      } else if (c.tag === "footer" || c.role === "contentinfo") {
        type = "footer";
        confidence = 0.92;
        source = "semantic-tag";
      } else if (c.tag === "main" || c.role === "main") {
        type = "main";
        confidence = 0.92;
        source = "semantic-tag";
      } else if (c.tag === "form") {
        type = "form";
        confidence = 0.95;
        source = "semantic-tag";
      } else if (isHero(c, snapshot) > 0) {
        type = "hero";
        confidence = isHero(c, snapshot);
      } else if (c.display === "grid" && c.childCount >= 3 && c.visible) {
        type = "grid";
        confidence = 0.85;
      } else if (
        (c.tag === "ul" || c.tag === "ol") &&
        c.childCount >= 3 &&
        c.visible
      ) {
        type = "list";
        confidence = 0.88;
        source = "semantic-tag";
      } else if (
        c.visible &&
        ctaCount < 3 &&
        (hasClass(c, /(^|[-_])cta([-_]|$)/i) ||
          ((c.tag === "button" || c.role === "button") &&
            c.boundingBox.y < snapshot.height))
      ) {
        type = "cta";
        confidence = hasClass(c, /cta/i) ? 0.78 : 0.62;
        ctaCount += 1;
      }
      if (!type) continue;
      const key = `${snapshot.pageUrl}|${snapshot.viewport}|${type}|${c.selector}`;
      if (seen.has(key)) continue;
      seen.add(key);
      regions.push({
        type,
        pageUrl: snapshot.pageUrl,
        viewport: snapshot.viewport,
        selector: c.selector,
        boundingBox: c.boundingBox,
        layout: {
          display: c.display,
          position: c.position,
          flexDirection: c.display.includes("flex")
            ? c.flexDirection
            : undefined,
          gridTemplateColumns:
            c.display === "grid" ? c.gridTemplateColumns : undefined,
          gap: c.gap && c.gap !== "normal" ? c.gap : undefined,
        },
        confidence: clamp01(confidence),
        evidence: {
          source,
          pageUrl: snapshot.pageUrl,
          selector: c.selector,
          viewport: snapshot.viewport,
          detail: { visible: c.visible, childCount: c.childCount },
        },
      });
      if (
        type === "grid" &&
        hasClass(c, /cards/i) &&
        regions.length < MAX_REGIONS
      ) {
        const cardsKey = `${snapshot.pageUrl}|${snapshot.viewport}|cards|${c.selector}`;
        if (!seen.has(cardsKey)) {
          seen.add(cardsKey);
          regions.push({
            ...(regions[regions.length - 1] as LayoutRegion),
            type: "cards",
            confidence: clamp01(0.8),
          });
        }
      }
      if (regions.length >= MAX_REGIONS) return regions;
    }
  }
  return regions;
}

function componentType(
  c: CollectedCandidate,
  snapshot: PageVisualSnapshot,
): { type: ComponentPatternType; confidence: number } | null {
  if (!c.visible) return null;
  if (
    c.tag === "button" ||
    c.role === "button" ||
    (c.tag === "input" && ["submit", "button"].includes(c.inputType))
  )
    return { type: "button", confidence: 0.95 };
  if (c.tag === "a" && hasClass(c, /(^|[-_])(btn|button|cta)([-_]|$)/i))
    return { type: "button", confidence: 0.8 };
  if (c.tag === "nav" || (hasClass(c, /navbar/i) && c.linkCount >= 2))
    return { type: "navbar", confidence: c.tag === "nav" ? 0.92 : 0.78 };
  if (c.tag === "footer" || c.role === "contentinfo")
    return { type: "footer", confidence: 0.92 };
  if (c.tag === "form") return { type: "form", confidence: 0.95 };
  if (["input", "select", "textarea"].includes(c.tag))
    return { type: "input", confidence: 0.95 };
  if (hasClass(c, /(^|[-_])(badge|chip|tag)([-_]|$)/i))
    return { type: "badge", confidence: 0.8 };
  const hero = isHero(c, snapshot);
  if (hero > 0) return { type: "hero", confidence: hero };
  if (hasClass(c, /(^|[-_])card([-_]|$)/i))
    return { type: "card", confidence: 0.84 };
  if (
    c.tag === "article" &&
    (c.styles["box-shadow"] !== "none" ||
      (c.styles["border-radius"] !== "0px" && c.styles.padding !== "0px"))
  )
    return { type: "card", confidence: 0.62 };
  return null;
}

function componentPatterns(
  snapshots: PageVisualSnapshot[],
): ComponentPattern[] {
  const patterns = new Map<string, ComponentPattern>();
  for (const snapshot of snapshots) {
    for (const c of snapshot.candidates) {
      const classified = componentType(c, snapshot);
      if (!classified) continue;
      const classSignature = c.classes
        .map((cls) => cls.replace(/\d+/g, "#"))
        .sort()
        .join(".");
      const signature = [
        classified.type,
        c.tag,
        classSignature,
        c.styles["background-color"],
        c.styles["border-radius"],
        c.styles.padding,
        c.styles["font-size"],
      ].join("|");
      const existing = patterns.get(signature);
      if (existing) {
        existing.count += 1;
        if (existing.examples.length < 3)
          existing.examples.push({
            pageUrl: snapshot.pageUrl,
            viewport: snapshot.viewport,
            selector: c.selector,
            boundingBox: c.boundingBox,
          });
        existing.confidence = clamp01(
          Math.max(existing.confidence, classified.confidence) +
            (existing.count >= 3 ? 0.03 : 0),
        );
      } else if (patterns.size < MAX_COMPONENT_PATTERNS) {
        const hint = c.classes.find((cls) =>
          /primary|secondary|danger|success|ghost|outline/i.test(cls),
        );
        patterns.set(signature, {
          type: classified.type,
          name: hint
            ? `${classified.type}-${hint.toLowerCase().replace(/[^a-z-]/g, "")}`
            : classified.type,
          inferred: true,
          label: "inferred visual pattern",
          count: 1,
          examples: [
            {
              pageUrl: snapshot.pageUrl,
              viewport: snapshot.viewport,
              selector: c.selector,
              boundingBox: c.boundingBox,
            },
          ],
          computedStyles: { ...c.styles },
          confidence: clamp01(classified.confidence),
          evidence: {
            source:
              classified.confidence >= 0.9 ? "semantic-tag" : "dom-geometry",
            pageUrl: snapshot.pageUrl,
            selector: c.selector,
            viewport: snapshot.viewport,
            detail: { inferred: true },
          },
        });
      }
    }
  }
  const list = [...patterns.values()].sort(
    (x, y) => y.count - x.count || x.type.localeCompare(y.type),
  );
  // Disambiguate repeated names (button, button -> button-1, button-2),
  // keeping explicit hint names such as button-primary untouched.
  const nameCounts = new Map<string, number>();
  for (const pattern of list)
    nameCounts.set(pattern.name, (nameCounts.get(pattern.name) ?? 0) + 1);
  const seenNames = new Map<string, number>();
  for (const pattern of list) {
    if ((nameCounts.get(pattern.name) ?? 0) > 1) {
      const n = (seenNames.get(pattern.name) ?? 0) + 1;
      seenNames.set(pattern.name, n);
      pattern.name = `${pattern.name}-${n}`;
    }
  }
  return list;
}

/* ---------------------------- responsive ----------------------------- */

const gridColumns = (value: string): number =>
  !value || value === "none" ? 0 : value.split(/\s+/).filter(Boolean).length;

function responsiveAnalysis(
  snapshots: PageVisualSnapshot[],
  regions: LayoutRegion[],
  components: ComponentPattern[],
): ResponsivePageAnalysis[] {
  void components;
  const byPage = new Map<string, Map<string, PageVisualSnapshot>>();
  for (const snapshot of snapshots) {
    const viewports = byPage.get(snapshot.pageUrl) ?? new Map();
    viewports.set(snapshot.viewport, snapshot);
    byPage.set(snapshot.pageUrl, viewports);
  }
  const results: ResponsivePageAnalysis[] = [];
  for (const [pageUrl, viewports] of byPage) {
    const desktop = viewports.get("desktop");
    const mobile = viewports.get("mobile");
    if (!desktop || !mobile) continue;
    const changes: ResponsiveChange[] = [];
    const evidence = (selector?: string): DesignEvidence => ({
      source: "viewport-comparison",
      pageUrl,
      selector,
      detail: { desktopViewport: "desktop", mobileViewport: "mobile" },
    });

    // Navigation visibility / collapse.
    const navOf = (s: PageVisualSnapshot) =>
      s.candidates.find((c) => c.tag === "nav" || c.role === "navigation");
    const desktopNav = navOf(desktop);
    const mobileNav = navOf(mobile);
    if (desktopNav && mobileNav && desktopNav.visible !== mobileNav.visible) {
      changes.push({
        kind: "navigation",
        selector: mobileNav.selector,
        property: "visibility",
        desktop: desktopNav.visible ? "visible" : "hidden",
        mobile: mobileNav.visible ? "visible" : "hidden",
        confidence: 0.92,
        evidence: evidence(mobileNav.selector),
      });
    } else if (
      desktopNav &&
      mobileNav &&
      desktopNav.visible &&
      mobileNav.visible &&
      Math.abs(desktopNav.boundingBox.height - mobileNav.boundingBox.height) >=
        24
    ) {
      changes.push({
        kind: "navigation",
        selector: mobileNav.selector,
        property: "height",
        desktop: `${desktopNav.boundingBox.height}px`,
        mobile: `${mobileNav.boundingBox.height}px`,
        confidence: 0.85,
        evidence: evidence(mobileNav.selector),
      });
    }

    // Region presence per type.
    const regionTypes = (viewport: string) =>
      new Set(
        regions
          .filter((r) => r.pageUrl === pageUrl && r.viewport === viewport)
          .map((r) => r.type),
      );
    const desktopRegions = regionTypes("desktop");
    const mobileRegions = regionTypes("mobile");
    for (const type of new Set([...desktopRegions, ...mobileRegions])) {
      if (type === "navigation") continue; // covered above
      const inDesktop = desktopRegions.has(type);
      const inMobile = mobileRegions.has(type);
      if (inDesktop !== inMobile) {
        changes.push({
          kind: "region-visibility",
          property: `region:${type}`,
          desktop: inDesktop ? "present" : "absent",
          mobile: inMobile ? "present" : "absent",
          confidence: 0.85,
          evidence: evidence(),
        });
      }
    }

    // Grid column changes for matching selectors.
    const mobileBySelector = new Map(
      mobile.candidates.map((c) => [c.selector, c]),
    );
    for (const c of desktop.candidates) {
      if (c.display !== "grid") continue;
      const counterpart = mobileBySelector.get(c.selector);
      if (!counterpart) continue;
      const from = gridColumns(c.gridTemplateColumns);
      const to = gridColumns(counterpart.gridTemplateColumns);
      if (from > 0 && to > 0 && from !== to) {
        changes.push({
          kind: "grid-columns",
          selector: c.selector,
          property: "grid-template-columns",
          desktop: `${from} columns (${c.gridTemplateColumns})`,
          mobile: `${to} columns (${counterpart.gridTemplateColumns})`,
          confidence: 0.92,
          evidence: evidence(c.selector),
        });
      }
    }

    // Visible component counts per type.
    const countByType = (s: PageVisualSnapshot) => {
      const counts = new Map<string, number>();
      for (const c of s.candidates) {
        const classified = componentType(c, s);
        if (classified)
          counts.set(classified.type, (counts.get(classified.type) ?? 0) + 1);
      }
      return counts;
    };
    const desktopCounts = countByType(desktop);
    const mobileCounts = countByType(mobile);
    for (const type of new Set([
      ...desktopCounts.keys(),
      ...mobileCounts.keys(),
    ])) {
      const from = desktopCounts.get(type) ?? 0;
      const to = mobileCounts.get(type) ?? 0;
      if (from !== to) {
        changes.push({
          kind: "component-count",
          property: `component:${type}`,
          desktop: `${from} visible`,
          mobile: `${to} visible`,
          confidence: 0.8,
          evidence: evidence(),
        });
      }
    }

    // Typography scaling.
    if (
      desktop.headingFontSize &&
      mobile.headingFontSize &&
      desktop.headingFontSize !== mobile.headingFontSize
    ) {
      changes.push({
        kind: "typography",
        property: "heading font-size",
        desktop: desktop.headingFontSize,
        mobile: mobile.headingFontSize,
        confidence: 0.92,
        evidence: evidence(),
      });
    }
    if (
      desktop.bodyFontSize &&
      mobile.bodyFontSize &&
      desktop.bodyFontSize !== mobile.bodyFontSize
    ) {
      changes.push({
        kind: "typography",
        property: "body font-size",
        desktop: desktop.bodyFontSize,
        mobile: mobile.bodyFontSize,
        confidence: 0.92,
        evidence: evidence(),
      });
    }

    // Horizontal overflow observed on mobile.
    if (mobile.scrollWidth > mobile.width + 1) {
      changes.push({
        kind: "horizontal-overflow",
        property: "scrollWidth",
        desktop: `${desktop.scrollWidth}px / ${desktop.width}px viewport`,
        mobile: `${mobile.scrollWidth}px / ${mobile.width}px viewport`,
        confidence: 0.95,
        evidence: evidence(),
      });
    }

    results.push({ pageUrl, changes });
  }
  return results;
}

/* ------------------------------ analyze ------------------------------ */

export function analyzeDesign(input: AnalyzeInput): {
  design: DesignAnalysis;
  warnings: ManifestWarning[];
} {
  const warnings: ManifestWarning[] = [];
  const observations = aggregateObservations(input.snapshots);

  const customProperties: CssCustomProperty[] = [];
  const breakpoints: CssBreakpoint[] = [];
  for (const source of input.cssSources) {
    const parsed = parseCssDesign(source);
    customProperties.push(...parsed.customProperties);
    breakpoints.push(...parsed.breakpoints);
  }
  for (const snapshot of input.snapshots) {
    for (const condition of snapshot.mediaQueries) {
      breakpoints.push(
        ...breakpointsFromCondition(condition, snapshot.pageUrl),
      );
    }
  }
  // Dedupe custom properties by name+value, keep first evidence.
  const dedupedVars = [
    ...new Map(
      customProperties.map((p) => [`${p.name}|${p.value}`, p]),
    ).values(),
  ];

  const tokens: DesignToken[] = [];
  tokens.push(...colorTokens(buildColorClusters(observations), dedupedVars));
  tokens.push(...typographyTokens(observations));
  // Spacing merges padding/margin/gap observations into one scale.
  const spacingObs = observations
    .filter((o) => ["padding", "margin", "gap"].includes(o.property))
    .map((o) => ({ ...o, property: "spacing" }));
  tokens.push(...scaleTokens(spacingObs, "spacing", "spacing", "spacing", 0.9));
  tokens.push(
    ...scaleTokens(observations, "border-radius", "radius", "radius", 0.9),
  );
  tokens.push(
    ...scaleTokens(observations, "box-shadow", "shadow", "shadow", 0.85),
  );

  // Breakpoints (observed media queries only).
  const breakpointCounts = new Map<
    string,
    { bp: CssBreakpoint; count: number }
  >();
  for (const bp of breakpoints) {
    const key = `${bp.feature}|${bp.valuePx}`;
    const entry = breakpointCounts.get(key);
    if (entry) entry.count += 1;
    else breakpointCounts.set(key, { bp, count: 1 });
  }
  for (const { bp, count } of [...breakpointCounts.values()].sort(
    (x, y) => x.bp.valuePx - y.bp.valuePx,
  )) {
    tokens.push({
      category: "breakpoint",
      name: `${bp.feature}-${bp.valuePx}`,
      value: `${bp.valuePx}px`,
      count,
      confidence: 0.95,
      evidence: {
        source: "media-query",
        pageUrl: bp.pageUrl,
        property: bp.feature,
        detail: { condition: bp.condition, sourceUrl: bp.sourceUrl },
      },
    });
  }

  // CSS custom properties, original names/values preserved.
  const varCounts = new Map<string, number>();
  for (const prop of customProperties)
    varCounts.set(prop.name, (varCounts.get(prop.name) ?? 0) + 1);
  for (const prop of dedupedVars.slice(0, 100)) {
    tokens.push({
      category: "css-variable",
      name: prop.name,
      value: prop.value,
      count: varCounts.get(prop.name) ?? 1,
      confidence: 0.97,
      evidence: {
        source: prop.sourceUrl ? "stylesheet" : "inline-style",
        pageUrl: prop.pageUrl,
        selector: prop.selector,
        property: prop.name,
        detail: { sourceUrl: prop.sourceUrl },
      },
    });
  }

  const regions = layoutRegions(input.snapshots);
  const components = componentPatterns(input.snapshots);
  const responsive = responsiveAnalysis(input.snapshots, regions, components);

  const truncated = input.snapshots.some((s) => s.truncated);
  if (truncated) {
    warnings.push({
      code: "VISUAL_ANALYSIS_TRUNCATED",
      message:
        "Visual analysis hit element/candidate caps on at least one page; design output is partial.",
    });
  }
  if (observations.length > MAX_RAW_OBSERVATIONS) {
    warnings.push({
      code: "VISUAL_OBSERVATIONS_CAPPED",
      message: `Raw design observations capped at ${MAX_RAW_OBSERVATIONS} (had ${observations.length}).`,
    });
  }
  if (tokens.length > MAX_TOKENS) {
    warnings.push({
      code: "VISUAL_TOKENS_CAPPED",
      message: `Design tokens capped at ${MAX_TOKENS} (had ${tokens.length}).`,
    });
  }

  const cappedTokens = tokens.slice(0, MAX_TOKENS);
  const design: DesignAnalysis = {
    status: truncated ? "partial" : "complete",
    mode: input.mode,
    tokens: cappedTokens,
    components,
    layoutRegions: regions,
    responsive,
    observations: {
      kind: "raw-frequency",
      colors: input.colors,
      fonts: input.fonts,
      raw: observations.slice(0, MAX_RAW_OBSERVATIONS).map((o) => ({
        property: o.property,
        value: o.value,
        count: o.count,
        context: o.context,
        evidence: o.evidence,
      })),
    },
    summary: {
      tokens: cappedTokens.length,
      components: components.length,
      layoutRegions: regions.length,
      responsiveChanges: responsive.reduce((n, r) => n + r.changes.length, 0),
      pagesAnalyzed: new Set(input.snapshots.map((s) => s.pageUrl)).size,
      viewportsAnalyzed: [...new Set(input.snapshots.map((s) => s.viewport))],
    },
  };
  return { design, warnings };
}
