import { DEVICE_GRANT_TYPE } from "./oauth.js";

/**
 * Device-flow login client for `wde login` (RFC 8628 client side).
 *
 * Exists because not every coding-agent CLI implements the device
 * grant natively: this helper performs the flow once and hands the
 * user an access token (+ refresh token) to paste as an
 * `Authorization: Bearer` header into OpenCode / Claude Code /
 * Codex / Cursor config. Tokens are returned to the caller, never
 * logged here.
 */

export interface DeviceLoginOptions {
  /** Base URL of the WDE deployment, e.g. http://127.0.0.1:3000 */
  server: string;
  clientId?: string;
  scope?: string;
  fetchFn?: typeof fetch;
  /** Called once with the verification URL + user code to display. */
  onPrompt?: (info: {
    verificationUri: string;
    verificationUriComplete: string;
    userCode: string;
    expiresIn: number;
  }) => void;
  /** Injectable sleep for tests. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface DeviceLoginResult {
  accessToken: string;
  refreshToken: string;
  tokenType: string;
  expiresIn: number;
  scope: string;
}

interface OAuthErrorBody {
  error?: string;
  error_description?: string;
}

const form = (fields: Record<string, string>): URLSearchParams =>
  new URLSearchParams(fields);

export async function deviceLogin(
  options: DeviceLoginOptions,
): Promise<DeviceLoginResult> {
  const fetchFn = options.fetchFn ?? fetch;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const now = options.now ?? Date.now;
  const base = options.server.replace(/\/+$/, "");
  const clientId = options.clientId ?? "wde-cli";

  const startRes = await fetchFn(`${base}/oauth/device_authorization`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form({
      client_id: clientId,
      ...(options.scope ? { scope: options.scope } : {}),
    }),
  });
  const start = (await startRes.json().catch(() => ({}))) as {
    device_code?: string;
    user_code?: string;
    verification_uri?: string;
    verification_uri_complete?: string;
    expires_in?: number;
    interval?: number;
  } & OAuthErrorBody;
  if (!startRes.ok || !start.device_code || !start.user_code) {
    throw new Error(
      `Device authorization failed (${start.error ?? startRes.status}): ` +
        (start.error_description ?? "unexpected response"),
    );
  }
  options.onPrompt?.({
    verificationUri: start.verification_uri ?? `${base}/oauth/device`,
    verificationUriComplete:
      start.verification_uri_complete ?? `${base}/oauth/device`,
    userCode: start.user_code,
    expiresIn: start.expires_in ?? 600,
  });

  let intervalMs = (start.interval ?? 5) * 1_000;
  const deadline = now() + (start.expires_in ?? 600) * 1_000;
  for (;;) {
    if (now() >= deadline)
      throw new Error("Device code expired before approval. Run login again.");
    await sleep(intervalMs);
    const res = await fetchFn(`${base}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form({
        grant_type: DEVICE_GRANT_TYPE,
        device_code: start.device_code,
        client_id: clientId,
      }),
    });
    const body = (await res.json().catch(() => ({}))) as {
      access_token?: string;
      refresh_token?: string;
      token_type?: string;
      expires_in?: number;
      scope?: string;
    } & OAuthErrorBody;
    if (res.ok && body.access_token) {
      return {
        accessToken: body.access_token,
        refreshToken: body.refresh_token ?? "",
        tokenType: body.token_type ?? "Bearer",
        expiresIn: body.expires_in ?? 3_600,
        scope: body.scope ?? "",
      };
    }
    switch (body.error) {
      case "authorization_pending":
        continue;
      case "slow_down":
        intervalMs += 5_000;
        continue;
      case "access_denied":
        throw new Error("Authorization was denied by the owner.");
      case "expired_token":
        throw new Error(
          "Device code expired before approval. Run login again.",
        );
      default:
        throw new Error(
          `Token request failed (${body.error ?? res.status}): ` +
            (body.error_description ?? "unexpected response"),
        );
    }
  }
}

export async function revokeDeviceToken(options: {
  server: string;
  token: string;
  clientId?: string;
  fetchFn?: typeof fetch;
}): Promise<void> {
  const fetchFn = options.fetchFn ?? fetch;
  const base = options.server.replace(/\/+$/, "");
  const res = await fetchFn(`${base}/oauth/revoke`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form({
      token: options.token,
      client_id: options.clientId ?? "wde-cli",
    }),
  });
  if (!res.ok) throw new Error(`Revocation failed (HTTP ${res.status}).`);
}
