import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/api/app.js";
import { issueApiKey } from "../src/auth/api-keys.js";
import { loadConfig, type AppConfig } from "../src/config.js";
import { InMemoryRepository } from "../src/db/in-memory-repository.js";
import type { ExtractionQueue } from "../src/jobs/queue.js";

/**
 * OAuth device grant (RFC 8628) integration tests: full
 * pending -> approve -> token flow over Fastify inject with the
 * in-memory repository, plus deny/expiry/slow_down/scope/refresh/
 * revoke and discovery metadata. API-key auth must keep working.
 */

class StubQueue implements ExtractionQueue {
  enqueued: { jobId: string; ownerId: string }[] = [];
  async enqueue(payload: { jobId: string; ownerId: string }): Promise<void> {
    this.enqueued.push(payload);
  }
  async ping(): Promise<void> {}
  async workerCount(): Promise<number | null> {
    return null;
  }
  async close(): Promise<void> {}
}

interface Harness {
  app: FastifyInstance;
  repo: InMemoryRepository;
  storageRoot: string;
  aliceKey: string;
  readOnlyKey: string;
}

async function makeHarness(
  configOverrides: Partial<AppConfig> = {},
): Promise<Harness> {
  const storageRoot = await mkdtemp(path.join(tmpdir(), "wde-oauth-test-"));
  const config: AppConfig = {
    ...loadConfig({ NODE_ENV: "test" }),
    storageRoot,
    rateLimitMax: 10_000,
    ...configOverrides,
  };
  const repo = new InMemoryRepository();
  const app = await buildApp({
    config,
    repo,
    queue: new StubQueue(),
    logger: false,
  });
  const aliceKey = (
    await issueApiKey(repo, { ownerId: "alice" }, { label: "main" })
  ).rawKey;
  const readOnlyKey = (
    await issueApiKey(
      repo,
      { ownerId: "alice" },
      { label: "readonly", scopes: ["extract:read"] },
    )
  ).rawKey;
  return { app, repo, storageRoot, aliceKey, readOnlyKey };
}

const form = (fields: Record<string, string>) => ({
  headers: { "content-type": "application/x-www-form-urlencoded" },
  payload: new URLSearchParams(fields).toString(),
});

async function startFlow(h: Harness, fields: Record<string, string> = {}) {
  const res = await h.app.inject({
    method: "POST",
    url: "/oauth/device_authorization",
    ...form({ client_id: "opencode", ...fields }),
  });
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as {
    device_code: string;
    user_code: string;
    verification_uri: string;
    verification_uri_complete: string;
    expires_in: number;
    interval: number;
  };
}

async function poll(h: Harness, deviceCode: string, clientId = "opencode") {
  return h.app.inject({
    method: "POST",
    url: "/oauth/token",
    ...form({
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: deviceCode,
      client_id: clientId,
    }),
  });
}

async function decide(
  h: Harness,
  userCode: string,
  apiKey: string,
  decision: "approve" | "deny",
) {
  return h.app.inject({
    method: "POST",
    url: "/oauth/device",
    ...form({ step: "decide", user_code: userCode, api_key: apiKey, decision }),
  });
}

/** Start + approve + redeem; returns the token response body. */
async function login(
  h: Harness,
  apiKey: string,
  fields: Record<string, string> = {},
) {
  const flow = await startFlow(h, fields);
  const approved = await decide(h, flow.user_code, apiKey, "approve");
  expect(approved.statusCode).toBe(200);
  expect(approved.body).toContain("Approved");
  const res = await poll(h, flow.device_code);
  expect(res.statusCode, res.body).toBe(200);
  return { flow, tokens: res.json() };
}

