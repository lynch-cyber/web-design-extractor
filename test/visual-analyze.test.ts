import { describe, expect, it } from "vitest";
import {
  analyzeDesign,
  normalizeColor,
  parseColor,
  parseCssDesign,
} from "../src/visual/analyze.js";
import type { PageVisualSnapshot } from "../src/visual/collect.js";

const snapshot = (
  overrides: Partial<PageVisualSnapshot> = {},
): PageVisualSnapshot => ({
  pageUrl: "https://example.com/",
  viewport: "desktop",
  width: 1440,
  height: 900,
  scrollWidth: 1440,
  elementCount: 10,
  truncated: false,
  observations: [
    {
      property: "background-color",
      value: "rgb(248, 250, 252)",
      count: 1,
      context: "body",
      selector: "body",
    },
    {
      property: "color",
      value: "rgb(17, 24, 39)",
      count: 20,
      context: "text",
      selector: "p",
    },
    {
      property: "background-color",
      value: "rgb(124, 58, 237)",
      count: 3,
      context: "button",
      selector: "button.cta-main",
    },
    {
      property: "background-color",
      value: "rgb(126, 60, 238)",
      count: 1,
      context: "button",
      selector: "button.cta-main",
    },
  ],
  candidates: [],
  inlineCss: [],
  mediaQueries: [],
  bodyFontSize: "16px",
  headingFontSize: "40px",
  ...overrides,
});

const analyze = (snapshots: PageVisualSnapshot[], css: string[] = []) =>
  analyzeDesign({
    snapshots,
    cssSources: css.map((text) => ({
      css: text,
      pageUrl: "https://example.com/",
      sourceUrl: "https://example.com/style.css",
    })),
    mode: "visual",
    colors: [],
    fonts: [],
  }).design;

describe("visual analyzer (unit)", () => {
  it("normalizes colors to hex/rgba and rejects junk", () => {
    expect(normalizeColor("rgb(37, 99, 235)")).toBe("#2563eb");
    expect(normalizeColor("#2563EB")).toBe("#2563eb");
    expect(normalizeColor("rgba(37, 99, 235, 0.5)")).toBe(
      "rgba(37, 99, 235, 0.5)",
    );
    expect(normalizeColor("hsl(221.2, 83.2%, 53.3%)")).toBe("#2563eb");
    expect(normalizeColor("transparent")).toBeNull();
    expect(parseColor("not-a-color")).toBeNull();
  });

  it("does NOT label a CTA color primary without explicit evidence", () => {
    const design = analyze([snapshot()]);
    const names = design.tokens.map((t) => t.name);
    expect(names).not.toContain("primary");
    const accent = design.tokens.find((t) => t.name === "accent");
    expect(accent?.value).toBe("#7c3aed");
    expect(accent?.confidence).toBeLessThan(0.75);
    expect(accent?.evidence.selector).toContain("cta-main");
    // Near-duplicate folded into the cluster as a variant.
    expect(accent?.variants).toContain("#7e3cee");
    expect(design.tokens.find((t) => t.name === "background")?.value).toBe(
      "#f8fafc",
    );
    expect(design.tokens.find((t) => t.name === "text")?.value).toBe("#111827");
    // Raw observations retained regardless of classification.
    expect(design.observations.raw.length).toBeGreaterThan(0);
    for (const token of design.tokens) {
      expect(token.confidence).toBeGreaterThan(0);
      expect(token.confidence).toBeLessThanOrEqual(1);
      expect(token.evidence.pageUrl).toBeTruthy();
    }
  });

  it("labels primary only with a --brand/--primary variable as evidence", () => {
    const design = analyze(
      [snapshot()],
      [":root { --brand-primary: #7c3aed; --space-md: 16px; }"],
    );
    const primary = design.tokens.find((t) => t.name === "primary");
    expect(primary?.value).toBe("#7c3aed");
    expect(primary?.confidence).toBeGreaterThanOrEqual(0.85);
    expect(primary?.evidence.property).toBe("--brand-primary");
    const variable = design.tokens.find((t) => t.name === "--brand-primary");
    expect(variable?.category).toBe("css-variable");
    expect(variable?.value).toBe("#7c3aed");
  });

  it("parses breakpoints and custom properties from CSS, stripping comments/markup", () => {
    const parsed = parseCssDesign({
      css: `/* --evil: <script> */ :root { --ink: #111827; }
            @media (max-width: 768px) { .x { color: red; } }
            @media (min-width: 64em) { .y { color: blue; } }`,
      pageUrl: "https://example.com/",
    });
    expect(parsed.customProperties.map((p) => p.name)).toEqual(["--ink"]);
    expect(parsed.breakpoints).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ feature: "max-width", valuePx: 768 }),
        expect.objectContaining({ feature: "min-width", valuePx: 1024 }),
      ]),
    );
  });

  it("reports truncated snapshots as partial with a warning", () => {
    const { design, warnings } = analyzeDesign({
      snapshots: [snapshot({ truncated: true })],
      cssSources: [],
      mode: "visual",
      colors: [],
      fonts: [],
    });
    expect(design.status).toBe("partial");
    expect(warnings.some((w) => w.code === "VISUAL_ANALYSIS_TRUNCATED")).toBe(
      true,
    );
  });
});
