import { BlockList, isIP } from "node:net";
import { lookup as dnsLookup } from "node:dns/promises";

/**
 * Destination policy: which addresses, ports and hostnames a web retrieval may reach.
 * The default allows only public unicast addresses on ports 80 and 443.
 */

/** Special-purpose IPv4 ranges (IANA registry + RFC 6890) that are never public destinations. */
const FORBIDDEN_V4: [string, number][] = [
  ["0.0.0.0", 8], // "this" network
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, includes cloud metadata 169.254.169.254
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // TEST-NET-1
  ["192.31.196.0", 24], // AS112
  ["192.52.193.0", 24], // AMT
  ["192.88.99.0", 24], // 6to4 relay anycast
  ["192.168.0.0", 16], // private
  ["192.175.48.0", 24], // AS112
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // TEST-NET-2
  ["203.0.113.0", 24], // TEST-NET-3
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, includes broadcast
];

// IPv4-mapped addresses (::ffff:0:0/96) are deliberately absent: node's BlockList matches
// IPv4 addresses against mapped IPv6 subnets, so listing it would block every IPv4
// destination. Mapped and NAT64 addresses are checked via their embedded IPv4 address.
const FORBIDDEN_V6: [string, number][] = [
  ["::", 128], // unspecified
  ["::1", 128], // loopback
  ["64:ff9b::", 96], // NAT64 well-known prefix: embedded IPv4
  ["64:ff9b:1::", 48], // local-use NAT64
  ["100::", 64], // discard
  ["2001::", 23], // IETF protocol assignments (Teredo, ORCHIDv2, benchmarking...)
  ["2001:db8::", 32], // documentation
  ["2002::", 16], // 6to4: embedded IPv4, not reachable safely
  ["3fff::", 20], // documentation
  ["5f00::", 16], // SRv6 SIDs
  ["fc00::", 7], // unique local
  ["fe80::", 10], // link-local
  ["fec0::", 10], // deprecated site-local
  ["ff00::", 8], // multicast
];

const FORBIDDEN_HOST_SUFFIXES = [".localhost", ".local", ".internal", ".home.arpa", ".lan", ".intranet", ".corp"];
const FORBIDDEN_HOSTS = new Set(["localhost", "metadata.google.internal", "metadata", "instance-data"]);

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

export type Resolver = (hostname: string) => Promise<ResolvedAddress[]>;

export const systemResolver: Resolver = async (hostname) => {
  const records = await dnsLookup(hostname, { all: true, verbatim: true });
  return records.map((r) => ({ address: r.address, family: r.family === 6 ? 6 : 4 }));
};

export interface DestinationPolicyOptions {
  /** Allowed destination ports. Default [80, 443]. */
  ports?: readonly number[];
  /**
   * Addresses to allow despite the forbidden ranges, as CIDRs. For controlled test
   * fixtures and explicitly authorized deployments only; empty by default.
   */
  allowCidrs?: readonly string[];
  /** Hostnames to refuse in addition to the built-in list. */
  denyHosts?: readonly string[];
}

export class DestinationPolicy {
  readonly ports: ReadonlySet<number>;
  readonly #forbidden = new BlockList();
  readonly #allowed = new BlockList();
  readonly #denyHosts: ReadonlySet<string>;

  constructor(options: DestinationPolicyOptions = {}) {
    this.ports = new Set(options.ports ?? [80, 443]);
    for (const [net, prefix] of FORBIDDEN_V4) this.#forbidden.addSubnet(net, prefix, "ipv4");
    for (const [net, prefix] of FORBIDDEN_V6) this.#forbidden.addSubnet(net, prefix, "ipv6");
    for (const cidr of options.allowCidrs ?? []) {
      const [net, p] = cidr.split("/");
      const type = isIP(net!) === 6 ? "ipv6" : "ipv4";
      this.#allowed.addSubnet(net!, Number(p ?? (type === "ipv6" ? 128 : 32)), type);
    }
    this.#denyHosts = new Set((options.denyHosts ?? []).map((h) => h.toLowerCase()));
  }

  /** Whether a literal address may be connected to. */
  isAllowedAddress(address: string): boolean {
    const family = isIP(address);
    if (family === 0) return false;
    const type = family === 6 ? "ipv6" : "ipv4";
    if (this.#allowed.check(address, type)) return true;
    if (type === "ipv6") {
      const embedded = embeddedIPv4(address);
      if (embedded) return this.isAllowedAddress(embedded);
    }
    return !this.#forbidden.check(address, type);
  }

  /** Name-level refusals, before any DNS query is made. */
  hostRefusal(hostname: string): string | undefined {
    const h = hostname.toLowerCase().replace(/\.$/, "");
    if (FORBIDDEN_HOSTS.has(h) || this.#denyHosts.has(h)) return `hostname ${h} is not a public destination`;
    if (FORBIDDEN_HOST_SUFFIXES.some((s) => h.endsWith(s))) return `hostname ${h} is in a non-public namespace`;
    if (!h.includes(".") && isIP(h) === 0) return `single-label hostname ${h} is not a public destination`;
    return undefined;
  }
}

/** The IPv4 address embedded in an IPv4-mapped or NAT64 IPv6 address, if any. */
function embeddedIPv4(address: string): string | undefined {
  const lower = address.toLowerCase();
  const dotted = lower.match(/^(?:::ffff:|64:ff9b::)(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) return dotted[1];
  const hex = lower.match(/^(?:::ffff:|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hex) {
    const hi = parseInt(hex[1]!, 16);
    const lo = parseInt(hex[2]!, 16);
    return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  }
  return undefined;
}
