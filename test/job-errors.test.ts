import { describe, expect, it } from "vitest";
import {
  JobCancelledError,
  JobTimeoutError,
  sanitizeError,
  sanitizeWarningMessage,
} from "../src/jobs/errors.js";
import { TargetBlockedError } from "../src/security/url-policy.js";

describe("sanitizeError", () => {
  it("never leaks paths, hosts, credentials or stack text", () => {
    const dirty = new Error(
      "boom at /home/app/storage/jobs/123 (postgres://u:p@db.internal:5432/x)",
    );
    const sanitized = sanitizeError(dirty);
    expect(sanitized.code).toBe("EXTRACTION_FAILED");
    expect(sanitized.message).not.toContain("/home");
    expect(sanitized.message).not.toContain("db.internal");
    expect(sanitized.transient).toBe(false);
  });

  it("classifies transient network/browser/timeout failures", () => {
    const cases: [Error, string][] = [
      [new Error("connect ECONNRESET 93.184.216.34:443"), "NETWORK_ERROR"],
      [new Error("getaddrinfo EAI_AGAIN example.com"), "NETWORK_ERROR"],
      [new Error("page.goto: Timeout 30000ms exceeded"), "EXTRACTION_TIMEOUT"],
      [
        new Error("Target page, context or browser has been closed"),
        "BROWSER_CRASHED",
      ],
      [
        new Error("net::ERR_CONNECTION_REFUSED at https://x"),
        "NAVIGATION_FAILED",
      ],
      [new JobTimeoutError(), "EXTRACTION_TIMEOUT"],
    ];
    for (const [error, code] of cases) {
      const sanitized = sanitizeError(error);
      expect(sanitized.code).toBe(code);
      expect(sanitized.transient).toBe(true);
    }
  });

  it("target-blocked and cancelled are not transient", () => {
    expect(
      sanitizeError(new TargetBlockedError("Hostname x resolves to 10.0.0.1")),
    ).toMatchObject({ code: "TARGET_BLOCKED", transient: false });
    expect(sanitizeError(new JobCancelledError())).toMatchObject({
      code: "EXTRACTION_CANCELLED",
      transient: false,
    });
  });

  it("sanitizeWarningMessage strips paths and credentials", () => {
    const cleaned = sanitizeWarningMessage(
      "failed /var/app/storage/a.png via https://user:pass@cdn.example/a.png",
    );
    expect(cleaned).not.toContain("/var/app");
    expect(cleaned).not.toContain("pass");
    expect(sanitizeWarningMessage("HTTP 404")).toBe("HTTP 404");
  });
});
