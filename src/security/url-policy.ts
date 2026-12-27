import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

/**
 * SSRF target policy (default deny).
 *
 * A target URL is allowed only when:
 * - protocol is http: or https: and the URL carries no credentials;
 * - the hostname is not localhost / *.localhost / *.local / *.internal;
 * - EVERY address the hostname resolves to is a public unicast address
 *   (private, loopback, link-local, CGNAT, multicast, documentation,
 *   benchmarking, unspecified and other reserved ranges are rejected,
 *   for IPv4, IPv6, and IPv4-mapped/embedded IPv6 forms).
 *
 * Known residual risk: DNS rebinding TOCTOU. We validate the addresses a
 * hostname resolves to, but the browser / fetch stack resolves the name
 * again when connecting, and a hostile authoritative server could answer
 * differently the second time (short TTL). Fully closing this requires
 * connecting to the validated IP with Host/SNI pinning or an egress
 * firewall/proxy around the worker. See docs/SECURITY.md.
 */

export type DnsResolver = (hostname: string) => Promise<string[]>;

export interface UrlPolicyOptions {
  /**
   * Allow non-public targets. `true` allows all of them (dangerous, test
   * fixtures only). An array is an allowlist of `host` or `host:port`
   * entries that may be non-public; everything else stays default-deny.
   */
  allowPrivateTargets?: boolean | string[];
  /** Injectable resolver for deterministic tests. */
  resolve?: DnsResolver;
}

export class TargetBlockedError extends Error {
  readonly code = "TARGET_BLOCKED";
  constructor(message: string) {
    super(message);
    this.name = "TargetBlockedError";
  }
}

const defaultResolver: DnsResolver = async (hostname) => {
  const records = await lookup(hostname, { all: true, verbatim: true });
  return records.map((r) => r.address);
};

/* ------------------------------------------------------------------ */
/* IP classification                                                   */
/* ------------------------------------------------------------------ */

function parseIpv4(ip: string): number[] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    octets.push(n);
  }
  return octets;
}

/** True when the IPv4 address is NOT a public unicast address. */
export function isNonPublicIpv4(ip: string): boolean {
  const o = parseIpv4(ip);
  if (!o) return true; // unparsable -> deny
  const [a, b, c] = o as [number, number, number, number];
  if (a === 0) return true; // 0.0.0.0/8 "this host"
  if (a === 10) return true; // private
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // loopback
  if (a === 169 && b === 254) return true; // link-local (cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // private
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 IETF special
  if (a === 192 && b === 0 && c === 2) return true; // TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return true; // 6to4 relay (deprecated)
  if (a === 192 && b === 168) return true; // private
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast + reserved + broadcast
  return false;
}

/** Expand an IPv6 address to 8 16-bit groups, or null when invalid. */
export function parseIpv6(ip: string): number[] | null {
  let addr = ip.toLowerCase().split("%")[0] as string; // strip zone id
  const v4Tail = addr.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (v4Tail) {
    const o = parseIpv4(v4Tail[1] as string);
    if (!o) return null;
    const hi = ((o[0] as number) << 8) | (o[1] as number);
    const lo = ((o[2] as number) << 8) | (o[3] as number);
    addr =
      addr.slice(0, addr.length - (v4Tail[1] as string).length) +
      hi.toString(16) +
      ":" +
      lo.toString(16);
  }
  const halves = addr.split("::");
  if (halves.length > 2) return null;
  const parseHalf = (s: string): number[] | null => {
    if (s === "") return [];
    const groups: number[] = [];
    for (const g of s.split(":")) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
      groups.push(parseInt(g, 16));
    }
    return groups;
  };
  const left = parseHalf(halves[0] as string);
  if (!left) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const right = parseHalf(halves[1] as string);
  if (!right) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

function embeddedIpv4(groups: number[]): string {
  const hi = groups[6] as number;
  const lo = groups[7] as number;
  return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
}

