/**
 * Real Redis-protocol server for BullMQ integration tests.
 *
 * Resolution order:
 * 1. `TEST_REDIS_URL` — use that server.
 * 2. `redis-memory-server` with the Valkey flavor (pinned 8.0.1).
 *    Note: the plain `redis` flavor downloads from download.redis.io,
 *    which is unreachable from some sandboxes (observed 2026-12-27:
 *    transfer truncated); the Valkey flavor downloads from GitHub and
 *    compiles from source on first use (a few minutes, then cached
 *    under node_modules/.cache). BullMQ only needs the Redis protocol.
 *
 * Set `WDE_SKIP_REDIS_TEST=1` to skip explicitly (e.g. no compiler).
 */

export interface TestRedis {
  url: string;
  stop(): Promise<void>;
}

export const redisTestSkipReason = process.env.WDE_SKIP_REDIS_TEST
  ? "WDE_SKIP_REDIS_TEST=1"
  : null;

export async function startTestRedis(): Promise<TestRedis> {
  const external = process.env.TEST_REDIS_URL;
  if (external) {
    return { url: external, stop: async () => undefined };
  }
  // Parallel compile on first use; single-threaded make is very slow.
  process.env.MAKEFLAGS ??= "-j4";
  const { RedisMemoryServer } = await import("redis-memory-server");
  const server = new RedisMemoryServer({
    binary: { version: "8.0.1", flavor: "valkey" },
  });
  const host = await server.getHost();
  const port = await server.getPort();
  return {
    url: `redis://${host}:${port}`,
    stop: async () => {
      await server.stop().catch(() => undefined);
    },
  };
}
