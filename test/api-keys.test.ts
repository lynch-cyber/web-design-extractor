import { describe, expect, it } from "vitest";
import {
  authenticateApiKey,
  generateApiKey,
  hashApiKey,
  issueApiKey,
  parseApiKey,
  verifyApiKeyHash,
} from "../src/auth/api-keys.js";
import { InMemoryRepository } from "../src/db/in-memory-repository.js";

describe("api keys", () => {
  it("generates prefixed keys and stores only the hash", async () => {
    const repo = new InMemoryRepository();
    const { record, rawKey } = await issueApiKey(
      repo,
      { ownerId: "owner-a" },
      { label: "ci" },
    );
    expect(rawKey).toMatch(/^wde_[0-9a-f]{8}_[A-Za-z0-9_-]{43}$/);
    expect(record.keyPrefix).toBe(rawKey.slice(0, 12));
    expect(record.keyHash).toBe(hashApiKey(rawKey));
    expect(record.keyHash).not.toContain(rawKey);
    expect(JSON.stringify(record)).not.toContain(rawKey);
  });

  it("authenticates the right key and rejects wrong/revoked/expired", async () => {
    const repo = new InMemoryRepository();
    const owner = { ownerId: "owner-a" };
    const { record, rawKey } = await issueApiKey(repo, owner, {
      label: "main",
      scopes: ["extract:read"],
    });

    const principal = await authenticateApiKey(repo, rawKey);
    expect(principal).toMatchObject({
      ownerId: "owner-a",
      apiKeyId: record.id,
      scopes: ["extract:read"],
    });

    const other = generateApiKey();
    expect(await authenticateApiKey(repo, other.rawKey)).toBeNull();
    expect(await authenticateApiKey(repo, "not-a-key")).toBeNull();
    expect(await authenticateApiKey(repo, "")).toBeNull();

    await repo.revokeApiKey(owner, record.id);
    expect(await authenticateApiKey(repo, rawKey)).toBeNull();

    const expiring = await issueApiKey(repo, owner, {
      label: "short",
      expiresAt: new Date(Date.now() - 1_000),
    });
    expect(await authenticateApiKey(repo, expiring.rawKey)).toBeNull();
  });

  it("cross-owner revoke is a no-op", async () => {
    const repo = new InMemoryRepository();
    const { record, rawKey } = await issueApiKey(
      repo,
      { ownerId: "owner-a" },
      { label: "main" },
    );
    expect(
      await repo.revokeApiKey({ ownerId: "owner-b" }, record.id),
    ).toBeNull();
    expect(await authenticateApiKey(repo, rawKey)).not.toBeNull();
  });

  it("parse/verify primitives", () => {
    const { rawKey, keyPrefix, keyHash } = generateApiKey();
    expect(parseApiKey(rawKey)).toEqual({ keyPrefix });
    expect(parseApiKey("wde_short")).toBeNull();
    expect(verifyApiKeyHash(rawKey, keyHash)).toBe(true);
    expect(verifyApiKeyHash(`${rawKey}x`, keyHash)).toBe(false);
    expect(verifyApiKeyHash(rawKey, "abcd")).toBe(false);
  });
});
