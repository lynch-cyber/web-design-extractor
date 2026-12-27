import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { authenticateApiKey, KNOWN_SCOPES } from "../auth/api-keys.js";
import {
  createDeviceAuthorization,
  decideDeviceApproval,
  DEVICE_GRANT_TYPE,
  findPendingDeviceApproval,
  mcpAudience,
  normalizeUserCode,
  OAuthError,
  publicBaseUrl,
  redeemDeviceCode,
  redeemRefreshToken,
  revokeToken,
} from "../auth/oauth.js";
import type { AppConfig } from "../config.js";
import type { Repository } from "../db/types.js";

/**
 * OAuth device-grant HTTP surface (RFC 8628 + RFC 8414/9728
 * discovery + RFC 7009 revocation), mounted on the same Fastify app
 * as REST/MCP.
 *
 * - POST /oauth/device_authorization — start a device flow.
 * - GET  /oauth/device — verification page (self-contained HTML,
 *   no external assets, no GET-based approval).
 * - POST /oauth/device — review (user_code + API key -> shows
 *   client/scopes) then approve/deny (API key required again).
 * - POST /oauth/token — device_code and refresh_token grants.
 * - POST /oauth/revoke — token revocation (always 200).
 * - GET  /.well-known/oauth-protected-resource[/mcp]
 * - GET  /.well-known/oauth-authorization-server
 *
 * Error bodies follow OAuth conventions ({error, error_description})
 * and never echo codes, tokens or keys. All responses are no-store.
 */

export interface OAuthRouteDeps {
  config: AppConfig;
  repo: Repository;
}

const escapeHtml = (value: string): string =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

function sendOAuthError(reply: FastifyReply, error: OAuthError) {
  return reply
    .code(error.statusCode)
    .header("cache-control", "no-store")
    .header("pragma", "no-cache")
    .send({ error: error.code, error_description: error.message });
}

const deviceAuthorizationBody = z.object({
  client_id: z.string().max(128).optional(),
  scope: z.string().max(256).optional(),
  resource: z.string().max(2_048).optional(),
});

const tokenBody = z.object({
  grant_type: z.string().max(128).optional(),
  device_code: z.string().max(512).optional(),
  refresh_token: z.string().max(512).optional(),
  client_id: z.string().max(128).optional(),
  scope: z.string().max(256).optional(),
});

const revokeBody = z.object({
  token: z.string().max(512).optional(),
  token_type_hint: z.string().max(64).optional(),
  client_id: z.string().max(128).optional(),
});

const devicePageBody = z.object({
  step: z.enum(["review", "decide"]).optional(),
  user_code: z.string().max(32).optional(),
  api_key: z.string().max(256).optional(),
  decision: z.enum(["approve", "deny"]).optional(),
});

