import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";

/**
 * Explicit, numbered SQL migrations (`db/migrations/NNNN_name.sql`).
 *
 * - Applied migrations are recorded in `schema_migrations`.
 * - Each migration runs in its own transaction together with its
 *   bookkeeping row, so a failure leaves no partial schema.
 * - Re-running is a no-op (idempotent).
 * - A session advisory lock serializes concurrent runners (api +
 *   worker starting at the same time).
 * - Rollback strategy: forward-only. Write a new migration that
 *   reverses the change; never edit an applied migration.
 */

export interface MigrationFile {
  version: number;
  name: string;
  fileName: string;
  sql: string;
}

export function defaultMigrationsDir(): string {
  // Works from src/db (tsx) and dist/db (built): both sit two levels
  // below the repo root that contains db/migrations.
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "../../db/migrations");
}

export async function loadMigrations(
  dir: string = defaultMigrationsDir(),
): Promise<MigrationFile[]> {
  const entries = await readdir(dir);
  const files: MigrationFile[] = [];
  for (const fileName of entries.sort()) {
    const match = fileName.match(/^(\d{4})_([a-z0-9_]+)\.sql$/);
    if (!match) continue;
    files.push({
      version: Number(match[1]),
      name: match[2] as string,
      fileName,
      sql: await readFile(path.join(dir, fileName), "utf8"),
    });
  }
  files.sort((a, b) => a.version - b.version);
  const seen = new Set<number>();
  for (const f of files) {
    if (seen.has(f.version)) {
      throw new Error(`Duplicate migration version ${f.version}`);
    }
    seen.add(f.version);
  }
  return files;
}

export interface MigrateResult {
  applied: string[];
  alreadyApplied: string[];
}

const ADVISORY_LOCK_KEY = 727_271;

export async function runMigrations(
  pool: Pool,
  dir: string = defaultMigrationsDir(),
): Promise<MigrateResult> {
  const migrations = await loadMigrations(dir);
  const client = await pool.connect();
  const applied: string[] = [];
  const alreadyApplied: string[] = [];
  try {
    await client.query(`SELECT pg_advisory_lock($1)`, [ADVISORY_LOCK_KEY]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`);
    const { rows } = await client.query<{ version: number }>(
      `SELECT version FROM schema_migrations`,
    );
    const done = new Set(rows.map((r) => r.version));
    for (const migration of migrations) {
      if (done.has(migration.version)) {
        alreadyApplied.push(migration.fileName);
        continue;
      }
      await client.query("BEGIN");
      try {
        await client.query(migration.sql);
        await client.query(
          `INSERT INTO schema_migrations (version, name) VALUES ($1, $2)`,
          [migration.version, migration.name],
        );
        await client.query("COMMIT");
        applied.push(migration.fileName);
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw new Error(
          `Migration ${migration.fileName} failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
    return { applied, alreadyApplied };
  } finally {
    await client
      .query(`SELECT pg_advisory_unlock($1)`, [ADVISORY_LOCK_KEY])
      .catch(() => undefined);
    client.release();
  }
}
