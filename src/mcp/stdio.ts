#!/usr/bin/env node
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { authenticateApiKey } from "../auth/api-keys.js";
import { loadConfig } from "../config.js";
import { createPool, createRepository } from "../db/pool.js";
import { BullMqExportQueue } from "../jobs/export-queue.js";
import { BullMqExtractionQueue } from "../jobs/queue.js";
import { VERSION } from "../version.js";
import { createMcpServer } from "./tools.js";

/**
 * Local MCP server over stdio (`wde-mcp` / `node dist/mcp/stdio.js`)
 * for desktop/CLI MCP clients.
 *
 * Auth: the API key comes from the WDE_API_KEY environment variable
 * (set it in the MCP client's server config, never in prompts or
 * skill files) and is verified through the exact same
 * authenticateApiKey path as REST/HTTP before any tool is served.
 * Missing/invalid key = refuse to start (exit 1, message on stderr;
 * stdout is the MCP wire and must stay clean). Scopes and owner
 * scoping then apply per tool exactly as over HTTP.
 *
 * Requires DATABASE_URL + REDIS_URL like the API process: stdio MCP
 * is a local adapter onto the same deployment, not a standalone
 * extractor. Extraction still runs in the worker process.
 */
async function main(): Promise<void> {
  const rawKey = process.env.WDE_API_KEY?.trim();
  if (!rawKey) {
    console.error(
      "wde-mcp: WDE_API_KEY is required (create one with `npm run create-api-key`).",
    );
    process.exit(1);
  }
  const config = loadConfig(process.env, {
    requireDatabase: true,
    requireRedis: true,
  });
  const pool = createPool(config);
  const repo = createRepository(pool);
  const principal = await authenticateApiKey(repo, rawKey).catch(() => null);
  if (!principal) {
    console.error("wde-mcp: WDE_API_KEY is not a valid API key.");
    await pool.end().catch(() => undefined);
    process.exit(1);
  }
  const queue = new BullMqExtractionQueue(config);
  const exportQueue = new BullMqExportQueue(config);
  const deps = { config, repo, queue, exportQueue };

  const handle = serveStdio(() => createMcpServer(deps, principal, VERSION), {
    onerror: (error) => console.error(`wde-mcp: ${error.message}`),
  });

  let shuttingDown = false;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    await handle.close().catch(() => undefined);
    await queue.close().catch(() => undefined);
    await exportQueue.close().catch(() => undefined);
    await pool.end().catch(() => undefined);
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
  // Client closed the pipe: exit promptly (stdio binding guidance).
  process.stdin.on("end", () => void shutdown());
}

main().catch((error: unknown) => {
  console.error(
    `wde-mcp: failed to start: ${error instanceof Error ? error.message : "unknown error"}`,
  );
  process.exit(1);
});
