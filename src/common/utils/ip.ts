import { BlockList, isIP } from 'net';
import { normalizeIp as maskIpv6Subnet } from '@nestjs/throttler';

/**
 * Strip an IPv4-mapped IPv6 prefix so comparisons work consistently.
 * Node often reports socket addresses as `::ffff:1.2.3.4` behind dual-stack
 * listeners; this returns the bare `1.2.3.4`, and also normalizes hex and
 * expanded unscoped IPv4-mapped IPv6 spellings (e.g. `::ffff:0a00:0001`).
 */
export function normalizeIp(ip: string): string {
  if (!ip || !ip.includes(':') || ip.includes('%')) return ip;
  const dotted = ip.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i);
  if (dotted && isIP(dotted[1]) === 4) return dotted[1];
  if (isIP(ip) !== 6) return ip;
  const value = ipv6ToBigInt(ip);
  if (value >> 32n === 0xffffn) {
    return ipv4FromBigInt(value);
  }
  return ip;
}

/** Minimal request shape needed for client-IP resolution (framework-agnostic). */
export interface RequestLike {
  ip?: string;
  socket?: { remoteAddress?: string };
  headers: Record<string, string | string[] | undefined>;
}

/**
 * Resolve the real client IP. X-Forwarded-For is client-controllable, so it is only
 * honored when the request actually arrives from a configured trusted proxy. With no
 * trusted proxies, the direct socket address is used (prevents XFF spoofing). Shared by
 * ApiKeyGuard (allowedIps whitelist) and the throttler (per-client rate-limit bucket).
 */
export function resolveClientIp(req: RequestLike, trustedProxies: string[]): string {
  const socketIp = normalizeIp(req.socket?.remoteAddress || req.ip || '');

  if (!trustedProxies || trustedProxies.length === 0) {
    return socketIp;
  }

  const isTrusted = compileIpMatcherCached(trustedProxies);

  // Only trust the forwarded chain if the immediate peer is a trusted proxy.
  if (!isTrusted(socketIp)) {
    return socketIp;
  }

  const forwarded = req.headers['x-forwarded-for'];
  if (!forwarded) {
    return socketIp;
  }

  const hops = (Array.isArray(forwarded) ? forwarded.join(',') : forwarded)
    .split(',')
    .map(hop => normalizeIp(stripHopPort(hop.trim())))
    .filter(Boolean);

  // Walk right-to-left and return the first hop that is not a trusted proxy:
  // the closest address the trusted infrastructure actually observed.
  for (let i = hops.length - 1; i >= 0; i--) {
    if (!isTrusted(hops[i])) {
      return hops[i];
    }
  }

  return socketIp;
}

/**
 * Drop a port some proxies append to an X-Forwarded-For hop: `203.0.113.7:51000` and
 * `[2001:db8::1]:443` (or bracketed without a port). A bare IPv6 address is left alone, since its
 * last group cannot be told apart from a port.
 */
function stripHopPort(hop: string): string {
  const v4 = /^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/.exec(hop);
  if (v4) return v4[1];
  const v6 = /^\[([0-9a-f:.]+)\](?::\d+)?$/i.exec(hop);
  return v6 ? v6[1] : hop;
}

/**
 * Key for a per-client limiter, budget or counter: an IPv6 address is masked to its /64 (the
 * `@nestjs/throttler` default the global guard uses), so a client holding a /64 cannot rotate
 * addresses into fresh buckets. IPv4 and loopback addresses come back unchanged, and an IPv4-mapped
 * address as its dotted IPv4 form.
 * For limiter keys ONLY: allowlist matching, audit rows, logs and responses need the real
 * address from `resolveClientIp`.
 */
export function limiterKeyForIp(ip: string): string {
  return maskIpv6Subnet(ip, 64);
}

interface IpTarget {
  /** Bare IPv4 or zone-free IPv6 address. */
  address: string;
  type: 'ipv4' | 'ipv6';
  /** Prefix length for a CIDR; absent for an exact address. */
  bits?: number;
  /** IPv6 zone identifier (without leading `%`) when the entry is scoped; absent otherwise. */
  zone?: string;
}

