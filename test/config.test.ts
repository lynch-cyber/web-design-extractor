import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../src/config.js";

describe("loadConfig", () => {
  it("defaults are safe: loopback host, deny private targets", () => {
    const config = loadConfig({});
    expect(config.host).toBe("127.0.0.1");
    expect(config.allowPrivateTargets).toBeUndefined();
    expect(config.workerConcurrency).toBe(2);
    expect(config.jobTimeoutMs).toBe(900_000);
    expect(config.jobMaxAttempts).toBe(3);
  });

  it("parses explicit private-target allowlist", () => {
    const config = loadConfig({
      ALLOW_PRIVATE_TARGETS: "127.0.0.1:8080, Fixture.Local",
    });
    expect(config.allowPrivateTargets).toEqual([
      "127.0.0.1:8080",
      "fixture.local",
    ]);
  });

  it("rejects blanket private-target allows", () => {
    for (const value of ["true", "*", "all", "https://127.0.0.1"]) {
      expect(() => loadConfig({ ALLOW_PRIVATE_TARGETS: value })).toThrow(
        ConfigError,
      );
    }
  });

  it("requires DATABASE_URL / REDIS_URL only when asked", () => {
    expect(() => loadConfig({}, { requireDatabase: true })).toThrow(
      /DATABASE_URL/,
    );
    expect(() => loadConfig({}, { requireRedis: true })).toThrow(/REDIS_URL/);
    const config = loadConfig(
      {
        DATABASE_URL: "postgres://u:p@db:5432/app",
        REDIS_URL: "redis://r:6379",
      },
      { requireDatabase: true, requireRedis: true },
    );
    expect(config.databaseUrl).toContain("postgres://");
  });

  it("never echoes secret values in validation errors", () => {
    try {
      loadConfig({ DATABASE_URL: "mysql://user:topsecret@db/app" });
      expect.unreachable();
    } catch (error) {
      expect((error as Error).message).not.toContain("topsecret");
    }
  });

  it("WORKER_CONCURRENCY wins over legacy BROWSER_WORKERS", () => {
    expect(
      loadConfig({ WORKER_CONCURRENCY: "4", BROWSER_WORKERS: "8" })
        .workerConcurrency,
    ).toBe(4);
    expect(loadConfig({ BROWSER_WORKERS: "8" }).workerConcurrency).toBe(8);
  });
});
