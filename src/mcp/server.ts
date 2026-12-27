import {
  createMcpHandler,
  type AuthInfo,
  type McpHttpHandler,
} from "@modelcontextprotocol/server";
import type { AuthenticatedPrincipal } from "../auth/api-keys.js";
import { createMcpServer, type McpToolDeps } from "./tools.js";

/**
 * MCP Streamable HTTP transport (Milestone 4), mounted at `/mcp` on
 * the Fastify app (src/api/app.ts).
 *
 * Auth model: the Fastify layer authenticates the same Bearer API
 * key as REST before dispatch and passes the resulting principal to
 * the SDK handler as `authInfo` (pass-through; the SDK performs no
 * token verification of its own). The factory below refuses to
 * build a server without a principal, so there is no unauthenticated
 * remote MCP surface. The raw API key is never placed in authInfo —
 * only the non-secret key id / owner / scopes travel with the
 * request.
 */

export const MCP_ENDPOINT = "/mcp";

export function principalToAuthInfo(
  principal: AuthenticatedPrincipal,
): AuthInfo {
  return {
    // Placeholder, not a credential: the real key was already
    // verified by the Fastify auth hook and must not be copied
    // into SDK structures that might be logged.
    token: principal.apiKeyId,
    clientId: principal.ownerId,
    scopes: principal.scopes,
    extra: {
      ownerId: principal.ownerId,
      projectId: principal.projectId,
      apiKeyId: principal.apiKeyId,
      scopes: principal.scopes,
    },
  };
}

function principalFromAuthInfo(
  authInfo: AuthInfo | undefined,
): AuthenticatedPrincipal {
  const extra = authInfo?.extra;
  if (
    !extra ||
    typeof extra.ownerId !== "string" ||
    typeof extra.apiKeyId !== "string" ||
    !Array.isArray(extra.scopes)
  ) {
    // Should be unreachable: /mcp is behind the API-key auth hook.
    throw new Error("MCP request without authenticated principal");
  }
  return {
    ownerId: extra.ownerId,
    projectId: typeof extra.projectId === "string" ? extra.projectId : null,
    apiKeyId: extra.apiKeyId,
    scopes: extra.scopes.filter(
      (scope): scope is string => typeof scope === "string",
    ),
  };
}

/**
 * One handler for the process; the SDK factory builds a fresh
 * McpServer per HTTP request, bound to that request's principal.
 * Legacy (2025-era) stateless serving stays enabled (SDK default)
 * so current MCP clients work; modern per-request traffic is
 * answered as JSON (tools emit no mid-call notifications).
 */
export function createMcpHttpHandler(
  deps: McpToolDeps,
  version: string,
): McpHttpHandler {
  return createMcpHandler(
    (ctx) =>
      createMcpServer(deps, principalFromAuthInfo(ctx.authInfo), version),
    { responseMode: "json" },
  );
}
