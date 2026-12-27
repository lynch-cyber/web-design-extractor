import { describe, expect, it } from "vitest";
import {
  assertUrlAllowed,
  isNonPublicIp,
  TargetBlockedError,
  UrlPolicy,
  validateTargetUrl,
} from "../src/security/url-policy.js";

describe("isNonPublicIp", () => {
  it.each([
    "127.0.0.1",
    "10.0.0.5",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.1.1",
    "169.254.169.254", // cloud metadata
    "100.64.0.1", // CGNAT
    "100.127.255.255",
    "0.0.0.0",
    "0.1.2.3", // 0.0.0.0/8
    "192.0.2.1", // TEST-NET-1
    "198.51.100.1",
    "203.0.113.1",
    "198.18.0.1", // benchmarking
    "224.0.0.1", // multicast
    "255.255.255.255",
    "::1",
    "::",
    "fe80::1", // link-local
    "fd00::1", // unique local
    "fc12:3456::1",
    "ff02::1", // multicast
    "2001:db8::1", // documentation
    "100::1", // discard
    "::ffff:127.0.0.1", // IPv4-mapped loopback
    "::ffff:7f00:1", // same, hex form
    "::ffff:10.0.0.1",
    "64:ff9b::a9fe:a9fe", // NAT64 embedding 169.254.169.254
    "2002:7f00:1::1", // 6to4 embedding 127.0.0.1
    "not-an-ip",
  ])("blocks %s", (ip) => {
    expect(isNonPublicIp(ip)).toBe(true);
  });

  it.each([
    "93.184.216.34", // example.com
    "8.8.8.8",
    "1.1.1.1",
    "172.32.0.1", // just outside 172.16/12
    "100.128.0.1", // just outside CGNAT /10
    "2606:4700:4700::1111",
    "2001:4860:4860::8888",
    "::ffff:8.8.8.8", // mapped public
  ])("allows public %s", (ip) => {
    expect(isNonPublicIp(ip)).toBe(false);
  });
});

describe("validateTargetUrl", () => {
  it.each([
    "http://127.0.0.1/admin",
    "http://[::1]/",
    "http://[::ffff:127.0.0.1]/",
    "http://0.0.0.0/",
    "http://localhost:3000/",
    "http://app.localhost/",
    "http://printer.local/",
    "http://metadata.internal/",
    "ftp://example.com/file",
    "file:///etc/passwd",
    "https://user:pass@example.com/",
    "not a url",
  ])("blocks %s", (url) => {
    expect(() => validateTargetUrl(url)).toThrow(TargetBlockedError);
  });

  it("allows a public https URL", () => {
    expect(validateTargetUrl("https://example.com/page").hostname).toBe(
      "example.com",
    );
  });

  it("allowlist permits only the listed host:port", () => {
    const opts = { allowPrivateTargets: ["127.0.0.1:8080"] };
    expect(validateTargetUrl("http://127.0.0.1:8080/", opts).port).toBe("8080");
    expect(() => validateTargetUrl("http://127.0.0.1:9999/", opts)).toThrow(
      TargetBlockedError,
    );
  });
});

describe("assertUrlAllowed with mocked DNS", () => {
  it("allows hostname resolving only to public addresses", async () => {
    const url = await assertUrlAllowed("https://public.example/", {
      resolve: async () => ["93.184.216.34", "2606:4700:4700::1111"],
    });
    expect(url.hostname).toBe("public.example");
  });

  it("blocks hostname resolving to a private address (rebinding shape)", async () => {
    await expect(
      assertUrlAllowed("https://evil.example/", {
        resolve: async () => ["127.0.0.1"],
      }),
    ).rejects.toThrow(TargetBlockedError);
  });

  it("blocks when ANY resolved address is private", async () => {
    await expect(
      assertUrlAllowed("https://mixed.example/", {
        resolve: async () => ["93.184.216.34", "10.0.0.1"],
      }),
    ).rejects.toThrow(TargetBlockedError);
  });

  it("blocks on DNS failure / empty answer", async () => {
    await expect(
      assertUrlAllowed("https://nope.example/", {
        resolve: async () => {
          throw new Error("ENOTFOUND");
        },
      }),
    ).rejects.toThrow(TargetBlockedError);
    await expect(
      assertUrlAllowed("https://empty.example/", { resolve: async () => [] }),
    ).rejects.toThrow(TargetBlockedError);
  });
});

describe("UrlPolicy cache", () => {
  it("allowlisting one port does not allow other ports on the same host", async () => {
    const policy = new UrlPolicy({ allowPrivateTargets: ["127.0.0.1:8080"] });
    await expect(policy.isAllowed("http://127.0.0.1:8080/")).resolves.toBe(
      true,
    );
    await expect(
      policy.isAllowed("http://127.0.0.1:9999/secret"),
    ).resolves.toBe(false);
  });
});
