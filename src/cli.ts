#!/usr/bin/env node
import { extractWebsite } from "./core/extract.js";

function usage(): string {
  return [
    "Usage: wde extract <url> [--out <dir>] [options]",
    "",
    "Options:",
    "  --out <dir>               Output folder (ZIP written next to it)",
    "  --mode <quick|deep|visual>  quick=1 page, deep/visual crawl (default visual);",
    "                            visual analysis: visual/quick measure desktop+mobile,",
    "                            deep measures desktop per page + mobile first page",
    "  --max-pages <n>           Crawl page cap for deep/visual (default 5)",
    "  --max-depth <n>           Crawl link depth cap (default 2)",
    "  --crawl-external          Also follow links to other origins (opt-in)",
    "  --no-external-assets      Skip assets hosted on other origins (CDN)",
    "  --no-scroll               Do not scroll (lazy assets may be missed)",
    "  --no-screenshots          Skip desktop/mobile screenshots",
    "  --max-asset-mb <n>        Per-asset size limit (default 25)",
    "  --max-total-mb <n>        Total asset size limit (default 200)",
    "  --allow-private-target <host:port>",
    "                            Allow ONE private origin (repeatable), e.g.",
    "                            a local fixture. Everything else stays blocked.",
    "  --allow-private-targets   DANGEROUS: allow ALL private/loopback targets.",
    "                            Only for local test fixtures. This disables",
    "                            the SSRF protection for target addresses.",
    "",
    "Example:",
    "  npm run extract -- https://example.com --out ./output/example",
  ].join("\n");
}

async function main(argv: string[]): Promise<number> {
  const args = argv[0] === "extract" ? argv.slice(1) : argv;
  let url: string | undefined;
  let outDir: string | undefined;
  let scrollPage = true;
  let screenshots = true;
  let allowPrivateTargets: boolean | string[] = false;
  let maxAssetBytes: number | undefined;
  let maxTotalBytes: number | undefined;
  let mode: "quick" | "deep" | "visual" | undefined;
  let maxPages: number | undefined;
  let maxDepth: number | undefined;
  let crawlExternal = false;
  let includeExternalAssets = true;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    switch (arg) {
      case "--out":
        outDir = args[++i];
        break;
      case "--mode": {
        const value = args[++i];
        if (value !== "quick" && value !== "deep" && value !== "visual") {
          console.error("--mode must be quick, deep or visual");
          return 2;
        }
        mode = value;
        break;
      }
      case "--max-pages":
        maxPages = Number(args[++i]);
        break;
      case "--max-depth":
        maxDepth = Number(args[++i]);
        break;
      case "--crawl-external":
        crawlExternal = true;
        break;
      case "--no-external-assets":
        includeExternalAssets = false;
        break;
      case "--no-scroll":
        scrollPage = false;
        break;
      case "--no-screenshots":
        screenshots = false;
        break;
      case "--allow-private-targets":
        allowPrivateTargets = true;
        break;
      case "--allow-private-target": {
        const entry = args[++i];
        if (!entry) {
          console.error("--allow-private-target requires a host:port value");
          return 2;
        }
        allowPrivateTargets = [
          ...(Array.isArray(allowPrivateTargets) ? allowPrivateTargets : []),
          entry,
        ];
        break;
      }
      case "--max-asset-mb":
        maxAssetBytes = Number(args[++i]) * 1_000_000;
        break;
      case "--max-total-mb":
        maxTotalBytes = Number(args[++i]) * 1_000_000;
        break;
      case "-h":
      case "--help":
        console.log(usage());
        return 0;
      default:
        if (arg.startsWith("-")) {
          console.error(`Unknown option: ${arg}\n\n${usage()}`);
          return 2;
        }
        url ??= arg;
    }
  }

  if (!url) {
    console.error(usage());
    return 2;
  }
  if (!outDir) {
    const host = (() => {
      try {
        return new URL(url).hostname.replace(/[^a-z0-9.-]+/gi, "-");
      } catch {
        return "site";
      }
    })();
    outDir = `./output/${host}`;
  }
  if (allowPrivateTargets === true) {
    console.error(
      "WARNING: --allow-private-targets is ON. SSRF target protection is " +
        "disabled; only use this against local test fixtures you control.",
    );
  } else if (Array.isArray(allowPrivateTargets)) {
    console.error(
      `WARNING: private target(s) allowlisted: ${allowPrivateTargets.join(", ")}. ` +
        "Only use this against local test fixtures you control.",
    );
  }

  const result = await extractWebsite(url, {
    outDir,
    mode,
    maxPages,
    maxDepth,
    crawlExternal,
    includeExternalAssets,
    scrollPage,
    screenshots,
    allowPrivateTargets,
    maxAssetBytes,
    maxTotalBytes,
  });
  const m = result.manifest;
  console.log(`Extracted ${m.finalUrl} (${m.title || "untitled"})`);
  console.log(
    `Pages: ${m.summary.pagesVisited} visited, ${m.summary.pagesSkipped} skipped`,
  );
  console.log(
    `Assets: ${m.summary.assetsDownloaded} downloaded ` +
      `(${JSON.stringify(m.summary.byType)}), ${m.summary.assetsFailed} failed, ` +
      `${m.summary.totalAssetBytes} bytes, ${m.summary.blockedRequests} requests blocked`,
  );
  console.log(
    `Screenshots: ${m.screenshots.map((s) => s.localPath).join(", ") || "none"}`,
  );
  console.log(
    `Design (${m.design.status}, mode ${m.design.mode}): ` +
      `${m.design.summary.tokens} tokens, ` +
      `${m.design.summary.components} inferred component patterns, ` +
      `${m.design.summary.layoutRegions} layout regions, ` +
      `${m.design.summary.responsiveChanges} responsive changes ` +
      `(see manifest.design / design-system/*.json)`,
  );
  console.log(`Output folder: ${result.outDir}`);
  console.log(`ZIP: ${result.zipPath}`);
  return 0;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(
      `Extraction failed: ${error instanceof Error ? error.message : error}`,
    );
    process.exit(1);
  },
);
