import { Pool } from "pg";
import type { AppConfig } from "../config.js";
import { PgRepository, poolExecutor } from "./repository.js";

export function createPool(config: AppConfig): Pool {
  if (!config.databaseUrl) {
    throw new Error("DATABASE_URL is required to create a database pool");
  }
  const pool = new Pool({
    connectionString: config.databaseUrl,
    max: 10,
    // Fail fast instead of hanging a request/worker on a dead DB.
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
  });
  // An idle-client error must not crash the process; queries surface
  // their own errors to callers.
  pool.on("error", (error) => {
    console.error(`[db] idle client error: ${error.message}`);
  });
  return pool;
}

export function createRepository(pool: Pool): PgRepository {
  return new PgRepository(poolExecutor(pool), pool);
}