describe("OAuth device grant", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });
  afterEach(async () => {
    await h.app.close();
    await rm(h.storageRoot, { recursive: true, force: true });
  });

  it("full flow: pending -> approve -> token -> REST + MCP tool call", async () => {
    const flow = await startFlow(h);
    expect(flow.user_code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect(flow.verification_uri).toContain("/oauth/device");
    expect(flow.verification_uri_complete).toContain(flow.user_code);
    expect(flow.interval).toBeGreaterThan(0);

    const pending = await poll(h, flow.device_code);
    expect(pending.statusCode).toBe(400);
    expect(pending.json().error).toBe("authorization_pending");

    // Review step shows client + scopes, does not decide anything.
    const review = await h.app.inject({
      method: "POST",
      url: "/oauth/device",
      ...form({
        step: "review",
        user_code: flow.user_code,
        api_key: h.aliceKey,
      }),
    });
    expect(review.statusCode).toBe(200);
    expect(review.body).toContain("opencode");
    expect(review.body).toContain("extract:write");
    expect(review.body).not.toContain(h.aliceKey);

    const approved = await decide(h, flow.user_code, h.aliceKey, "approve");
    expect(approved.statusCode).toBe(200);

    const tokenRes = await poll(h, flow.device_code);
    expect(tokenRes.statusCode).toBe(200);
    const tokens = tokenRes.json();
    expect(tokens.access_token).toMatch(/^wde_at_/);
    expect(tokens.refresh_token).toMatch(/^wde_rt_/);
    expect(tokens.token_type).toBe("Bearer");
    expect(tokens.scope).toContain("extract:read");

    // Single issuance: redeeming again is invalid_grant.
    const again = await poll(h, flow.device_code);
    expect(again.statusCode).toBe(400);
    expect(again.json().error).toBe("invalid_grant");

    // REST with the OAuth token.
    const created = await h.app.inject({
      method: "POST",
      url: "/v1/extractions",
      headers: { authorization: `Bearer ${tokens.access_token}` },
      payload: { url: "https://example.com/" },
    });
    expect(created.statusCode).toBe(202);
    const jobId = created.json().id;

    // MCP tool call with the OAuth token.
    const mcp = await h.app.inject({
      method: "POST",
      url: "/mcp",
      headers: {
        authorization: `Bearer ${tokens.access_token}`,
        accept: "application/json, text/event-stream",
      },
      payload: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "get_extraction_status",
          arguments: { jobId },
        },
      },
    });
    expect(mcp.statusCode).toBe(200);
    expect(mcp.body).toContain(jobId);
  });

  it("API key auth still works and 401 carries resource_metadata", async () => {
    const ok = await h.app.inject({
      method: "GET",
      url: "/v1/extractions",
      headers: { authorization: `Bearer ${h.aliceKey}` },
    });
    expect(ok.statusCode).toBe(200);

    const unauth = await h.app.inject({ method: "POST", url: "/mcp" });
    expect(unauth.statusCode).toBe(401);
    expect(unauth.headers["www-authenticate"]).toContain("resource_metadata=");
    expect(unauth.headers["www-authenticate"]).toContain(
      "/.well-known/oauth-protected-resource",
    );
  });

  it("deny -> access_denied; wrong API key cannot approve", async () => {
    const flow = await startFlow(h);
    const wrongKey = await decide(
      h,
      flow.user_code,
      "wde_deadbeef_nope",
      "approve",
    );
    expect(wrongKey.statusCode).toBe(400);
    expect(wrongKey.body).not.toContain("Approved");

    const denied = await decide(h, flow.user_code, h.aliceKey, "deny");
    expect(denied.statusCode).toBe(200);
    const res = await poll(h, flow.device_code);
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("access_denied");
  });

  it("slow_down when polling faster than the interval", async () => {
    const flow = await startFlow(h);
    const first = await poll(h, flow.device_code);
    expect(first.json().error).toBe("authorization_pending");
    const second = await poll(h, flow.device_code);
    expect(second.statusCode).toBe(400);
    expect(second.json().error).toBe("slow_down");
  });

  it("unknown client, unknown scope, wrong client, unknown code", async () => {
    const badClient = await h.app.inject({
      method: "POST",
      url: "/oauth/device_authorization",
      ...form({ client_id: "evil-client" }),
    });
    expect(badClient.statusCode).toBe(400);
    expect(badClient.json().error).toBe("invalid_client");

    const badScope = await h.app.inject({
      method: "POST",
      url: "/oauth/device_authorization",
      ...form({ client_id: "opencode", scope: "extract:read admin:all" }),
    });
    expect(badScope.json().error).toBe("invalid_scope");

    const flow = await startFlow(h);
    await decide(h, flow.user_code, h.aliceKey, "approve");
    const wrongClient = await poll(h, flow.device_code, "codex");
    expect(wrongClient.json().error).toBe("invalid_grant");

    const unknown = await poll(h, "not-a-real-device-code");
    expect(unknown.json().error).toBe("invalid_grant");
  });

  it("read-only approval caps scopes: token cannot write", async () => {
    // Client asks for read+write; approving key is read-only.
    const { tokens } = await login(h, h.readOnlyKey);
    expect(tokens.scope).toBe("extract:read");

    const write = await h.app.inject({
      method: "POST",
      url: "/v1/extractions",
      headers: { authorization: `Bearer ${tokens.access_token}` },
      payload: { url: "https://example.com/" },
    });
    expect(write.statusCode).toBe(403);

    const read = await h.app.inject({
      method: "GET",
      url: "/v1/extractions",
      headers: { authorization: `Bearer ${tokens.access_token}` },
    });
    expect(read.statusCode).toBe(200);
  });

  it("refresh rotation: old refresh reuse revokes the family", async () => {
    const { tokens } = await login(h, h.aliceKey);
    const refreshed = await h.app.inject({
      method: "POST",
      url: "/oauth/token",
      ...form({
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token,
        client_id: "opencode",
      }),
    });
    expect(refreshed.statusCode).toBe(200);
    const next = refreshed.json();
    expect(next.access_token).not.toBe(tokens.access_token);
    expect(next.refresh_token).not.toBe(tokens.refresh_token);

    // New access token works.
    const ok = await h.app.inject({
      method: "GET",
      url: "/v1/extractions",
      headers: { authorization: `Bearer ${next.access_token}` },
    });
    expect(ok.statusCode).toBe(200);

    // Reusing the rotated-out refresh token = theft signal.
    const reuse = await h.app.inject({
      method: "POST",
      url: "/oauth/token",
      ...form({
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token,
        client_id: "opencode",
      }),
    });
    expect(reuse.statusCode).toBe(400);
    expect(reuse.json().error).toBe("invalid_grant");

    // Whole family revoked, including the newest access token.
    const after = await h.app.inject({
      method: "GET",
      url: "/v1/extractions",
      headers: { authorization: `Bearer ${next.access_token}` },
    });
    expect(after.statusCode).toBe(401);
  });

  it("revoke: access token rejected afterwards; revoke is idempotent", async () => {
    const { tokens } = await login(h, h.aliceKey);
    const revoke = await h.app.inject({
      method: "POST",
      url: "/oauth/revoke",
      ...form({ token: tokens.refresh_token, client_id: "opencode" }),
    });
    expect(revoke.statusCode).toBe(200);

    const after = await h.app.inject({
      method: "GET",
      url: "/v1/extractions",
      headers: { authorization: `Bearer ${tokens.access_token}` },
    });
    expect(after.statusCode).toBe(401);

    const again = await h.app.inject({
      method: "POST",
      url: "/oauth/revoke",
      ...form({ token: "wde_rt_doesnotexist", client_id: "opencode" }),
    });
    expect(again.statusCode).toBe(200);
  });

  it("discovery metadata documents", async () => {
    const pr = await h.app.inject({
      method: "GET",
      url: "/.well-known/oauth-protected-resource",
    });
    expect(pr.statusCode).toBe(200);
    const prBody = pr.json();
    expect(prBody.resource).toContain("/mcp");
    expect(prBody.authorization_servers).toHaveLength(1);
    expect(prBody.scopes_supported).toContain("extract:read");

    const prMcp = await h.app.inject({
      method: "GET",
      url: "/.well-known/oauth-protected-resource/mcp",
    });
    expect(prMcp.statusCode).toBe(200);

    const as = await h.app.inject({
      method: "GET",
      url: "/.well-known/oauth-authorization-server",
    });
    expect(as.statusCode).toBe(200);
    const asBody = as.json();
    expect(asBody.device_authorization_endpoint).toContain(
      "/oauth/device_authorization",
    );
    expect(asBody.token_endpoint).toContain("/oauth/token");
    expect(asBody.grant_types_supported).toContain(
      "urn:ietf:params:oauth:grant-type:device_code",
    );
    expect(asBody.grant_types_supported).toContain("refresh_token");
  });

  it("verification page escapes reflected input (no XSS)", async () => {
    const res = await h.app.inject({
      method: "GET",
      url: `/oauth/device?user_code=${encodeURIComponent('"><script>alert(1)</script>')}`,
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.body).not.toContain("<script>alert(1)</script>");
    expect(res.headers["content-security-policy"]).toContain(
      "default-src 'none'",
    );
  });
});

