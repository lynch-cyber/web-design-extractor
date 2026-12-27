import { issueApiKey, KNOWN_SCOPES } from "../auth/api-keys.js";
import { loadConfig } from "../config.js";
import { createPool, createRepository } from "../db/pool.js";

/**
 * Admin CLI: create the first (or another) API key.
 *
 *   npm run create-api-key -- --owner <owner-id> [--label <label>]
 *     [--project <project-uuid>] [--scopes extract:read,extract:write]
 *     [--expires-days <n>]
 *
 * Requires DATABASE_URL and a migrated database. The raw key is
 * printed to stdout exactly once; only its SHA-256 hash is stored.
 * There is no way to recover it later — create a new key instead.
 */

function usage(): never {
  console.error(
    "Usage: npm run create-api-key -- --owner <owner-id> [--label <label>] " +
      "[--project <project-uuid>] [--scopes extract:read,extract:write] " +
      "[--expires-days <n>]",
  );
  process.exit(2);
}

function parseArgs(argv: string[]): Map<string, string> {
  const args = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i] as string;
    if (!flag.startsWith("--")) usage();
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) usage();
    args.set(flag.slice(2), value);
    i++;
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
const ownerId = args.get("owner")?.trim();
if (!ownerId) usage();
const label = args.get("label")?.trim() || "default";
const projectId = args.get("project")?.trim() || undefined;
if (
  projectId &&
  !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
    projectId,
  )
) {
  console.error("--project must be a project UUID");
  process.exit(2);
}
const scopes = args.get("scopes")
  ? (args.get("scopes") as string)
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
  : undefined;
if (
  scopes &&
  scopes.some((s) => !(KNOWN_SCOPES as readonly string[]).includes(s))
) {
  console.error(`--scopes entries must be among: ${KNOWN_SCOPES.join(", ")}`);
  process.exit(2);
}
const expiresDays = args.get("expires-days")
  ? Number(args.get("expires-days"))
  : undefined;
if (
  expiresDays !== undefined &&
  (!Number.isInteger(expiresDays) || expiresDays < 1 || expiresDays > 3_650)
) {
  console.error("--expires-days must be an integer between 1 and 3650");
  process.exit(2);
}

const config = loadConfig(process.env, { requireDatabase: true });
const pool = createPool(config);
try {
  const repo = createRepository(pool);
  if (projectId) {
    const project = await repo.getProject({ ownerId }, projectId);
    if (!project) {
      console.error(`Project ${projectId} not found for owner ${ownerId}`);
      process.exit(1);
    }
  }
  const { record, rawKey } = await issueApiKey(
    repo,
    { ownerId },
    {
      label,
      scopes,
      projectId,
      expiresAt: expiresDays
        ? new Date(Date.now() + expiresDays * 86_400_000)
        : undefined,
    },
  );
  console.log(`API key created for owner "${ownerId}" (label: ${label})`);
  console.log(`  id:      ${record.id}`);
  console.log(`  scopes:  ${record.scopes.join(", ")}`);
  if (record.projectId) console.log(`  project: ${record.projectId}`);
  if (record.expiresAt) {
    console.log(`  expires: ${record.expiresAt.toISOString()}`);
  }
  console.log("");
  console.log("Store this key now — it is shown only once:");
  console.log(rawKey);
} finally {
  await pool.end().catch(() => undefined);
}