/** Parse an exact IPv4/IPv6 address or CIDR; null when `entry` is neither. */
function parseIpTarget(entry: string): IpTarget | null {
  const ref = (entry || '').trim();
  const slash = ref.indexOf('/');
  const rawAddr = slash === -1 ? ref : ref.slice(0, slash);
  const rawFamily = isIP(rawAddr);
  if (rawFamily === 0) return null;

  let bits: number | undefined;
  if (slash !== -1) {
    const bitsRaw = ref.slice(slash + 1);
    if (!/^\d{1,3}$/.test(bitsRaw)) return null;
    bits = Number(bitsRaw);
    if (bits > (rawFamily === 6 ? 128 : 32)) return null;
  }

  if (rawFamily === 4) {
    return bits === undefined ? { address: rawAddr, type: 'ipv4' } : { address: rawAddr, type: 'ipv4', bits };
  }

  const zoneIdx = rawAddr.indexOf('%');
  if (zoneIdx !== -1) {
    const address = rawAddr.slice(0, zoneIdx);
    const zone = rawAddr.slice(zoneIdx + 1);
    if (!zone || isIP(address) !== 6) return null;
    return bits === undefined ? { address, type: 'ipv6', zone } : { address, type: 'ipv6', bits, zone };
  }

  // Unscoped IPv4-mapped IPv6 addresses and /96../128 CIDRs normalize to IPv4 so they match
  // dual-stack peers consistently. Prefixes shorter than /96 on an IPv4-mapped literal are rejected.
  const value = ipv6ToBigInt(rawAddr);
  if (value >> 32n === 0xffffn) {
    if (bits !== undefined && bits < 96) return null;
    const v4 = ipv4FromBigInt(value);
    return bits === undefined ? { address: v4, type: 'ipv4' } : { address: v4, type: 'ipv4', bits: bits - 96 };
  }

  return bits === undefined ? { address: rawAddr, type: 'ipv6' } : { address: rawAddr, type: 'ipv6', bits };
}

interface ParsedCandidate {
  type: 'ipv4' | 'ipv6';
  /** Bare IPv4 or zone-free IPv6 address. */
  address: string;
  /** IPv6 zone identifier when present. */
  zone?: string;
}

function parseCandidateIp(ip: string): ParsedCandidate | null {
  const trimmed = (ip || '').trim();
  if (!trimmed) return null;
  const zoneIdx = trimmed.indexOf('%');
  if (zoneIdx !== -1) {
    if (isIP(trimmed) !== 6) return null;
    const address = trimmed.slice(0, zoneIdx);
    const zone = trimmed.slice(zoneIdx + 1);
    if (!zone || isIP(address) !== 6) return null;
    return { type: 'ipv6', address, zone };
  }
  const candidate = normalizeIp(trimmed);
  const family = isIP(candidate);
  if (family === 4) return { type: 'ipv4', address: candidate };
  if (family === 6) return { type: 'ipv6', address: candidate };
  return null;
}

/** True if `entry` is an exact IPv4/IPv6 address or a CIDR range. */
export function isIpOrCidrEntry(entry: string): boolean {
  return parseIpTarget(entry) !== null;
}

/**
 * The TRUSTED_PROXIES entries (comma-separated) that are neither an IP nor a CIDR. Such an entry
 * never matches a peer, so the proxy it was meant to name is treated as a direct client.
 */
export function invalidTrustedProxies(raw: string | undefined): string[] {
  return parseTrustedProxies(raw).filter(entry => !isIpOrCidrEntry(entry));
}

/** The comma-separated TRUSTED_PROXIES value as a list of entries; blanks are dropped. */
export function parseTrustedProxies(raw: string | undefined): string[] {
  return (raw || '')
    .split(',')
    .map(entry => entry.trim())
    .filter(Boolean);
}

interface ScopedZoneRules {
  exact?: Set<bigint>;
  subnets?: Array<{ prefix: bigint; shift: bigint }>;
}

/**
 * Pre-compile a list of exact IPv4/IPv6 addresses and CIDRs into family-isolated BlockLists plus
 * zone-preserving matchers for scoped IPv6 entries so hot-path allowlist / trusted-proxy checks
 * avoid building a new native BlockList per entry per request. Separate IPv4 and IPv6 lists
 * preserve family isolation, while scoped IPv6 rules enforce exact zone-id matching instead of
 * letting Node's BlockList strip `%zone`.
 */