/** True when the IPv6 address is NOT a public unicast address. */
export function isNonPublicIpv6(ip: string): boolean {
  const g = parseIpv6(ip);
  if (!g) return true; // unparsable -> deny
  const [a, b, c, d] = g as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const allZeroHead =
    a === 0 && b === 0 && c === 0 && d === 0 && g[4] === 0 && g[5] === 0;
  if (allZeroHead && g[6] === 0 && (g[7] === 0 || g[7] === 1)) return true; // :: and ::1
  // IPv4-mapped ::ffff:a.b.c.d
  if (
    a === 0 &&
    b === 0 &&
    c === 0 &&
    d === 0 &&
    g[4] === 0 &&
    g[5] === 0xffff
  ) {
    return isNonPublicIpv4(embeddedIpv4(g));
  }
  // NAT64 well-known prefix 64:ff9b::/96 embeds an IPv4 address
  if (
    a === 0x0064 &&
    b === 0xff9b &&
    c === 0 &&
    d === 0 &&
    g[4] === 0 &&
    g[5] === 0
  ) {
    return isNonPublicIpv4(embeddedIpv4(g));
  }
  if (a === 0x0100 && b === 0 && c === 0 && d === 0) return true; // 100::/64 discard
  if (a === 0x2001 && b === 0x0db8) return true; // documentation
  if (a === 0x2001 && b === 0x0002) return true; // benchmarking 2001:2::/48
  if ((a & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((a & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((a & 0xff00) === 0xff00) return true; // multicast
  if (a === 0x2002) {
    // 6to4 2002::/16 embeds IPv4 in groups 1-2; deny non-public embeds
    const v4 = `${b >> 8}.${b & 0xff}.${c >> 8}.${c & 0xff}`;
    if (isNonPublicIpv4(v4)) return true;
  }
  return false;
}

/** True when the IP literal (v4 or v6) is not public unicast. */
export function isNonPublicIp(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) return isNonPublicIpv4(ip);
  if (kind === 6) return isNonPublicIpv6(ip);
  return true; // not an IP literal -> deny in IP context
}

/* ------------------------------------------------------------------ */
/* URL validation                                                      */
/* ------------------------------------------------------------------ */

function isPrivateAllowlisted(
  url: URL,
  allow: boolean | string[] | undefined,
): boolean {
  if (allow === true) return true;
  if (Array.isArray(allow)) {
    const host = url.hostname.toLowerCase();
    const hostPort = url.port ? `${host}:${url.port}` : host;
    return allow.some((entry) => {
      const e = entry.toLowerCase();
      return e === host || e === hostPort;
    });
  }
  return false;
}

/**
 * Synchronous shape checks only (protocol, credentials, obvious local
 * names, IP-literal ranges). Does NOT resolve DNS — use
 * {@link assertUrlAllowed} before actually connecting.
 */
export function validateTargetUrl(
  raw: string,
  options: UrlPolicyOptions = {},
): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new TargetBlockedError(`Invalid URL: ${raw}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new TargetBlockedError(`Unsupported protocol: ${url.protocol}`);
  }
  if (url.username || url.password) {
    throw new TargetBlockedError(
      "URLs with embedded credentials are not allowed",
    );
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) throw new TargetBlockedError("URL has no hostname");
  if (isPrivateAllowlisted(url, options.allowPrivateTargets)) return url;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa")
  ) {
    throw new TargetBlockedError(`Local hostname blocked: ${host}`);
  }
  if (isIP(host) && isNonPublicIp(host)) {
    throw new TargetBlockedError(`Non-public IP blocked: ${host}`);
  }
  return url;
}

/**
 * Full check including DNS resolution: every resolved address must be
 * public. Call this for the initial URL, every redirect hop, and every
 * browser subresource request.
 */
export async function assertUrlAllowed(
  raw: string,
  options: UrlPolicyOptions = {},
): Promise<URL> {
  const url = validateTargetUrl(raw, options);
  if (isPrivateAllowlisted(url, options.allowPrivateTargets)) return url;
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (isIP(host)) return url; // literal already range-checked above
  const resolve = options.resolve ?? defaultResolver;
  let addresses: string[];
  try {
    addresses = await resolve(host);
  } catch {
    throw new TargetBlockedError(`DNS resolution failed for ${host}`);
  }
  if (addresses.length === 0) {
    throw new TargetBlockedError(
      `DNS resolution returned no addresses for ${host}`,
    );
  }
  for (const address of addresses) {
    if (isNonPublicIp(address)) {
      throw new TargetBlockedError(
        `Hostname ${host} resolves to non-public address ${address}`,
      );
    }
  }
  return url;
}

/**
 * Stateful validator with a per-hostname cache, for intercepting the many
 * subresource requests of one extraction job without a DNS lookup each.
 */
export class UrlPolicy {
  private readonly cache = new Map<string, Promise<void>>();
  constructor(private readonly options: UrlPolicyOptions = {}) {}

  async assertAllowed(raw: string): Promise<URL> {
    const url = validateTargetUrl(raw, this.options);
    // Cache per origin (host:port), not per hostname: an allowlisted
    // fixture origin must not implicitly allow other ports on the
    // same host.
    const key = `${url.protocol}//${url.host.toLowerCase()}`;
    let pending = this.cache.get(key);
    if (!pending) {
      pending = assertUrlAllowed(raw, this.options).then(() => undefined);
      this.cache.set(key, pending);
    }
    await pending;
    return url;
  }

  /** Non-throwing variant for request interception. */
  async isAllowed(raw: string): Promise<boolean> {
    try {
      await this.assertAllowed(raw);
      return true;
    } catch {
      return false;
    }
  }
}
