import net from "node:net";

/**
 * Checks whether an IPv4 literal belongs to any private, loopback, link-local,
 * cloud metadata (IMDS), CGNAT, documentation, benchmark, multicast, or reserved range.
 * Fails closed (`true`) for any malformed or non-canonical IPv4 input.
 */
export function isPrivateOrReservedIpv4Literal(ip: string): boolean {
  const trimmed = ip.trim();
  if (!net.isIPv4(trimmed)) return true;
  const parts = trimmed.split(".").map((s) => Number(s));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true; // link-local & cloud metadata (169.254.169.254)
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT (RFC 6598)
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // IETF protocol / TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmark (RFC 2544)
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast / reserved
  return false;
}

/**
 * Expands any valid IPv6 literal (including `::` shorthand, bracket wrapping, zone IDs,
 * and embedded dotted-quad IPv4) into its canonical 8 x 16-bit integer groups.
 */
function parseIpv6ToGroups(raw: string): number[] | null {
  const withoutZone = raw.trim().replace(/^\[|\]$/g, "").split("%")[0]!.toLowerCase();
  let normalized = withoutZone;
  const lastColon = normalized.lastIndexOf(":");
  if (lastColon >= 0 && normalized.slice(lastColon + 1).includes(".")) {
    const ipv4Tail = normalized.slice(lastColon + 1);
    if (!net.isIPv4(ipv4Tail)) return null;
    const octets = ipv4Tail.split(".").map((s) => Number(s));
    const hi = ((octets[0]! << 8) | octets[1]!).toString(16);
    const lo = ((octets[2]! << 8) | octets[3]!).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = normalized.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":").filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 1) return null;
  const full = [...left, ...Array<string>(missing).fill("0"), ...right];
  if (full.length !== 8) return null;
  const groups: number[] = [];
  for (const g of full) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    groups.push(parseInt(g, 16));
  }
  return groups;
}

function groupsToIpv4(hi: number, lo: number): string {
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

/**
 * Checks whether an IPv6 literal belongs to any private, loopback, unspecified,
 * IPv4-mapped/compatible/translated, NAT64 (well-known & RFC 8215 local-use),
 * 6to4, Teredo, Discard, Documentation, ULA, link-local, site-local, or multicast range.
 * Strips zone IDs before group parsing and fails closed (`true`) on malformed input.
 */
export function isPrivateOrReservedIpv6Literal(ip: string): boolean {
  const g = parseIpv6ToGroups(ip);
  if (!g) return true;
  const [g0, g1, g2, g3, g4, g5, g6, g7] = g as [number, number, number, number, number, number, number, number];
  const allZero = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 0;
  const isLoopback = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 1;
  if (allZero || isLoopback) return true;
  // IPv4-mapped ::ffff:0:0/96 (covers both dotted ::ffff:127.0.0.1 and WHATWG hex ::ffff:7f00:1)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return isPrivateOrReservedIpv4Literal(groupsToIpv4(g6, g7));
  }
  // IPv4-compatible ::/96 (deprecated RFC 4291, e.g. ::7f00:1)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return isPrivateOrReservedIpv4Literal(groupsToIpv4(g6, g7));
  }
  // IPv4-translated ::ffff:0:0:0/96 (RFC 2765)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) {
    return isPrivateOrReservedIpv4Literal(groupsToIpv4(g6, g7));
  }
  // NAT64 well-known 64:ff9b::/96 (RFC 6052) & local-use 64:ff9b:1::/48 (RFC 8215)
  if (g0 === 0x0064 && g1 === 0xff9b && ((g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) || g2 === 0x0001)) {
    return true;
  }
  // 6to4 2002::/16 (embeds IPv4 in g1..g2)
  if (g0 === 0x2002) {
    return isPrivateOrReservedIpv4Literal(groupsToIpv4(g1, g2));
  }
  // Teredo 2001:0000::/32 (tunneling)
  if (g0 === 0x2001 && g1 === 0x0000) return true;
  // Discard 0100::/64 (RFC 6666)
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true;
  // Documentation 2001:db8::/32
  if (g0 === 0x2001 && g1 === 0x0db8) return true;
  // ULA fc00::/7
  if ((g0 & 0xfe00) === 0xfc00) return true;
  // Link-local fe80::/10 & deprecated site-local fec0::/10
  if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0) return true;
  // Multicast ff00::/8
  if ((g0 & 0xff00) === 0xff00) return true;
  return false;
}

/**
 * Checks whether an IPv4 or IPv6 literal is private, reserved, or non-public.
 * Fails closed (`true`) for unrecognized or malformed IP inputs.
 */
export function isPrivateOrReservedIp(ip: string): boolean {
  const normalized = ip.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (net.isIPv4(normalized)) return isPrivateOrReservedIpv4Literal(normalized);
  if (net.isIPv6(normalized)) return isPrivateOrReservedIpv6Literal(normalized);
  return true;
}
