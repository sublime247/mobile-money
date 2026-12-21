import {
  promises as dnsPromises,
  type LookupAddress,
  type LookupOptions,
} from "dns";
import http from "http";
import https from "https";
import { isIP } from "net";
import ipaddr from "ipaddr.js";
import { SsrfBlockedError } from "../security/ssrf";

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

export type DnsLookupAllFn = (
  hostname: string,
  options: { all: true; verbatim?: boolean },
) => Promise<ResolvedAddress[]>;

export type SafeLookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | LookupAddress[],
  family?: number,
) => void;

export type SafeLookupFunction = (
  hostname: string,
  options: LookupOptions,
  callback: SafeLookupCallback,
) => void;

export interface SafeAgentOptions {
  lookupAll?: DnsLookupAllFn;
  httpAgentOptions?: Omit<http.AgentOptions, "lookup">;
  httpsAgentOptions?: Omit<https.AgentOptions, "lookup">;
}

/**
 * Normalize an IP literal by trimming whitespace, dropping IPv6 brackets,
 * and removing any zone identifier (e.g. `%eth0`).
 */
export function normalizeIpLiteral(ip: string): string {
  let cleaned = ip.trim().toLowerCase();
  if (cleaned.startsWith("[") && cleaned.endsWith("]")) {
    cleaned = cleaned.slice(1, -1);
  }
  const zoneIndex = cleaned.indexOf("%");
  if (zoneIndex !== -1) {
    cleaned = cleaned.slice(0, zoneIndex);
  }
  return cleaned;
}

const BLOCKED_IPV4_CIDRS: Array<[ipaddr.IPv4, number]> = [
  ipaddr.IPv4.parseCIDR("0.0.0.0/8"), // "This" network
  ipaddr.IPv4.parseCIDR("10.0.0.0/8"), // RFC 1918 private
  ipaddr.IPv4.parseCIDR("100.64.0.0/10"), // CGNAT (RFC 6598)
  ipaddr.IPv4.parseCIDR("127.0.0.0/8"), // Loopback
  ipaddr.IPv4.parseCIDR("169.254.0.0/16"), // Link-local & cloud metadata
  ipaddr.IPv4.parseCIDR("172.16.0.0/12"), // RFC 1918 private
  ipaddr.IPv4.parseCIDR("192.0.0.0/24"), // IETF protocol assignments
  ipaddr.IPv4.parseCIDR("192.0.2.0/24"), // TEST-NET-1
  ipaddr.IPv4.parseCIDR("192.168.0.0/16"), // RFC 1918 private
  ipaddr.IPv4.parseCIDR("198.18.0.0/15"), // Benchmarking
  ipaddr.IPv4.parseCIDR("198.51.100.0/24"), // TEST-NET-2
  ipaddr.IPv4.parseCIDR("203.0.113.0/24"), // TEST-NET-3
  ipaddr.IPv4.parseCIDR("224.0.0.0/4"), // Multicast
  ipaddr.IPv4.parseCIDR("240.0.0.0/4"), // Reserved & broadcast
];

const BLOCKED_IPV6_CIDRS: Array<[ipaddr.IPv6, number]> = [
  ipaddr.IPv6.parseCIDR("::/96"), // Unspecified, ::1 loopback, IPv4-compatible
  ipaddr.IPv6.parseCIDR("100::/64"), // Discard-only (RFC 6666)
  ipaddr.IPv6.parseCIDR("2001::/32"), // Teredo
  ipaddr.IPv6.parseCIDR("2001:db8::/32"), // Documentation
  ipaddr.IPv6.parseCIDR("fc00::/7"), // Unique local (ULA)
  ipaddr.IPv6.parseCIDR("fe80::/10"), // Link-local
  ipaddr.IPv6.parseCIDR("fec0::/10"), // Deprecated site-local
  ipaddr.IPv6.parseCIDR("ff00::/8"), // Multicast
];

const NAT64_WELL_KNOWN_PREFIX = ipaddr.IPv6.parseCIDR("64:ff9b::/96");
const SIX_TO_FOUR_PREFIX = ipaddr.IPv6.parseCIDR("2002::/16");

function isPublicUnicastIpv4(addr: ipaddr.IPv4): boolean {
  if (addr.range() !== "unicast") {
    return false;
  }
  return !BLOCKED_IPV4_CIDRS.some(([network, prefix]) =>
    addr.match(network, prefix),
  );
}

function isPublicUnicastIpv6(addr: ipaddr.IPv6): boolean {
  const range = addr.range();
  if (range === "ipv4Mapped") {
    return isPublicUnicastIpv4(addr.toIPv4Address());
  }
  if (addr.match(NAT64_WELL_KNOWN_PREFIX[0], NAT64_WELL_KNOWN_PREFIX[1])) {
    const parts = addr.parts;
    const embedded = new ipaddr.IPv4([
      (parts[6] >> 8) & 0xff,
      parts[6] & 0xff,
      (parts[7] >> 8) & 0xff,
      parts[7] & 0xff,
    ]);
    return isPublicUnicastIpv4(embedded);
  }
  if (addr.match(SIX_TO_FOUR_PREFIX[0], SIX_TO_FOUR_PREFIX[1])) {
    const parts = addr.parts;
    const embedded = new ipaddr.IPv4([
      (parts[1] >> 8) & 0xff,
      parts[1] & 0xff,
      (parts[2] >> 8) & 0xff,
      parts[2] & 0xff,
    ]);
    return isPublicUnicastIpv4(embedded);
  }
  if (range !== "unicast") {
    return false;
  }
  return !BLOCKED_IPV6_CIDRS.some(([network, prefix]) =>
    addr.match(network, prefix),
  );
}

