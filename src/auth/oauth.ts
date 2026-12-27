import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import type { AppConfig } from "../config.js";
import type { OAuthTokenRecord, Repository } from "../db/types.js";
import {
  hasScope,
  KNOWN_SCOPES,
  READ_SCOPE,
  WRITE_SCOPE,
  type AuthenticatedPrincipal,
} from "./api-keys.js";

/**
 * OAuth 2.0 Device Authorization Grant (RFC 8628) for coding-agent
 * CLI clients in headless/SSH/remote-terminal settings (v1.0.0).
 *
 * Deliberately device-grant only: there is no authorization-code /
 * PKCE flow (that serves browser clients, a different product
 * decision). Identity comes from the owner's existing API key on
 * the verification page — WDE is self-hosted and has no user/password
 * system to delegate to. Issued tokens inherit the approving key's
 * owner (and project) and can never exceed its scopes.
 *
 * Client model: a small pre-registered allowlist of known CLI
 * client_ids (config `OAUTH_CLIENT_IDS` overrides). No dynamic
 * client registration — an unknown client_id is `invalid_client`.
 * Public clients only (no client secret): the device code itself is
 * the high-entropy credential, and approval requires the owner's
 * API key, so a stolen client_id alone grants nothing.
 *
 * Storage: device codes, user codes and tokens are stored only as
 * SHA-256 hashes. Access tokens are short-lived and audience-bound
 * to the MCP resource (`<publicBaseUrl>/mcp`); refresh tokens rotate
 * within a family and reuse of a rotated-out refresh token revokes
 * the whole family.
 */

export const DEVICE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";
export const DEFAULT_OAUTH_CLIENT_IDS = [
  "wde-cli",
  "opencode",
  "claude-code",
  "codex",
  "cursor",
  "generic-mcp-client",
] as const;
export const DEVICE_POLL_INTERVAL_SECONDS = 5;

export class OAuthError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "OAuthError";
  }
}

const invalidGrant = (message = "The grant is invalid or expired.") =>
  new OAuthError(400, "invalid_grant", message);

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** Issuer / public base URL (no trailing slash). */
export function publicBaseUrl(config: AppConfig): string {
  const raw = config.publicBaseUrl ?? `http://${config.host}:${config.port}`;
  return raw.replace(/\/+$/, "");
}

/** Audience every access token is bound to: the MCP resource. */
export function mcpAudience(config: AppConfig): string {
  return `${publicBaseUrl(config)}/mcp`;
}

export function knownClientIds(config: AppConfig): string[] {
  return config.oauthClientIds ?? [...DEFAULT_OAUTH_CLIENT_IDS];
}

/**
 * Parse a scope string. Undefined/empty = both scopes (the CLI login
 * default; the approval page shows them and the approving key caps
 * them). Unknown scopes are rejected, never silently dropped.
 */
export function parseRequestedScopes(scope: string | undefined): string[] {
  if (scope === undefined || scope.trim() === "")
    return [READ_SCOPE, WRITE_SCOPE];
  const requested = [...new Set(scope.trim().split(/\s+/))];
  for (const entry of requested) {
    if (!(KNOWN_SCOPES as readonly string[]).includes(entry)) {
      throw new OAuthError(400, "invalid_scope", `Unknown scope: ${entry}`);
    }
  }
  // Canonical order; write implies read at enforcement time, but the
  // granted set is stored exactly as approved.
  return KNOWN_SCOPES.filter((s) => requested.includes(s));
}

/** Validate an RFC 8707 resource indicator against our audience. */
export function validateResource(
  config: AppConfig,
  resource: string | undefined,
): string {
  const audience = mcpAudience(config);
  if (resource === undefined || resource === "") return audience;
  const normalized = resource.replace(/\/+$/, "");
  if (normalized === audience || normalized === publicBaseUrl(config))
    return audience;
  throw new OAuthError(
    400,
    "invalid_target",
    "The resource parameter does not identify this server.",
  );
}

/* --------------------------- code generation --------------------------- */

