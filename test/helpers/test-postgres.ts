import { execFile, spawn, type ChildProcess } from "node:child_process";
import { cp, mkdtemp, mkdir, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { Pool } from "pg";

/**
 * Real PostgreSQL for integration tests, without Docker.
 *
 * Resolution order:
 * 1. `TEST_DATABASE_URL` — use that server (tests create/drop their
 *    own tables via migrations; point it at a disposable database).
 * 2. `embedded-postgres` binaries. Postgres refuses to run as root,
 *    and in root sandboxes the `postgres` user usually cannot traverse
 *    the repo directory, so when running as root on Linux we copy the
 *    bundled native binaries to a world-readable temp dir and run
 *    initdb/postgres as the `postgres` user via setpriv.
 * 3. Non-root: the embedded-postgres library directly.
 */

const execFileAsync = promisify(execFile);

export interface TestPostgres {
  connectionString: string;
  pool: Pool;
  stop(): Promise<void>;
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function waitForPg(
  connectionString: string,
  timeoutMs = 60_000,
): Promise<Pool> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    const pool = new Pool({ connectionString, connectionTimeoutMillis: 2_000 });
    try {
      await pool.query("SELECT 1");
      return pool;
    } catch (error) {
      lastError = error;
      await pool.end().catch(() => undefined);
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  throw new Error(
    `embedded postgres did not become ready: ${
      lastError instanceof Error ? lastError.message : String(lastError)
    }`,
  );
}

function nativeBinariesDir(): string {
  const platform = process.platform;
  const arch = process.arch;
  return path.resolve(
    process.cwd(),
    "node_modules",
    "@embedded-postgres",
    `${platform}-${arch}`,
    "native",
  );
}

async function ensurePostgresUser(): Promise<{ uid: number; gid: number }> {
  const readIds = async (): Promise<{ uid: number; gid: number } | null> => {
    try {
      const { stdout: uid } = await execFileAsync("id", ["-u", "postgres"]);
      const { stdout: gid } = await execFileAsync("id", ["-g", "postgres"]);
      return { uid: Number(uid.trim()), gid: Number(gid.trim()) };
    } catch {
      return null;
    }
  };
  const existing = await readIds();
  if (existing) return existing;
  // Root sandbox without a postgres user (same thing embedded-postgres
  // does with createPostgresUser). Only reached when uid === 0.
  await execFileAsync("useradd", ["-m", "postgres"]);
  const created = await readIds();
  if (!created) throw new Error("could not create postgres user");
  return created;
}

async function startAsRootLinux(): Promise<TestPostgres> {
  const { uid, gid } = await ensurePostgresUser();
  const root = await mkdtemp(path.join(tmpdir(), "wde-pg-"));
  const nativeDir = path.join(root, "native");
  const dataDir = path.join(root, "data");
  // verbatimSymlinks: default cp rewrites relative lib symlinks to
  // absolute paths back into the repo, unreadable by the pg user.
  await cp(nativeBinariesDir(), nativeDir, {
    recursive: true,
    verbatimSymlinks: true,
  });
  await mkdir(dataDir, { recursive: true });
  await execFileAsync("chmod", ["-R", "a+rX", root]);
  // Shared libraries must be executable for mmap(PROT_EXEC); a+rX
  // does not add +x to files that had none.
  await execFileAsync("find", [
    path.join(nativeDir, "lib"),
    "-type",
    "f",
    "-exec",
    "chmod",
    "a+x",
    "{}",
    "+",
  ]);
  await execFileAsync("chown", ["-R", `${uid}:${gid}`, root]);

  const asPostgres = (bin: string, args: string[]): [string, string[]] => [
    "setpriv",
    [
      `--reuid=${uid}`,
      `--regid=${gid}`,
      "--clear-groups",
      path.join(nativeDir, "bin", bin),
      ...args,
    ],
  ];

  const [initCmd, initArgs] = asPostgres("initdb", [
    `--pgdata=${dataDir}`,
    "--auth=trust",
    "--username=wde",
    "--lc-messages=C",
  ]);
  await execFileAsync(initCmd, initArgs, { timeout: 120_000 });

  const port = await freePort();
  const [pgCmd, pgArgs] = asPostgres("postgres", [
    "-D",
    dataDir,
    "-p",
    String(port),
    "-h",
    "127.0.0.1",
    "-k",
    root,
  ]);
  const child: ChildProcess = spawn(pgCmd, pgArgs, {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });

  const connectionString = `postgres://wde@127.0.0.1:${port}/postgres`;
  let pool: Pool;
  try {
    pool = await waitForPg(connectionString);
  } catch (error) {
    child.kill("SIGKILL");
    throw new Error(`${(error as Error).message}\n${stderr.slice(-2_000)}`);
  }
  return {
    connectionString,
    pool,
    stop: async () => {
      await pool.end().catch(() => undefined);
      child.kill("SIGTERM");
      await Promise.race([
        new Promise((r) => child.once("exit", r)),
        new Promise((r) => setTimeout(r, 10_000)),
      ]);
      child.kill("SIGKILL");
      await rm(root, { recursive: true, force: true }).catch(() => undefined);
    },
  };
}

async function startViaLibrary(): Promise<TestPostgres> {
  const { default: EmbeddedPostgres } = await import("embedded-postgres");
  const root = await mkdtemp(path.join(tmpdir(), "wde-pg-"));
  const port = await freePort();
  const { randomBytes } = await import("node:crypto");
  const password = randomBytes(16).toString("hex");
  const pg = new EmbeddedPostgres({
    databaseDir: path.join(root, "data"),
    user: "wde",
    password,
    port,
    persistent: false,
  });
  await pg.initialise();
  await pg.start();
  await pg.createDatabase("wde_test");
  const connectionString = `postgres://wde:${password}@127.0.0.1:${port}/wde_test`;
  const pool = await waitForPg(connectionString);
  return {
    connectionString,
    pool,
    stop: async () => {
      await pool.end().catch(() => undefined);
      await pg.stop().catch(() => undefined);
      await rm(root, { recursive: true, force: true }).catch(() => undefined);
    },
  };
}

export async function startTestPostgres(): Promise<TestPostgres> {
  const external = process.env.TEST_DATABASE_URL;
  if (external) {
    const pool = await waitForPg(external);
    return {
      connectionString: external,
      pool,
      stop: async () => {
        await pool.end().catch(() => undefined);
      },
    };
  }
  const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
  if (isRoot && process.platform === "linux") return startAsRootLinux();
  return startViaLibrary();
}