/**
 * Returns true strictly when `ip` is a valid, publicly routable unicast
 * IPv4 or IPv6 address. Unparseable inputs return false (fail closed).
 */
export function isPublicUnicastIp(ip: string): boolean {
  const normalized = normalizeIpLiteral(ip);
  const version = isIP(normalized);
  if (version === 0) {
    return false;
  }
  try {
    const parsed = ipaddr.parse(normalized);
    if (parsed.kind() === "ipv4") {
      return isPublicUnicastIpv4(parsed as ipaddr.IPv4);
    }
    return isPublicUnicastIpv6(parsed as ipaddr.IPv6);
  } catch {
    return false;
  }
}

/**
 * Returns true when `ip` is private, loopback, link-local, metadata,
 * multicast, reserved, or unparseable.
 */
export function isBlockedPrivateOrReservedIp(ip: string): boolean {
  return !isPublicUnicastIp(ip);
}

async function defaultLookupAll(
  hostname: string,
  options: { all: true; verbatim?: boolean },
): Promise<ResolvedAddress[]> {
  const records = await dnsPromises.lookup(hostname, options);
  return records.map((record) => ({
    address: record.address,
    family: record.family === 6 ? 6 : 4,
  }));
}

/**
 * Resolves all A and AAAA records for `hostname` and verifies every returned
 * address is a public unicast IP before returning them. Fails closed on DNS
 * errors, empty answers, or any private/reserved address.
 */
export async function resolvePublicUnicastAddresses(
  hostname: string,
  lookupAll: DnsLookupAllFn = defaultLookupAll,
): Promise<ResolvedAddress[]> {
  const normalized = normalizeIpLiteral(hostname).replace(/\.$/, "");
  if (!normalized) {
    throw new SsrfBlockedError("url must contain a host", hostname);
  }

  const literalFamily = isIP(normalized);
  if (literalFamily === 4 || literalFamily === 6) {
    if (!isPublicUnicastIp(normalized)) {
      throw new SsrfBlockedError(
        `url host "${normalized}" is a private or reserved address`,
        hostname,
      );
    }
    return [{ address: normalized, family: literalFamily }];
  }

  let records: ResolvedAddress[];
  try {
    records = await lookupAll(normalized, { all: true, verbatim: true });
  } catch {
    throw new SsrfBlockedError(
      `url host "${normalized}" could not be resolved`,
      hostname,
    );
  }

  if (!Array.isArray(records) || records.length === 0) {
    throw new SsrfBlockedError(
      `url host "${normalized}" could not be resolved`,
      hostname,
    );
  }

  for (const record of records) {
    if (!isPublicUnicastIp(record.address)) {
      throw new SsrfBlockedError(
        `url host "${normalized}" resolves to a private or reserved address (${record.address})`,
        hostname,
      );
    }
  }

  return records;
}

/**
 * Creates a Node.js `dns.lookup`-compatible function that checks every A/AAAA
 * record before allowing a socket connection, preventing DNS-rebinding TOCTOU
 * attacks by pinning the validated address directly into the connection.
 */
export function createSsrfSafeLookup(
  lookupAll: DnsLookupAllFn = defaultLookupAll,
): SafeLookupFunction {
  return (
    hostname: string,
    options: LookupOptions,
    callback: SafeLookupCallback,
  ): void => {
    const requestedFamily =
      options && (options.family === 4 || options.family === 6)
        ? options.family
        : undefined;
    const returnAll = Boolean(options && options.all);

    resolvePublicUnicastAddresses(hostname, lookupAll)
      .then((records) => {
        const filtered = requestedFamily
          ? records.filter((record) => record.family === requestedFamily)
          : records;

        if (filtered.length === 0) {
          const notFound = new Error(
            `No allowed IPv${requestedFamily} address found for "${hostname}"`,
          ) as NodeJS.ErrnoException;
          notFound.code = "ENOTFOUND";
          callback(notFound, returnAll ? [] : "", requestedFamily);
          return;
        }

        if (returnAll) {
          callback(null, filtered);
          return;
        }

        callback(null, filtered[0].address, filtered[0].family);
      })
      .catch((error: unknown) => {
        const err =
          error instanceof Error
            ? (error as NodeJS.ErrnoException)
            : (new Error(String(error)) as NodeJS.ErrnoException);
        callback(err, returnAll ? [] : "", requestedFamily);
      });
  };
}

/**
 * Builds an `http.Agent` whose DNS lookup validates all A/AAAA records as
 * public unicast addresses at socket-connect time.
 */
export function createSsrfSafeHttpAgent(
  options: Omit<SafeAgentOptions, "httpsAgentOptions"> = {},
): http.Agent {
  const lookup = createSsrfSafeLookup(options.lookupAll);
  return new http.Agent({
    ...options.httpAgentOptions,
    lookup: lookup as unknown as http.AgentOptions["lookup"],
  });
}

/**
 * Builds an `https.Agent` whose DNS lookup validates all A/AAAA records as
 * public unicast addresses at socket-connect time.
 */
export function createSsrfSafeHttpsAgent(
  options: Omit<SafeAgentOptions, "httpAgentOptions"> = {},
): https.Agent {
  const lookup = createSsrfSafeLookup(options.lookupAll);
  return new https.Agent({
    ...options.httpsAgentOptions,
    lookup: lookup as unknown as https.AgentOptions["lookup"],
  });
}
