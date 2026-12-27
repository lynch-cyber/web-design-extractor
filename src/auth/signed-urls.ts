import { createHmac, timingSafeEqual } from "node:crypto";
import type { AppConfig } from "../config.js";
import { publicBaseUrl } from "./oauth.js";

/**
 * Signed download URLs (v1.1.0, production hardening).
 *
 * Stateless HMAC-SHA256 URLs that let an agent/user download one
 * export ZIP or asset without holding an API key:
 *
 *   /v1/exports/<id>/download?exp=<unix-seconds>&sig=<base64url>
 *   /v1/assets/<id>/download?exp=<unix-seconds>&sig=<base64url>
 *
 * The signature covers version, owner, resource type, resource id
 * and expiry, so a URL cannot be retargeted to another resource or
 * extended. The owner is NOT in the URL: verification loads the
 * resource by id (an auth-lookup exception, like API-key prefix
 * lookup) and checks the signature against the row's owner, so a
 * valid signature for someone else's resource is impossible to
 * forge and a tampered id simply fails verification.
 *
 * Deliberately NOT single-use: downloads may be retried/resumed
 * within the short TTL (default 5 minutes). Anyone holding the URL
 * can download until it expires — treat it like a credential, do
 * not log it (the API logger scrubs `sig`), and keep the TTL short.
 */

export type SignedResourceType = "export" | "asset";

export interface SignedDownloadUrl {
  /** Absolute URL (public base + path + exp/sig query). */
  url: string;
  /** Path + query only. */
  path: string;
  expiresAt: Date;
  expiresInSeconds: number;
}

function canonical(
  ownerId: string,
  type: SignedResourceType,
  resourceId: string,
  expSeconds: number,
): string {
  return ["v1", ownerId, type, resourceId, String(expSeconds)].join("\n");
}

function sign(
  secret: string,
  ownerId: string,
  type: SignedResourceType,
  resourceId: string,
  expSeconds: number,
): string {
  return createHmac("sha256", secret)
    .update(canonical(ownerId, type, resourceId, expSeconds))
    .digest("base64url");
}

export function downloadPath(type: SignedResourceType, id: string): string {
  return type === "export"
    ? `/v1/exports/${id}/download`
    : `/v1/assets/${id}/download`;
}

export function mintSignedDownloadUrl(
  config: AppConfig,
  input: {
    ownerId: string;
    type: SignedResourceType;
    resourceId: string;
    now?: Date;
    ttlMs?: number;
  },
): SignedDownloadUrl {
  const now = input.now ?? new Date();
  const ttlMs = input.ttlMs ?? config.signedUrlTtlMs;
  const expSeconds = Math.floor((now.getTime() + ttlMs) / 1_000);
  const sig = sign(
    config.signingSecret,
    input.ownerId,
    input.type,
    input.resourceId,
    expSeconds,
  );
  const path = `${downloadPath(input.type, input.resourceId)}?exp=${expSeconds}&sig=${sig}`;
  return {
    url: `${publicBaseUrl(config)}${path}`,
    path,
    expiresAt: new Date(expSeconds * 1_000),
    expiresInSeconds: Math.max(
      0,
      expSeconds - Math.floor(now.getTime() / 1_000),
    ),
  };
}

export type SignedUrlVerdict = "ok" | "expired" | "invalid";

/**
 * Verify `exp`/`sig` query params against the resource row's owner.
 * Expiry is checked after the signature so a tampered expiry reads
 * as invalid, not expired. Constant-time comparison.
 */
export function verifySignedDownload(
  config: AppConfig,
  input: {
    ownerId: string;
    type: SignedResourceType;
    resourceId: string;
    exp: string | undefined;
    sig: string | undefined;
    now?: Date;
  },
): SignedUrlVerdict {
  if (!input.exp || !input.sig) return "invalid";
  if (!/^\d{1,12}$/.test(input.exp)) return "invalid";
  const expSeconds = Number(input.exp);
  const expected = sign(
    config.signingSecret,
    input.ownerId,
    input.type,
    input.resourceId,
    expSeconds,
  );
  const presented = Buffer.from(input.sig);
  const wanted = Buffer.from(expected);
  if (
    presented.length !== wanted.length ||
    !timingSafeEqual(presented, wanted)
  ) {
    return "invalid";
  }
  const nowSeconds = Math.floor((input.now ?? new Date()).getTime() / 1_000);
  if (expSeconds <= nowSeconds) return "expired";
  return "ok";
}

/** True when the query carries signed-download params. */
export function hasSignedParams(query: Record<string, unknown>): boolean {
  return typeof query.sig === "string" && typeof query.exp === "string";
}