export function compileIpMatcher(entries: readonly string[]): (ip: string) => boolean {
  if (!entries || entries.length === 0) return () => false;
  let v4List: BlockList | undefined;
  let v6List: BlockList | undefined;
  let scopedV6: Map<string, ScopedZoneRules> | undefined;
  let hasV4 = false;
  let hasV6 = false;
  for (const entry of entries) {
    const parsed = parseIpTarget(entry);
    if (!parsed) continue;
    try {
      if (parsed.type === 'ipv4') {
        const list = (v4List ??= new BlockList());
        if (parsed.bits === undefined) list.addAddress(parsed.address, 'ipv4');
        else list.addSubnet(parsed.address, parsed.bits, 'ipv4');
        hasV4 = true;
      } else if (parsed.zone !== undefined) {
        const map = (scopedV6 ??= new Map<string, ScopedZoneRules>());
        let rules = map.get(parsed.zone);
        if (!rules) {
          rules = {};
          map.set(parsed.zone, rules);
        }
        const value = ipv6ToBigInt(parsed.address);
        if (parsed.bits === undefined || parsed.bits === 128) {
          (rules.exact ??= new Set()).add(value);
        } else {
          const shift = BigInt(128 - parsed.bits);
          (rules.subnets ??= []).push({ prefix: value >> shift, shift });
        }
      } else {
        const list = (v6List ??= new BlockList());
        if (parsed.bits === undefined) list.addAddress(parsed.address, 'ipv6');
        else list.addSubnet(parsed.address, parsed.bits, 'ipv6');
        hasV6 = true;
      }
    } catch {
      // Ignore malformed entries rather than throwing, matching ipMatches().
    }
  }
  if (!hasV4 && !hasV6 && !scopedV6) return () => false;
  const activeV4 = hasV4 ? v4List : undefined;
  const activeV6 = hasV6 ? v6List : undefined;
  const activeScopedV6 = scopedV6;
  return (ip: string): boolean => {
    const candidate = parseCandidateIp(ip);
    if (!candidate) return false;
    if (candidate.type === 'ipv4') {
      if (!activeV4) return false;
      try {
        return activeV4.check(candidate.address, 'ipv4');
      } catch {
        return false;
      }
    }
    if (candidate.zone !== undefined && activeScopedV6) {
      const rules = activeScopedV6.get(candidate.zone);
      if (rules) {
        const value = ipv6ToBigInt(candidate.address);
        if (rules.exact?.has(value)) return true;
        if (rules.subnets?.some(({ prefix, shift }) => value >> shift === prefix)) return true;
      }
    }
    if (!activeV6) return false;
    try {
      return activeV6.check(candidate.address, 'ipv6');
    } catch {
      return false;
    }
  };
}

const COMPILED_MATCHER_CACHE_MAX = 256;
const compiledMatcherCache = new Map<string, (ip: string) => boolean>();

function compileIpMatcherCached(entries: readonly string[]): (ip: string) => boolean {
  if (!entries || entries.length === 0) return () => false;
  // JSON.stringify is injective over string[] so an entry containing NUL cannot collide with two entries.
  const key = JSON.stringify(entries);
  const existing = compiledMatcherCache.get(key);
  if (existing) {
    compiledMatcherCache.delete(key);
    compiledMatcherCache.set(key, existing);
    return existing;
  }
  const matcher = compileIpMatcher(entries);
  if (compiledMatcherCache.size >= COMPILED_MATCHER_CACHE_MAX) {
    const oldest = compiledMatcherCache.keys().next().value;
    if (oldest !== undefined) compiledMatcherCache.delete(oldest);
  }
  compiledMatcherCache.set(key, matcher);
  return matcher;
}

/** True if `ip` matches any IP or CIDR in `entries`, backed by a bounded compiled BlockList cache. */
export function matchAnyIp(ip: string, entries: readonly string[]): boolean {
  return compileIpMatcherCached(entries)(ip);
}

/**
 * True if `ip` equals or falls within `target`, where `target` is an exact IP or a CIDR range, IPv4
 * (`172.18.0.0/16`) or IPv6 (`fd00::/8`). IPv4-mapped IPv6 inputs are normalized first, an address
 * never matches a target of the other family, and compressed and expanded IPv6 forms compare equal.
 * Malformed input yields `false` rather than throwing.
 */
export function ipMatches(ip: string, target: string): boolean {
  const candidate = parseCandidateIp(ip);
  const parsed = parseIpTarget(target);
  if (!candidate || !parsed || candidate.type !== parsed.type) return false;
  if (parsed.zone !== undefined) {
    if (candidate.zone !== parsed.zone) return false;
    const candValue = ipv6ToBigInt(candidate.address);
    const targetValue = ipv6ToBigInt(parsed.address);
    if (parsed.bits === undefined || parsed.bits === 128) return candValue === targetValue;
    const shift = BigInt(128 - parsed.bits);
    return candValue >> shift === targetValue >> shift;
  }
  try {
    const list = new BlockList();
    if (parsed.bits === undefined) list.addAddress(parsed.address, parsed.type);
    else list.addSubnet(parsed.address, parsed.bits, parsed.type);
    return list.check(candidate.address, parsed.type);
  } catch {
    return false;
  }
}

/**
 * True if every address `entry` names falls within `target`, each an exact IP or a CIDR range: `entry` is
 * no wider than `target`, satisfies any zone scope on `target`, and its first address is inside it.
 * Mixed families and malformed input yield `false`.
 */