function pageShell(title: string, inner: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(title)} — Web Design Extractor</title>
<style>
body{font-family:system-ui,sans-serif;margin:2rem auto;max-width:26rem;padding:0 1rem;line-height:1.5}
label{display:block;margin:.8rem 0 .2rem;font-weight:600}
input{width:100%;padding:.5rem;font-size:1rem;box-sizing:border-box}
button{margin-top:1rem;padding:.55rem 1.1rem;font-size:1rem;cursor:pointer}
.err{color:#b00020}.ok{color:#146c2e}code{background:#eee;padding:.1rem .3rem}
</style>
</head>
<body>
<h1>${escapeHtml(title)}</h1>
${inner}
</body>
</html>`;
}

function sendPage(reply: FastifyReply, status: number, html: string) {
  return reply
    .code(status)
    .header("content-type", "text/html; charset=utf-8")
    .header("cache-control", "no-store")
    .header(
      "content-security-policy",
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    )
    .send(html);
}

const entryForm = (userCode: string, error?: string): string =>
  pageShell(
    "Authorize a CLI client",
    `${error ? `<p class="err">${escapeHtml(error)}</p>` : ""}
<p>Enter the code shown by your coding-agent CLI and your Web Design
Extractor API key. The key identifies you as the approving owner; it
is not stored by this page.</p>
<form method="post" action="/oauth/device">
<input type="hidden" name="step" value="review">
<label for="user_code">Device code</label>
<input id="user_code" name="user_code" value="${escapeHtml(userCode)}"
  autocomplete="off" autocapitalize="characters" required>
<label for="api_key">API key</label>
<input id="api_key" name="api_key" type="password"
  autocomplete="off" required>
<button type="submit">Review request</button>
</form>`,
  );

export function registerOAuthRoutes(
  app: FastifyInstance,
  deps: OAuthRouteDeps,
): void {
  const { config, repo } = deps;
  const base = () => publicBaseUrl(config);

  /* --------------------------- discovery --------------------------- */

  const protectedResource = async (_req: FastifyRequest, reply: FastifyReply) =>
    reply.header("cache-control", "no-store").send({
      resource: mcpAudience(config),
      authorization_servers: [base()],
      scopes_supported: [...KNOWN_SCOPES],
      bearer_methods_supported: ["header"],
      resource_name: "Web Design Extractor MCP",
    });
  app.get("/.well-known/oauth-protected-resource", protectedResource);
  app.get("/.well-known/oauth-protected-resource/mcp", protectedResource);

  app.get("/.well-known/oauth-authorization-server", async (_req, reply) =>
    reply.header("cache-control", "no-store").send({
      issuer: base(),
      device_authorization_endpoint: `${base()}/oauth/device_authorization`,
      token_endpoint: `${base()}/oauth/token`,
      revocation_endpoint: `${base()}/oauth/revoke`,
      grant_types_supported: [DEVICE_GRANT_TYPE, "refresh_token"],
      scopes_supported: [...KNOWN_SCOPES],
      token_endpoint_auth_methods_supported: ["none"],
      // Device grant only: no authorization endpoint, hence no
      // response types. Clients must not attempt a browser
      // redirect flow against this server.
      response_types_supported: [],
    }),
  );

  /* ----------------------- device authorization ----------------------- */

  app.post(
    "/oauth/device_authorization",
    {
      config: {
        rateLimit: {
          max: 20,
          timeWindow: 60_000,
          keyGenerator: (req: FastifyRequest) => `oauth-device:${req.ip}`,
        },
      },
    },
    async (req, reply) => {
      const parsed = deviceAuthorizationBody.safeParse(req.body ?? {});
      if (!parsed.success) {
        return sendOAuthError(
          reply,
          new OAuthError(400, "invalid_request", "Invalid request body."),
        );
      }
      try {
        const result = await createDeviceAuthorization(repo, config, {
          clientId: parsed.data.client_id,
          scope: parsed.data.scope,
          resource: parsed.data.resource,
        });
        return reply
          .header("cache-control", "no-store")
          .header("pragma", "no-cache")
          .send({
            device_code: result.deviceCode,
            user_code: result.userCode,
            verification_uri: result.verificationUri,
            verification_uri_complete: result.verificationUriComplete,
            expires_in: result.expiresIn,
            interval: result.interval,
          });
      } catch (error) {
        if (error instanceof OAuthError) return sendOAuthError(reply, error);
        throw error;
      }
    },
  );

  /* ------------------------ verification page ------------------------ */

  app.get("/oauth/device", async (req, reply) => {
    const query = z
      .object({ user_code: z.string().max(32).optional() })
      .safeParse(req.query);
    const userCode = query.success ? (query.data.user_code ?? "") : "";
    return sendPage(reply, 200, entryForm(userCode));
  });

  app.post(
    "/oauth/device",
    {
      config: {
        rateLimit: {
          // Brute-forcing user codes / API keys is the threat here.
          max: 10,
          timeWindow: 60_000,
          keyGenerator: (req: FastifyRequest) => `oauth-approve:${req.ip}`,
        },
      },
    },
    async (req, reply) => {
      const parsed = devicePageBody.safeParse(req.body ?? {});
      if (!parsed.success) {
        return sendPage(
          reply,
          400,
          entryForm("", "Invalid request. Please try again."),
        );
      }
      const {
        step,
        user_code: userCodeRaw,
        api_key: apiKey,
        decision,
      } = parsed.data;
      const userCode = normalizeUserCode(userCodeRaw ?? "");
      const genericError =
        "That code or API key was not accepted. Check both and try again.";
      if (!userCode || !apiKey) {
        return sendPage(reply, 400, entryForm(userCodeRaw ?? "", genericError));
      }
      const principal = await authenticateApiKey(repo, apiKey.trim());
      const pending = principal
        ? await findPendingDeviceApproval(repo, userCode)
        : null;
      if (!principal || !pending) {
        return sendPage(reply, 400, entryForm(userCodeRaw ?? "", genericError));
      }

      if (step !== "decide") {
        // Review step: show exactly what approval would grant. The
        // API key is NOT carried into the next form; the owner
        // re-enters it to decide, so this page holds no credential.
        const scopes = pending.requestedScopes
          .map((s) => `<code>${escapeHtml(s)}</code>`)
          .join(" ");
        return sendPage(
          reply,
          200,
          pageShell(
            "Review authorization request",
            `<p>Client <code>${escapeHtml(pending.clientId)}</code> is
requesting access as owner <code>${escapeHtml(principal.ownerId)}</code>
with scopes: ${scopes}.</p>
<p>Approving issues a short-lived access token plus a refresh token
to that CLI client. Deny if you did not start this login.</p>
<form method="post" action="/oauth/device">
<input type="hidden" name="step" value="decide">
<input type="hidden" name="user_code" value="${escapeHtml(userCode)}">
<label for="api_key">API key (again, to confirm)</label>
<input id="api_key" name="api_key" type="password" autocomplete="off" required>
<button type="submit" name="decision" value="approve">Approve</button>
<button type="submit" name="decision" value="deny">Deny</button>
</form>`,
          ),
        );
      }

      if (!decision) {
        return sendPage(reply, 400, entryForm(userCodeRaw ?? "", genericError));
      }
      const decided = await decideDeviceApproval(repo, {
        userCode,
        approve: decision === "approve",
        principal,
      });
      if (!decided) {
        return sendPage(reply, 400, entryForm("", genericError));
      }
      return sendPage(
        reply,
        200,
        pageShell(
          decision === "approve" ? "Approved" : "Denied",
          decision === "approve"
            ? `<p class="ok">Approved. Return to your CLI — it will
finish signing in automatically. You can close this page.</p>`
            : `<p>Denied. No token was issued. You can close this page.</p>`,
        ),
      );
    },
  );

  /* ------------------------------ token ------------------------------ */

  app.post(
    "/oauth/token",
    {
      config: {
        rateLimit: {
          // Polling every `interval` seconds is legitimate; the
          // per-code slow_down rule is the real discipline. This cap
          // only stops outright flooding.
          max: 120,
          timeWindow: 60_000,
          keyGenerator: (req: FastifyRequest) => `oauth-token:${req.ip}`,
        },
      },
    },
    async (req, reply) => {
      const parsed = tokenBody.safeParse(req.body ?? {});
      if (!parsed.success) {
        return sendOAuthError(
          reply,
          new OAuthError(400, "invalid_request", "Invalid request body."),
        );
      }
      try {
        const body = parsed.data;
        let tokens;
        if (body.grant_type === DEVICE_GRANT_TYPE) {
          tokens = await redeemDeviceCode(repo, config, {
            deviceCode: body.device_code,
            clientId: body.client_id,
          });
        } else if (body.grant_type === "refresh_token") {
          tokens = await redeemRefreshToken(repo, config, {
            refreshToken: body.refresh_token,
            clientId: body.client_id,
            scope: body.scope,
          });
        } else {
          throw new OAuthError(
            400,
            "unsupported_grant_type",
            "Only the device_code and refresh_token grants are supported.",
          );
        }
        return reply
          .header("cache-control", "no-store")
          .header("pragma", "no-cache")
          .send({
            access_token: tokens.accessToken,
            token_type: tokens.tokenType,
            expires_in: tokens.expiresIn,
            refresh_token: tokens.refreshToken,
            scope: tokens.scope,
          });
      } catch (error) {
        if (error instanceof OAuthError) return sendOAuthError(reply, error);
        throw error;
      }
    },
  );

  /* ------------------------------ revoke ------------------------------ */

  app.post(
    "/oauth/revoke",
    {
      config: {
        rateLimit: {
          max: 60,
          timeWindow: 60_000,
          keyGenerator: (req: FastifyRequest) => `oauth-revoke:${req.ip}`,
        },
      },
    },
    async (req, reply) => {
      const parsed = revokeBody.safeParse(req.body ?? {});
      if (parsed.success) {
        await revokeToken(repo, {
          token: parsed.data.token,
          clientId: parsed.data.client_id,
        });
      }
      // RFC 7009: 200 regardless of whether the token existed.
      return reply
        .code(200)
        .header("cache-control", "no-store")
        .header("pragma", "no-cache")
        .send({});
    },
  );
}