// Unambiguous alphabet (no 0/O, 1/I/L) for codes read off a terminal.
const USER_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

export function generateUserCode(): string {
  const chars = Array.from(
    { length: 8 },
    () => USER_CODE_ALPHABET[randomInt(USER_CODE_ALPHABET.length)],
  );
  return `${chars.slice(0, 4).join("")}-${chars.slice(4).join("")}`;
}

/** Normalize a user-entered code: uppercase, strip dash/spaces. */
export function normalizeUserCode(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

const generateDeviceCode = (): string => randomBytes(32).toString("base64url");
const generateAccessToken = (): string =>
  `wde_at_${randomBytes(32).toString("base64url")}`;
const generateRefreshToken = (): string =>
  `wde_rt_${randomBytes(32).toString("base64url")}`;

export const isOAuthAccessToken = (value: string): boolean =>
  value.startsWith("wde_at_");

/* ------------------------------ issuance ------------------------------ */

export interface DeviceAuthorizationResult {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string;
  expiresIn: number;
  interval: number;
}

export async function createDeviceAuthorization(
  repo: Repository,
  config: AppConfig,
  input: { clientId?: string; scope?: string; resource?: string },
  now: Date = new Date(),
): Promise<DeviceAuthorizationResult> {
  const clientId = input.clientId?.trim();
  if (!clientId || !knownClientIds(config).includes(clientId)) {
    throw new OAuthError(400, "invalid_client", "Unknown client_id.");
  }
  const requestedScopes = parseRequestedScopes(input.scope);
  const audience = validateResource(config, input.resource);
  const deviceCode = generateDeviceCode();
  const userCode = generateUserCode();
  const expiresAt = new Date(now.getTime() + config.oauthDeviceCodeTtlMs);
  await repo.createOAuthDeviceCode({
    clientId,
    deviceCodeHash: sha256Hex(deviceCode),
    userCodeHash: sha256Hex(normalizeUserCode(userCode)),
    requestedScopes,
    audience,
    intervalSeconds: DEVICE_POLL_INTERVAL_SECONDS,
    expiresAt,
  });
  const base = publicBaseUrl(config);
  return {
    deviceCode,
    userCode,
    verificationUri: `${base}/oauth/device`,
    verificationUriComplete: `${base}/oauth/device?user_code=${encodeURIComponent(userCode)}`,
    expiresIn: Math.floor(config.oauthDeviceCodeTtlMs / 1_000),
    interval: DEVICE_POLL_INTERVAL_SECONDS,
  };
}

export interface PendingDeviceApproval {
  clientId: string;
  requestedScopes: string[];
  expiresAt: Date;
}

/**
 * Look up a pending code for the verification page. Returns null for
 * unknown / decided / expired codes alike — the page must not leak
 * which state a guessed code is in.
 */
export async function findPendingDeviceApproval(
  repo: Repository,
  userCode: string,
  now: Date = new Date(),
): Promise<PendingDeviceApproval | null> {
  const record = await repo.findOAuthDeviceCodeByUserHash(
    sha256Hex(normalizeUserCode(userCode)),
  );
  if (!record || record.status !== "pending" || record.expiresAt <= now)
    return null;
  return {
    clientId: record.clientId,
    requestedScopes: record.requestedScopes,
    expiresAt: record.expiresAt,
  };
}

/**
 * Record the owner's approve/deny decision. Granted scopes are the
 * requested scopes capped by the approving key's scopes (write
 * implies read). Returns false when the code is not pending anymore.
 */
export async function decideDeviceApproval(
  repo: Repository,
  input: {
    userCode: string;
    approve: boolean;
    principal: AuthenticatedPrincipal;
  },
  now: Date = new Date(),
): Promise<boolean> {
  const record = await repo.findOAuthDeviceCodeByUserHash(
    sha256Hex(normalizeUserCode(input.userCode)),
  );
  if (!record || record.status !== "pending" || record.expiresAt <= now)
    return false;
  const grantedScopes = record.requestedScopes.filter((scope) =>
    hasScope(input.principal.scopes, scope as typeof READ_SCOPE),
  );
  if (input.approve && grantedScopes.length === 0) return false;
  const decided = await repo.decideOAuthDeviceCode(record.id, {
    status: input.approve ? "approved" : "denied",
    ownerId: input.principal.ownerId,
    projectId: input.principal.projectId,
    approvedByApiKeyId: input.principal.apiKeyId,
    grantedScopes,
    now,
  });
  return decided !== null;
}

export interface IssuedTokens {
  accessToken: string;
  refreshToken: string;
  tokenType: "Bearer";
  expiresIn: number;
  scope: string;
}

async function issueTokenPair(
  repo: Repository,
  config: AppConfig,
  input: {
    familyId: string;
    ownerId: string;
    projectId: string | null;
    clientId: string;
    scopes: string[];
    audience: string;
  },
  now: Date,
): Promise<{ tokens: IssuedTokens; refreshRecord: OAuthTokenRecord }> {
  const accessToken = generateAccessToken();
  const refreshToken = generateRefreshToken();
  await repo.createOAuthToken({
    kind: "access",
    tokenHash: sha256Hex(accessToken),
    familyId: input.familyId,
    ownerId: input.ownerId,
    projectId: input.projectId,
    clientId: input.clientId,
    scopes: input.scopes,
    audience: input.audience,
    expiresAt: new Date(now.getTime() + config.oauthAccessTokenTtlMs),
  });
  const refreshRecord = await repo.createOAuthToken({
    kind: "refresh",
    tokenHash: sha256Hex(refreshToken),
    familyId: input.familyId,
    ownerId: input.ownerId,
    projectId: input.projectId,
    clientId: input.clientId,
    scopes: input.scopes,
    audience: input.audience,
    expiresAt: new Date(now.getTime() + config.oauthRefreshTokenTtlMs),
  });
  return {
    tokens: {
      accessToken,
      refreshToken,
      tokenType: "Bearer",
      expiresIn: Math.floor(config.oauthAccessTokenTtlMs / 1_000),
      scope: input.scopes.join(" "),
    },
    refreshRecord,
  };
}

/**
 * Token endpoint, device_code grant. Enforces the polling interval
 * (slow_down), pending/denied/expired states, client binding and
 * single issuance (the approved -> consumed claim is atomic).
 */
export async function redeemDeviceCode(
  repo: Repository,
  config: AppConfig,
  input: { deviceCode?: string; clientId?: string },
  now: Date = new Date(),
): Promise<IssuedTokens> {
  if (!input.deviceCode || !input.clientId) throw invalidGrant();
  const record = await repo.findOAuthDeviceCodeByDeviceHash(
    sha256Hex(input.deviceCode),
  );
  // Unknown code, wrong client, or already consumed: one error.
  if (!record || record.clientId !== input.clientId) throw invalidGrant();
  if (record.status === "consumed") throw invalidGrant();
  if (record.expiresAt <= now)
    throw new OAuthError(400, "expired_token", "The device code expired.");
  if (record.status === "denied")
    throw new OAuthError(400, "access_denied", "The owner denied access.");

  // Polling discipline applies while waiting for approval. The first
  // poll is always allowed; faster-than-interval polls get slow_down
  // (RFC 8628 §3.5) and do not reset the clock, so a client that
  // ignores slow_down keeps being told to slow down.
  if (record.status === "pending") {
    const last = record.lastPolledAt?.getTime();
    if (
      last !== undefined &&
      now.getTime() - last < record.intervalSeconds * 1_000
    ) {
      throw new OAuthError(
        400,
        "slow_down",
        "Polling too frequently; increase the interval.",
      );
    }
    await repo.touchOAuthDeviceCodePoll(record.id, now);
    throw new OAuthError(
      400,
      "authorization_pending",
      "Authorization is still pending.",
    );
  }

  // Approved: claim exactly once, then issue.
  const claimed = await repo.claimOAuthDeviceCode(record.id, now);
  if (!claimed || !claimed.ownerId || !claimed.grantedScopes)
    throw invalidGrant();
  const { tokens } = await issueTokenPair(
    repo,
    config,
    {
      familyId: randomUUID(),
      ownerId: claimed.ownerId,
      projectId: claimed.projectId,
      clientId: claimed.clientId,
      scopes: claimed.grantedScopes,
      audience: claimed.audience,
    },
    now,
  );
  return tokens;
}

/**
 * Token endpoint, refresh_token grant with rotation. The old refresh
 * token is retired atomically; presenting an already-rotated token
 * is treated as theft and revokes the whole family.
 */
export async function redeemRefreshToken(
  repo: Repository,
  config: AppConfig,
  input: { refreshToken?: string; clientId?: string; scope?: string },
  now: Date = new Date(),
): Promise<IssuedTokens> {
  if (!input.refreshToken || !input.clientId) throw invalidGrant();
  const record = await repo.findOAuthTokenByHash(sha256Hex(input.refreshToken));
  if (
    !record ||
    record.kind !== "refresh" ||
    record.clientId !== input.clientId
  )
    throw invalidGrant();
  if (record.revokedAt) {
    // Reuse of a rotated/revoked refresh token: kill the family.
    await repo.revokeOAuthTokenFamily(record.familyId, now);
    throw invalidGrant();
  }
  if (record.expiresAt <= now) throw invalidGrant();

  let scopes = record.scopes;
  if (input.scope !== undefined && input.scope.trim() !== "") {
    const requested = parseRequestedScopes(input.scope);
    // Refresh may narrow, never widen.
    if (!requested.every((s) => record.scopes.includes(s)))
      throw new OAuthError(
        400,
        "invalid_scope",
        "Requested scope exceeds the granted scope.",
      );
    scopes = requested;
  }

  const { tokens, refreshRecord } = await issueTokenPair(
    repo,
    config,
    {
      familyId: record.familyId,
      ownerId: record.ownerId,
      projectId: record.projectId,
      clientId: record.clientId,
      scopes,
      audience: record.audience,
    },
    now,
  );
  const retired = await repo.retireOAuthRefreshToken(
    record.id,
    refreshRecord.id,
    now,
  );
  if (!retired) {
    // Lost a race / token changed under us: revoke what we just
    // minted and the family, then fail like reuse.
    await repo.revokeOAuthTokenFamily(record.familyId, now);
    throw invalidGrant();
  }
  return tokens;
}

/** Revocation endpoint (RFC 7009): always succeeds from outside. */
export async function revokeToken(
  repo: Repository,
  input: { token?: string; clientId?: string },
  now: Date = new Date(),
): Promise<void> {
  if (!input.token) return;
  const record = await repo.findOAuthTokenByHash(sha256Hex(input.token));
  if (!record) return;
  if (input.clientId && record.clientId !== input.clientId) return;
  // Revoking a refresh token revokes its family (all access tokens
  // minted from it); revoking an access token revokes only itself.
  if (record.kind === "refresh")
    await repo.revokeOAuthTokenFamily(record.familyId, now);
  else await repo.revokeOAuthToken(record.id, now);
}

/**
 * Resolve a presented OAuth access token to the same principal shape
 * as an API key, or null. Checks kind, revocation, expiry and that
 * the token's audience is this deployment's MCP resource.
 */
export async function authenticateAccessToken(
  repo: Repository,
  config: AppConfig,
  rawToken: string,
  now: Date = new Date(),
): Promise<AuthenticatedPrincipal | null> {
  if (!isOAuthAccessToken(rawToken)) return null;
  const record = await repo.findOAuthTokenByHash(sha256Hex(rawToken.trim()));
  if (!record || record.kind !== "access") return null;
  if (record.revokedAt || record.expiresAt <= now) return null;
  if (record.audience !== mcpAudience(config)) return null;
  return {
    ownerId: record.ownerId,
    projectId: record.projectId,
    // Token record id stands in for the key id (non-secret); the
    // approving API key is not needed after issuance.
    apiKeyId: record.id,
    scopes: record.scopes,
    authMethod: "oauth",
    clientId: record.clientId,
  };
}