export function ipEntryWithin(entry: string, target: string): boolean {
  const inner = parseIpTarget(entry);
  const outer = parseIpTarget(target);
  if (!inner || !outer || inner.type !== outer.type) return false;
  if (outer.zone !== undefined && inner.zone !== outer.zone) return false;
  const width = inner.type === 'ipv6' ? 128 : 32;
  if ((inner.bits ?? width) < (outer.bits ?? width)) return false;
  const innerRaw = inner.zone !== undefined ? `${inner.address}%${inner.zone}` : inner.address;
  return ipMatches(innerRaw, target);
}

/** True if every entry equals a target or falls within one (`ipEntryWithin`). */
export function ipEntriesWithin(entries: readonly string[], targets: readonly string[]): boolean {
  const named = new Set(targets);
  const v4Networks = new Map<number, Set<string>>();
  const v6Unscoped = new Map<number, Set<string>>();
  const v6Scoped = new Map<string, Map<number, Set<string>>>();

  const addPrefix = (bucket: Map<number, Set<string>>, bits: number, prefix: string): void => {
    const prefixes = bucket.get(bits) ?? new Set<string>();
    bucket.set(bits, prefixes.add(prefix));
  };

  for (const target of targets) {
    const net = readNetwork(target);
    if (!net) continue;
    const prefix = String(net.value >> BigInt(net.width - net.bits));
    if (net.type === 'ipv4') {
      addPrefix(v4Networks, net.bits, prefix);
    } else if (net.zone !== undefined) {
      let byBits = v6Scoped.get(net.zone);
      if (!byBits) {
        byBits = new Map<number, Set<string>>();
        v6Scoped.set(net.zone, byBits);
      }
      addPrefix(byBits, net.bits, prefix);
    } else {
      addPrefix(v6Unscoped, net.bits, prefix);
    }
  }

  const matchesBucket = (bucket: Map<number, Set<string>> | undefined, net: ParsedNetwork): boolean => {
    if (!bucket) return false;
    for (const [bits, prefixes] of bucket) {
      if (bits <= net.bits && prefixes.has(String(net.value >> BigInt(net.width - bits)))) return true;
    }
    return false;
  };

  return entries.every(entry => {
    if (named.has(entry)) return true;
    const net = readNetwork(entry);
    if (!net) return false;
    if (net.type === 'ipv4') return matchesBucket(v4Networks, net);
    if (matchesBucket(v6Unscoped, net)) return true;
    return net.zone !== undefined && matchesBucket(v6Scoped.get(net.zone), net);
  });
}

interface ParsedNetwork {
  type: IpTarget['type'];
  width: number;
  bits: number;
  value: bigint;
  zone?: string;
}

/** An entry's family, prefix length, zone and address as a number; null if invalid. */
function readNetwork(entry: string): ParsedNetwork | null {
  const parsed = parseIpTarget(entry);
  if (!parsed) return null;
  if (parsed.type === 'ipv4') {
    const [a, b, c, d] = parsed.address.split('.').map(Number);
    const value = (BigInt(a) << 24n) | (BigInt(b) << 16n) | (BigInt(c) << 8n) | BigInt(d);
    return { type: 'ipv4', width: 32, bits: parsed.bits ?? 32, value };
  }
  const value = ipv6ToBigInt(parsed.address);
  return { type: 'ipv6', width: 128, bits: parsed.bits ?? 128, value, zone: parsed.zone };
}

/** Parse a validated zone-free IPv6 literal into its 128-bit integer value. */
function ipv6ToBigInt(text: string): bigint {
  const [head, tail] = text.split('::');
  const left = words(head);
  const right = words(tail ?? '');
  const gap = tail === undefined ? 0 : 8 - left.length - right.length;
  return [...left, ...new Array<number>(gap).fill(0), ...right].reduce((n, w) => (n << 16n) | BigInt(w), 0n);
}

/** Format the low 32 bits of an IPv4-mapped IPv6 integer as dotted IPv4. */
function ipv4FromBigInt(value: bigint): string {
  return `${Number((value >> 24n) & 255n)}.${Number((value >> 16n) & 255n)}.${Number((value >> 8n) & 255n)}.${Number(value & 255n)}`;
}

/** The 16-bit words of address text that holds no `::`; a dotted IPv4 part makes two. */
function words(text: string): number[] {
  if (!text) return [];
  return text.split(':').flatMap(part => {
    if (!part.includes('.')) return [parseInt(part, 16)];
    const [a, b, c, d] = part.split('.').map(Number);
    return [a * 256 + b, c * 256 + d];
  });
}
