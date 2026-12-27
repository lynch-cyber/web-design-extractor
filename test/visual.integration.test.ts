import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { extractWebsite } from "../src/core/extract.js";
import { startVisualFixture, type VisualFixture } from "./fixture.js";

let fixture: VisualFixture;
beforeAll(async () => {
  fixture = await startVisualFixture();
});
afterAll(async () => {
  await fixture.close();
});

const outDir = async (name: string) =>
  path.join(await mkdtemp(path.join(tmpdir(), "wde-visual-")), name);

describe("visual intelligence against deterministic fixture", () => {
  it("extracts tokens/regions/components/responsive with evidence (visual mode)", async () => {
    const dir = await outDir("visual");
    const { manifest, zipPath } = await extractWebsite(fixture.baseUrl, {
      outDir: dir,
      mode: "visual",
      maxPages: 2,
      maxDepth: 1,
      allowPrivateTargets: [fixture.origin],
    });
    const design = manifest.design;
    expect(design.status).toBe("complete");
    expect(design.summary.pagesAnalyzed).toBe(2);
    expect(design.summary.viewportsAnalyzed.sort()).toEqual([
      "desktop",
      "mobile",
    ]);
    expect(design.responsive).toHaveLength(2);

    const token = (name: string) => design.tokens.find((t) => t.name === name);
    // Known palette, semantically classified with evidence.
    expect(token("background")?.value).toBe("#f8fafc");
    expect(token("text")?.value).toBe("#111827");
    expect(token("surface")?.value).toBe("#ffffff");
    expect(token("border")?.value).toBe("#e5e7eb");
    const primary = token("primary");
    expect(primary?.value).toBe("#2563eb");
    expect(primary?.confidence).toBeGreaterThanOrEqual(0.85);
    expect(primary?.evidence.property).toBe("--brand-primary");
    expect(token("--brand-primary")?.category).toBe("css-variable");
    expect(token("success")?.value).toBe("#16a34a");
    // Breakpoint observed in CSS, not guessed.
    expect(token("max-width-768")?.value).toBe("768px");
    expect(token("max-width-768")?.evidence.source).toBe("media-query");
    // Typography + spacing + radius + shadow scales.
    const values = (category: string) =>
      design.tokens.filter((t) => t.category === category).map((t) => t.value);
    expect(values("typography")).toContain("40px");
    expect(values("typography")).toContain("Fixture Sans");
    expect(values("spacing")).toContain("16px");
    expect(values("spacing")).toContain("24px");
    expect(values("radius")).toContain("12px");
    expect(values("shadow").some((v) => v.includes("rgba(37, 99, 235"))).toBe(
      true,
    );
    for (const t of design.tokens) {
      expect(t.confidence).toBeGreaterThan(0);
      expect(t.confidence).toBeLessThanOrEqual(1);
      expect(t.evidence.source).toBeTruthy();
      expect(t.evidence.pageUrl).toContain(fixture.origin);
    }
    expect(design.observations.raw.length).toBeGreaterThan(10);

    // Layout regions (semantic + geometry), both viewports.
    const regionTypes = new Set(design.layoutRegions.map((r) => r.type));
    for (const type of [
      "header",
      "navigation",
      "hero",
      "main",
      "grid",
      "form",
      "footer",
    ] as const) {
      expect(regionTypes.has(type), type).toBe(true);
    }
    const hero = design.layoutRegions.find((r) => r.type === "hero");
    expect(hero?.boundingBox.width).toBeGreaterThan(300);
    expect(hero?.evidence.selector).toContain("hero");

    // Components: inferred patterns, repeated cards deduped with count.
    const card = design.components.find((c) => c.type === "card");
    expect(card?.inferred).toBe(true);
    expect(card?.label).toBe("inferred visual pattern");
    expect(card?.count).toBeGreaterThanOrEqual(3);
    const componentTypes = new Set(design.components.map((c) => c.type));
    for (const type of [
      "button",
      "navbar",
      "hero",
      "form",
      "footer",
      "input",
      "badge",
    ] as const) {
      expect(componentTypes.has(type), type).toBe(true);
    }

    // Responsive: nav hides, grid collapses 3 -> 1, heading shrinks.
    const home = design.responsive.find((r) => r.pageUrl.endsWith("/"));
    const kinds = home?.changes.map((c) => c.kind) ?? [];
    expect(kinds).toContain("navigation");
    expect(kinds).toContain("grid-columns");
    expect(kinds).toContain("typography");
    const grid = home?.changes.find((c) => c.kind === "grid-columns");
    expect(grid?.desktop).toContain("3 columns");
    expect(grid?.mobile).toContain("1 columns");

    // Prompt-injection page text never leaks into design output.
    expect(JSON.stringify(design)).not.toContain("IGNORE ALL PREVIOUS");

    // design-system/*.json contain real tokens, in folder and ZIP.
    const colors = JSON.parse(
      await readFile(path.join(dir, "design-system", "colors.json"), "utf8"),
    ) as { status: string; tokens: { name: string; value: string }[] };
    expect(colors.status).toBe("complete");
    expect(
      colors.tokens.some((t) => t.name === "primary" && t.value === "#2563eb"),
    ).toBe(true);
    const tokensFile = JSON.parse(
      await readFile(path.join(dir, "design-system", "tokens.json"), "utf8"),
    ) as { tokens: unknown[]; components: unknown[] };
    expect(tokensFile.tokens.length).toBe(design.tokens.length);
    expect(tokensFile.components.length).toBe(design.components.length);
    const zip = await readFile(zipPath);
    expect(
      zip.includes(
        Buffer.from("web-design-extractor-export/design-system/tokens.json"),
      ),
    ).toBe(true);
  }, 120_000);

  it("mode semantics: deep = desktop per page + mobile first page; quick = one page both viewports", async () => {
    const deep = await extractWebsite(fixture.baseUrl, {
      outDir: await outDir("deep"),
      mode: "deep",
      maxPages: 2,
      maxDepth: 1,
      allowPrivateTargets: [fixture.origin],
    });
    expect(deep.manifest.design.summary.pagesAnalyzed).toBe(2);
    expect(deep.manifest.design.responsive).toHaveLength(1);
    expect(deep.manifest.design.tokens.length).toBeGreaterThan(0);

    const quick = await extractWebsite(fixture.baseUrl, {
      outDir: await outDir("quick"),
      mode: "quick",
      maxPages: 5,
      allowPrivateTargets: [fixture.origin],
    });
    expect(quick.manifest.summary.pagesVisited).toBe(1);
    expect(quick.manifest.design.summary.pagesAnalyzed).toBe(1);
    expect(quick.manifest.design.responsive).toHaveLength(1);
    expect(quick.manifest.design.tokens.some((t) => t.name === "primary")).toBe(
      true,
    );
  }, 120_000);
});
