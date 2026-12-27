import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { authenticateApiKey, issueApiKey } from "../src/auth/api-keys.js";
import { runMigrations } from "../src/db/migrate.js";
import { createRepository } from "../src/db/pool.js";
import type { Repository } from "../src/db/types.js";
import {
  startTestPostgres,
  type TestPostgres,
} from "./helpers/test-postgres.js";

/**
 * Real PostgreSQL (embedded binaries or TEST_DATABASE_URL):
 * migrations, repository owner-scoping, API key storage.
 */
describe("postgres repository", () => {
  let pg: TestPostgres;
  let repo: Repository;
  const alice = { ownerId: "alice" };
  const bob = { ownerId: "bob" };

  beforeAll(async () => {
    pg = await startTestPostgres();
    repo = createRepository(pg.pool);
  }, 300_000);

  afterAll(async () => {
    await pg?.stop();
  });

  it("migrations apply once and are idempotent", async () => {
    const first = await runMigrations(pg.pool);
    expect(first.applied).toContain("0001_initial_schema.sql");
    const second = await runMigrations(pg.pool);
    expect(second.applied).toEqual([]);
    expect(second.alreadyApplied).toContain("0001_initial_schema.sql");

    const { rows } = await pg.pool.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public' ORDER BY table_name`,
    );
    const tables = rows.map((r) => r.table_name);
    for (const expected of [
      "projects",
      "extraction_jobs",
      "pages",
      "assets",
      "design_tokens",
      "components",
      "exports",
      "api_keys",
      "oauth_device_codes",
      "oauth_tokens",
      "schema_migrations",
    ]) {
      expect(tables).toContain(expected);
    }
  });

  it("owner scoping: cross-owner access behaves like not-found", async () => {
    const project = await repo.createProject(alice, { name: "site" });
    expect(await repo.getProject(bob, project.id)).toBeNull();
    expect((await repo.listProjects(bob)).total).toBe(0);

    const job = await repo.createJob(alice, {
      targetUrl: "https://example.com/",
      normalizedOrigin: "https://example.com",
      projectId: project.id,
      options: { mode: "visual" },
    });
    expect(job.status).toBe("queued");
    expect(await repo.getJob(bob, job.id)).toBeNull();
    expect((await repo.listJobs(bob)).total).toBe(0);
    expect(
      await repo.updateJobStatus(bob, job.id, { status: "failed" }),
    ).toBeNull();
    expect(await repo.requestCancel(bob, job.id)).toBeNull();
    expect((await repo.getJob(alice, job.id))?.status).toBe("queued");

    // Child inserts into another owner's job are refused.
    expect(
      await repo.insertPage(bob, job.id, { url: "https://example.com/" }),
    ).toBeNull();
    expect(
      await repo.insertAsset(bob, job.id, {
        sourceUrl: "https://example.com/a.png",
        assetType: "image",
      }),
    ).toBeNull();
    expect(await repo.createExport(bob, job.id, { format: "zip" })).toBeNull();

    const page = await repo.insertPage(alice, job.id, {
      url: "https://example.com/",
      title: "Example",
    });
    expect(page).not.toBeNull();
    const asset = await repo.insertAsset(alice, job.id, {
      pageId: page?.id,
      sourceUrl: "https://example.com/a.png",
      assetType: "image",
      mimeType: "image/png",
      byteSize: 123,
      sha256: "b".repeat(64),
      storageKey: `jobs/${job.id}/assets/image/a.png`,
    });
    expect(asset?.byteSize).toBe(123);
    // Same hash again -> dedupe returns existing row, no duplicate.
    const dupe = await repo.insertAsset(alice, job.id, {
      sourceUrl: "https://example.com/a-copy.png",
      assetType: "image",
      sha256: "b".repeat(64),
    });
    expect(dupe?.id).toBe(asset?.id);
    expect((await repo.listAssets(alice, job.id)).total).toBe(1);
    expect((await repo.listAssets(bob, job.id)).total).toBe(0);
    expect(await repo.getAsset(bob, asset?.id as string)).toBeNull();

    const exp = await repo.createExport(alice, job.id, { format: "zip" });
    expect(exp?.status).toBe("queued");
    expect(await repo.getExport(bob, exp?.id as string)).toBeNull();
    expect(
      await repo.updateExport(bob, exp?.id as string, { status: "completed" }),
    ).toBeNull();
    const done = await repo.updateExport(alice, exp?.id as string, {
      status: "completed",
      storageKey: `jobs/${job.id}.zip`,
      byteSize: 999,
      completedAt: new Date(),
    });
    expect(done?.status).toBe("completed");
    expect(done?.byteSize).toBe(999);
  });

  it("job lifecycle fields: progress, warnings, sanitized error, cancel", async () => {
    const job = await repo.createJob(alice, {
      targetUrl: "https://example.org/",
      normalizedOrigin: "https://example.org",
    });
    const running = await repo.updateJobStatus(alice, job.id, {
      status: "running",
      progress: { stage: "extracting", percent: 10 },
      attemptCount: 1,
      startedAt: new Date(),
    });
    expect(running?.progress.percent).toBe(10);

    const cancelling = await repo.requestCancel(alice, job.id);
    expect(cancelling?.status).toBe("running");
    expect(await repo.isCancelRequested(alice, job.id)).toBe(true);

    const failed = await repo.updateJobStatus(alice, job.id, {
      status: "failed",
      warnings: [{ code: "X", message: "careful" }],
      error: {
        code: "NETWORK_ERROR",
        message: "A network error occurred during extraction.",
      },
      completedAt: new Date(),
    });
    expect(failed?.warnings).toHaveLength(1);
    expect(failed?.errorCode).toBe("NETWORK_ERROR");
    // Terminal jobs ignore cancel.
    const after = await repo.requestCancel(alice, job.id);
    expect(after?.status).toBe("failed");
  });

  it("api keys: only hash stored, auth + revoke work against pg", async () => {
    const { record, rawKey } = await issueApiKey(repo, alice, {
      label: "pg-test",
    });
    const { rows } = await pg.pool.query(
      `SELECT key_prefix, key_hash FROM api_keys WHERE id = $1`,
      [record.id],
    );
    expect(rows[0].key_prefix).toBe(record.keyPrefix);
    expect(rows[0].key_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(rows[0].key_hash).not.toContain(rawKey);

    expect(await authenticateApiKey(repo, rawKey)).toMatchObject({
      ownerId: "alice",
    });
    expect(await repo.revokeApiKey(bob, record.id)).toBeNull();
    await repo.revokeApiKey(alice, record.id);
    expect(await authenticateApiKey(repo, rawKey)).toBeNull();
  });

  it("listJobs filters and paginates", async () => {
    const owner = { ownerId: `pager-${randomUUID()}` };
    for (let i = 0; i < 5; i++) {
      await repo.createJob(owner, {
        targetUrl: `https://example.com/${i}`,
        normalizedOrigin: "https://example.com",
      });
    }
    const page1 = await repo.listJobs(owner, { limit: 2, offset: 0 });
    expect(page1.total).toBe(5);
    expect(page1.items).toHaveLength(2);
    const queued = await repo.listJobs(owner, { status: "queued" });
    expect(queued.total).toBe(5);
    const completed = await repo.listJobs(owner, { status: "completed" });
    expect(completed.total).toBe(0);
  });
  it("oauth device codes/tokens round-trip with single-claim semantics", async () => {
    const { rawKey, record: key } = await issueApiKey(repo, alice, {
      label: "oauth-approver",
    });
    expect(await authenticateApiKey(repo, rawKey)).not.toBeNull();
    const now = new Date();
    const code = await repo.createOAuthDeviceCode({
      clientId: "opencode",
      deviceCodeHash: "d".repeat(64),
      userCodeHash: "u".repeat(64),
      requestedScopes: ["extract:read", "extract:write"],
      audience: "http://127.0.0.1:3000/mcp",
      intervalSeconds: 5,
      expiresAt: new Date(now.getTime() + 600_000),
    });
    expect(code.status).toBe("pending");
    expect((await repo.findOAuthDeviceCodeByUserHash("u".repeat(64)))?.id).toBe(
      code.id,
    );

    const decided = await repo.decideOAuthDeviceCode(code.id, {
      status: "approved",
      ownerId: "alice",
      projectId: null,
      approvedByApiKeyId: key.id,
      grantedScopes: ["extract:read"],
      now,
    });
    expect(decided?.status).toBe("approved");
    // Second decision is refused.
    expect(
      await repo.decideOAuthDeviceCode(code.id, {
        status: "denied",
        ownerId: "alice",
        projectId: null,
        approvedByApiKeyId: key.id,
        grantedScopes: [],
        now,
      }),
    ).toBeNull();
    // Claim exactly once.
    expect((await repo.claimOAuthDeviceCode(code.id, now))?.status).toBe(
      "consumed",
    );
    expect(await repo.claimOAuthDeviceCode(code.id, now)).toBeNull();

    const familyId = randomUUID();
    const refresh = await repo.createOAuthToken({
      kind: "refresh",
      tokenHash: "r".repeat(64),
      familyId,
      ownerId: "alice",
      clientId: "opencode",
      scopes: ["extract:read"],
      audience: "http://127.0.0.1:3000/mcp",
      expiresAt: new Date(now.getTime() + 86_400_000),
    });
    const replacement = await repo.createOAuthToken({
      kind: "refresh",
      tokenHash: "s".repeat(64),
      familyId,
      ownerId: "alice",
      clientId: "opencode",
      scopes: ["extract:read"],
      audience: "http://127.0.0.1:3000/mcp",
      expiresAt: new Date(now.getTime() + 86_400_000),
    });
    expect(
      await repo.retireOAuthRefreshToken(refresh.id, replacement.id, now),
    ).toBe(true);
    expect(
      await repo.retireOAuthRefreshToken(refresh.id, replacement.id, now),
    ).toBe(false);
    await repo.revokeOAuthTokenFamily(familyId, now);
    expect(
      (await repo.findOAuthTokenByHash("s".repeat(64)))?.revokedAt,
    ).not.toBeNull();
  });
});
