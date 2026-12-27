#!/usr/bin/env node
import { writeFile } from "node:fs/promises";
import { deviceLogin, revokeDeviceToken } from "./auth/device-login.js";
import { extractWebsite } from "./core/extract.js";
import { loadConfig } from "./config.js";
import { createPool, createRepository } from "./db/pool.js";
import { runSweep, sweepDepsFromConfig } from "./jobs/sweeper.js";

function usage(): string {
  return [
    "Usage: wde extract <url> [--out <dir>] [options]",
    "       wde login [--server <url>] [--client-id <id>] [--scope <scopes>]",
    "                 [--out <file>]",
    "       wde logout --token <token> [--server <url>] [--client-id <id>]",
    "       wde sweep [--dry-run]",
    "",
    "login: OAuth device-code sign-in for coding-agent CLIs. Prints a",
    "verification URL + code to approve in any browser, then prints",
    "the access token and a ready-to-paste Authorization header.",
    "--out also writes tokens as JSON to a file with 0600 permissions.",
    "",
    "sweep: one-shot retention cleanup (expired exports, old terminal",
    "extractions + files, stale OAuth rows). Needs DATABASE_URL and",
    "the usual config env; --dry-run counts without deleting.",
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

async function loginMain(argv: string[]): Promise<number> {
  let server = process.env.WDE_SERVER_URL ?? "http://127.0.0.1:3000";
  let clientId: string | undefined;
  let scope: string | undefined;
  let outFile: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    switch (arg) {
      case "--server":
        server = argv[++i] ?? server;
        break;
      case "--client-id":
        clientId = argv[++i];
        break;
      case "--scope":
        scope = argv[++i];
        break;
      case "--out":
        outFile = argv[++i];
        break;
      case "-h":
      case "--help":
        console.log(usage());
        return 0;
      default:
        console.error(`Unknown option: ${arg}\n\n${usage()}`);
        return 2;
    }
  }
  const result = await deviceLogin({
    server,
    clientId,
    scope,
    onPrompt: ({ verificationUriComplete, userCode, expiresIn }) => {
      console.log("To authorize this CLI, open:");
      console.log(`  ${verificationUriComplete}`);
      console.log(`and confirm the code: ${userCode}`);
      console.log(`(expires in ${Math.round(expiresIn / 60)} minutes)`);
      console.log("Waiting for approval…");
    },
  });
  console.log(
    `\nAccess token (scope: ${result.scope}, ` +
      `expires in ${result.expiresIn}s):`,
  );
  console.log(result.accessToken);
  console.log("\nUse it as an MCP/REST bearer header, e.g. in OpenCode:");
  console.log(
    `  "headers": { "Authorization": "Bearer ${result.accessToken}" }`,
  );
  console.log(
    "Claude Code / Codex / Cursor: same Authorization header in their " +
      "MCP server config (see docs/CLIENT-SETUP.md).",
  );
  if (result.refreshToken) {
    console.log(`\nRefresh token (keep secret, rotates on use):`);
    console.log(result.refreshToken);
  }
  if (outFile) {
    await writeFile(
      outFile,
      JSON.stringify(
        {
          server,
          accessToken: result.accessToken,
          refreshToken: result.refreshToken,
          scope: result.scope,
          expiresIn: result.expiresIn,
          obtainedAt: new Date().toISOString(),
        },
        null,
        2,
      ) + "\n",
      { mode: 0o600 },
    );
    console.log(`\nTokens written to ${outFile} (mode 0600).`);
  }
  return 0;
}

async function logoutMain(argv: string[]): Promise<number> {
  let server = process.env.WDE_SERVER_URL ?? "http://127.0.0.1:3000";
  let clientId: string | undefined;
  let token: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    switch (arg) {
      case "--server":
        server = argv[++i] ?? server;
        break;
      case "--client-id":
        clientId = argv[++i];
        break;
      case "--token":
        token = argv[++i];
        break;
      case "-h":
      case "--help":
        console.log(usage());
        return 0;
      default:
        console.error(`Unknown option: ${arg}\n\n${usage()}`);
        return 2;
    }
  }
  if (!token) {
    console.error("wde logout requires --token <access-or-refresh-token>");
    return 2;
  }
  await revokeDeviceToken({ server, token, clientId });
  console.log("Token revoked.");
  return 0;
}

async function sweepMain(argv: string[]): Promise<number> {
  let dryRun = false;
  for (const arg of argv) {
    if (arg === "--dry-run") dryRun = true;
    else if (arg === "-h" || arg === "--help") {
      console.log(usage());
      return 0;
    } else {
      console.error(`Unknown option: ${arg}\n\n${usage()}`);
      return 2;
    }
  }
  const config = loadConfig(process.env, { requireDatabase: true });
  const pool = createPool(config);
  try {
    const repo = createRepository(pool);
    const summary = await runSweep({
      ...sweepDepsFromConfig(config, repo),
      dryRun: dryRun || config.sweepDryRun,
    });
    console.log(JSON.stringify(summary, null, 2));
    return summary.fileErrors > 0 ? 1 : 0;
  } finally {
    await pool.end().catch(() => undefined);
  }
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

(async () => {
  const argv = process.argv.slice(2);
  if (argv[0] === "login") return loginMain(argv.slice(1));
  if (argv[0] === "logout") return logoutMain(argv.slice(1));
  if (argv[0] === "sweep") return sweepMain(argv.slice(1));
  return main(argv);
})().then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(`Failed: ${error instanceof Error ? error.message : error}`);
    process.exit(1);
  },
);