describe("OAuth device grant expiry", () => {
  it("expired device code -> expired_token and cannot be approved", async () => {
    const h = await makeHarness({ oauthDeviceCodeTtlMs: 50 });
    try {
      const flow = await startFlow(h);
      await new Promise((r) => setTimeout(r, 80));
      const res = await poll(h, flow.device_code);
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe("expired_token");
      const approve = await decide(h, flow.user_code, h.aliceKey, "approve");
      expect(approve.statusCode).toBe(400);
    } finally {
      await h.app.close();
      await rm(h.storageRoot, { recursive: true, force: true });
    }
  });
});

describe("wde login device-flow client", () => {
  it("polls through pending + slow_down, then returns tokens", async () => {
    const { deviceLogin } = await import("../src/auth/device-login.js");
    const responses = [
      {
        device_code: "dc",
        user_code: "ABCD-EFGH",
        verification_uri: "http://x/oauth/device",
        verification_uri_complete: "http://x/oauth/device?user_code=ABCD-EFGH",
        expires_in: 600,
        interval: 5,
      },
      { error: "authorization_pending" },
      { error: "slow_down" },
      {
        access_token: "wde_at_x",
        refresh_token: "wde_rt_y",
        token_type: "Bearer",
        expires_in: 3600,
        scope: "extract:read",
      },
    ];
    const sleeps: number[] = [];
    let prompt: string | undefined;
    const result = await deviceLogin({
      server: "http://127.0.0.1:3000",
      fetchFn: (async () => {
        const body = responses.shift() as Record<string, unknown>;
        const ok = !("error" in body);
        return {
          ok,
          status: ok ? 200 : 400,
          json: async () => body,
        } as Response;
      }) as typeof fetch,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      onPrompt: ({ userCode }) => {
        prompt = userCode;
      },
    });
    expect(prompt).toBe("ABCD-EFGH");
    expect(result.accessToken).toBe("wde_at_x");
    // slow_down increased the polling interval by 5s.
    expect(sleeps).toEqual([5_000, 5_000, 10_000]);
  });
});
