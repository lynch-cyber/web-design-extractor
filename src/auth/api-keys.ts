import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { ApiKeyRecord, OwnerScope, Repository } from "../db/types.js";

/**
 * API key issuing + authentication primitives for Tahap B.
 *
 * Key format: `wde_<8 hex prefix>_<43-char base64url secret>`.
 * Only the SHA-256 hash of the full key and the non-secret prefix are
 * stored. The secret carries 256 bits of entropy, so a fast hash is
 * appropriate here (unlike human passwords): lookup by prefix, then
 * constant-time hash comparison.
 */

const KEY_PATTERN = /^wde_([0-9a-f]{8})_([A-Za-z0-9_-]{43})$/;

/**
 * Scope model (Tahap B, matching the Tahap A DB default):
 * - `extract:read`  — read jobs/pages/assets/screenshots/exports, download.
 * - `extract:write` — create/cancel extractions, create exports.
 *   Write implies read. A read-only key gets 403 on write endpoints.
 */
export const READ_SCOPE = "extract:read";
export const WRITE_SCOPE = "extract:write";
export const KNOWN_SCOPES = [READ_SCOPE, WRITE_SCOPE] as const;
export type ApiScope = (typeof KNOWN_SCOPES)[number];

export function hasScope(scopes: string[], required: ApiScope): boolean {
  if (scopes.includes(required)) return true;
  // Write implies read.
  return required === READ_SCOPE && scopes.includes(WRITE_SCOPE);
}

export interface GeneratedApiKey {
  /** Shown to the owner exactly once; never stored or logged. */
  rawKey: string;
  keyPrefix: string;
  keyHash: string;
}

export function hashApiKey(rawKey: string): string {
  return createHash("sha256").update(rawKey, "utf8").digest("hex");
}

export function generateApiKey(): GeneratedApiKey {
  const prefix = randomBytes(4).toString("hex");
  const secret = randomBytes(32).toString("base64url");
  const rawKey = `wde_${prefix}_${secret}`;
  return { rawKey, keyPrefix: `wde_${prefix}`, keyHash: hashApiKey(rawKey) };
}

/** Parse a presented key; returns its lookup prefix or null if malformed. */
export function parseApiKey(rawKey: string): { keyPrefix: string } | null {
  const match = KEY_PATTERN.exec(rawKey.trim());
  if (!match) return null;
  return { keyPrefix: `wde_${match[1]}` };
}

export function verifyApiKeyHash(rawKey: string, storedHash: string): boolean {
  const presented = Buffer.from(hashApiKey(rawKey), "hex");
  const stored = Buffer.from(storedHash, "hex");
  if (presented.length !== stored.length) return false;
  return timingSafeEqual(presented, stored);
}

export interface IssueApiKeyInput {
  label: string;
  scopes?: string[];
  projectId?: string;
  expiresAt?: Date;
}

export async function issueApiKey(
  repo: Repository,
  owner: OwnerScope,
  input: IssueApiKeyInput,
): Promise<{ record: ApiKeyRecord; rawKey: string }> {
  const generated = generateApiKey();
  const record = await repo.createApiKey(owner, {
    label: input.label,
    scopes: input.scopes,
    projectId: input.projectId,
    expiresAt: input.expiresAt,
    keyPrefix: generated.keyPrefix,
    keyHash: generated.keyHash,
  });
  return { record, rawKey: generated.rawKey };
}

export interface AuthenticatedPrincipal {
  ownerId: string;
  projectId: string | null;
  /** API key id, or OAuth access-token record id for OAuth principals. */
  apiKeyId: string;
  scopes: string[];
  /** How the principal authenticated; absent means API key. */
  authMethod?: "api_key" | "oauth";
  /** OAuth client_id, present for OAuth principals. */
  clientId?: string;
}

/**
 * Resolve a presented raw key to a principal, or null. Checks hash
 * (constant time), revocation and expiry. Does not touch last_used_at
 * on every call — Tahap B may call repo.touchApiKey throttled.
 */
export async function authenticateApiKey(
  repo: Repository,
  rawKey: string,
  now: Date = new Date(),
): Promise<AuthenticatedPrincipal | null> {
  const parsed = parseApiKey(rawKey);
  if (!parsed) return null;
  const candidates = await repo.findApiKeysByPrefix(parsed.keyPrefix);
  for (const candidate of candidates) {
    if (!verifyApiKeyHash(rawKey.trim(), candidate.keyHash)) continue;
    if (candidate.revokedAt) return null;
    if (candidate.expiresAt && candidate.expiresAt <= now) return null;
    return {
      ownerId: candidate.ownerId,
      projectId: candidate.projectId,
      apiKeyId: candidate.id,
      scopes: candidate.scopes,
    };
  }
  return null;
}
