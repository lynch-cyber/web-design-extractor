import { loadConfig } from "../config.js";
import { runMigrations } from "./migrate.js";
import { createPool } from "./pool.js";

/** `npm run migrate` — apply pending migrations, then exit. */
const config = loadConfig(process.env, { requireDatabase: true });
const pool = createPool(config);
try {
  const result = await runMigrations(pool);
  for (const name of result.applied) console.log(`applied ${name}`);
  for (const name of result.alreadyApplied)
    console.log(`already applied ${name}`);
  if (result.applied.length === 0) console.log("database is up to date");
} finally {
  await pool.end();
}
