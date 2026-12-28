import { promises as dns } from 'dns';
import net from 'net';
import os from 'os';
import {
  ipInCidr,
  ipsEqual,
  parseDest,
  portAllowed,
  type IsolationNetwork,
  type LocalRule,
} from '@tierwyn/shared';
import { isAlwaysBlockedAddress, isPrivateAddress, isPublicAddress } from '../net/outboundUrl.js';

export type AddrClass = 'blocked' | 'public' | 'private';

export type BridgeEgress = { hosts: string[] } | { network: IsolationNetwork; modelHosts: string[] };

export type Decision =
  | { allow: true; ip: string; rule?: number }
  | { allow: false; reason: 'blocked_class' | 'public_off' | 'public_port' | 'no_local_rule' | 'not_model_host' | 'dns' };

function stripZone(addr: string): string {
  const pct = addr.indexOf('%');
  return pct >= 0 ? addr.slice(0, pct) : addr;
}

function expandV6(addr: string): number[] | undefined {
  const lower = addr.toLowerCase();
  if (lower === '::') return Array(8).fill(0);
  const [head, tail] = lower.split('::');
  const h = head ? head.split(':') : [];
  const t = tail !== undefined ? (tail ? tail.split(':') : []) : [];
  if (tail === undefined && h.length !== 8) return undefined;
  const fill = 8 - h.length - t.length;
  if (fill < 0) return undefined;
  const parts = [...h, ...Array(fill).fill('0'), ...t];
  if (parts.length !== 8) return undefined;
  const out: number[] = [];
  for (const p of parts) {
    if (!/^[0-9a-f]{1,4}$/.test(p)) return undefined;
    out.push(parseInt(p, 16));
  }
  return out;
}

function v4FromWords(w6: number, w7: number): string {
  return `${(w6 >> 8) & 0xff}.${w6 & 0xff}.${(w7 >> 8) & 0xff}.${w7 & 0xff}`;
}

function compressV6(words: number[]): string {
  try {
    const hex = words.map((w) => w.toString(16)).join(':');
    return new URL(`http://[${hex}]`).hostname.replace(/^\[|\]$/g, '');
  } catch {
    return words.map((w) => w.toString(16)).join(':');
  }
}

/** Unwrap mapped/NAT64 to dotted IPv4; RFC 5952-compress other IPv6. */
function canonicaliseIp(ip: string): string {
  const raw = stripZone(ip.trim());
  if (!raw) return raw;
  const mappedDotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(raw);
  if (mappedDotted) return mappedDotted[1]!;
  const words = expandV6(raw);
  if (!words) return raw;
  const w0 = words[0]!;
  const w1 = words[1]!;
  const w2 = words[2]!;
  const w3 = words[3]!;
  const w4 = words[4]!;
  const w5 = words[5]!;
  const mapped = w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0xffff;
  const nat64 = w0 === 0x64 && w1 === 0xff9b && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0;
  const compatible = w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0
    && !(words[6] === 0 && (words[7] === 0 || words[7] === 1));
  if (mapped || nat64 || compatible) return v4FromWords(words[6]!, words[7]!);
  return compressV6(words);
}

function hubHas(hubAddrs: ReadonlySet<string>, ip: string): boolean {
  const canon = canonicaliseIp(ip);
  if (hubAddrs.has(canon) || hubAddrs.has(ip)) return true;
  for (const h of hubAddrs) {
    if (canonicaliseIp(h) === canon) return true;
  }
  return false;
}

export function classifyIp(ip: string, hubAddrs: ReadonlySet<string>): AddrClass {
  const canon = canonicaliseIp(ip);
  if (hubHas(hubAddrs, canon)) return 'blocked';
  if (isAlwaysBlockedAddress(canon) || isAlwaysBlockedAddress(ip)) return 'blocked';
  if (isPrivateAddress(canon)) return 'private';
  if (isPublicAddress(canon)) return 'public';
  return 'blocked';
}

export function hubOwnAddresses(ifaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces()): Set<string> {
  const out = new Set<string>();
  for (const list of Object.values(ifaces)) {
    if (!list) continue;
    for (const a of list) out.add(canonicaliseIp(a.address));
  }
  return out;
}

function v4ToString(n: number): string {
  return `${(n >>> 24) & 255}.${(n >>> 16) & 255}.${(n >>> 8) & 255}.${n & 255}`;
}

function parseV4Num(addr: string): number | undefined {
  const parts = addr.split('.');
  if (parts.length !== 4) return undefined;
  let n = 0;
  for (const p of parts) {
    if (!/^\d+$/.test(p)) return undefined;
    const v = Number(p);
    if (v > 255) return undefined;
    n = (n << 8) | v;
  }
  return n >>> 0;
}

function suggestionCidr(a: os.NetworkInterfaceInfo): string | undefined {
  if (a.family === 'IPv6') return undefined;
  const ip = parseV4Num(stripZone(a.address));
  if (ip === undefined) return undefined;
  let bits = 24;
  if (typeof a.cidr === 'string') {
    const slash = a.cidr.lastIndexOf('/');
    const parsed = Number(a.cidr.slice(slash + 1));
    if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 24) bits = parsed;
  }
  const mask = bits === 0 ? 0 : (0xFFFFFFFF << (32 - bits)) >>> 0;
  return `${v4ToString((ip & mask) >>> 0)}/${bits}`;
}

function isCgnat(ip: string): boolean {
  const n = parseV4Num(stripZone(ip));
  if (n === undefined) return false;
  const base = parseV4Num('100.64.0.0');
  if (base === undefined) return false;
  const mask = (0xFFFFFFFF << 22) >>> 0; // /10
  return (n & mask) === (base & mask);
}

export function localSuggestions(
  ifaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces(),
): { dest: string; ports: string; label: string }[] {
  const seen = new Set<string>();
  const out: { dest: string; ports: string; label: string }[] = [];
  let cgnat = false;
  const emptyHub = new Set<string>();
  for (const [name, list] of Object.entries(ifaces)) {
    if (!list) continue;
    for (const a of list) {
      if (a.internal) continue;
      const addr = stripZone(a.address);
      if (classifyIp(addr, emptyHub) !== 'private') continue;
      if (isCgnat(addr)) cgnat = true;
      const cidr = suggestionCidr(a);
      if (!cidr || seen.has(cidr)) continue;
      seen.add(cidr);
      out.push({ dest: cidr, ports: '80,443', label: name });
    }
  }
  if (cgnat && !seen.has('100.64.0.0/10')) {
    out.push({ dest: '100.64.0.0/10', ports: '80,443', label: 'CGNAT' });
  }
  return out;
}

function destMatches(dest: string, host: string, ip: string, cls: AddrClass): boolean {
  const kind = parseDest(dest);
  if (!kind) return false;
  if (kind.kind === 'private') return cls === 'private';
  if (kind.kind === 'ip') return ipsEqual(kind.ip, ip);
  if (kind.kind === 'cidr') return ipInCidr(ip, kind.cidr);
  if (cls !== 'private') return false;
  const hostLc = host.toLowerCase();
  if (kind.kind === 'host') return hostLc === kind.host;
  if (kind.kind === 'wildcard') {
    return hostLc.endsWith(kind.suffix) && hostLc.length > kind.suffix.length;
  }
  return false;
}

function matchLocalRule(
  host: string,
  ip: string,
  port: number,
  rules: LocalRule[],
  cls: AddrClass,
): number | undefined {
  for (let i = 0; i < rules.length; i++) {
    const r = rules[i]!;
    if (!destMatches(r.dest, host, ip, cls)) continue;
    if (!portAllowed(r.ports, port)) continue;
    return i;
  }
  return undefined;
}

/** A single label, or a suffix nobody can register publicly. */
const LOCAL_NAME = /^[^.]+$|\.(local|lan|home|home\.arpa|internal|localdomain)$/;

/**
 * Refusal that is certain whatever the name resolves to, so the hub never looks it up:
 * a lookup of an agent-chosen name is itself a way to send data out. null = resolve, then decide().
 */
export function refuseBeforeLookup(host: string, egress: BridgeEgress): 'not_model_host' | 'public_off' | 'no_local_rule' | null {
  if (net.isIP(host)) return null;
  const hostLc = host.toLowerCase();
  if ('hosts' in egress) return egress.hosts.some((h) => h.toLowerCase() === hostLc) ? null : 'not_model_host';
  const { network, modelHosts } = egress;
  if (network.public || modelHosts.some((h) => h.toLowerCase() === hostLc)) return null;
  if (!network.private) return 'public_off';
  // Address rules (IP, CIDR, private) can only be checked after resolving, so they get local names
  // only: an outsider can own any public-style domain and read what is asked of it.
  const local = LOCAL_NAME.test(hostLc);
  const reachable = network.localRules.some((r) => {
    const kind = parseDest(r.dest);
    if (kind?.kind === 'host') return kind.host === hostLc;
    if (kind?.kind === 'wildcard') return hostLc.endsWith(kind.suffix) && hostLc.length > kind.suffix.length;
    return kind !== null && local;
  });
  return reachable ? null : 'no_local_rule';
}

export function decide(
  host: string,
  port: number,
  ip: string,
  egress: BridgeEgress,
  hubAddrs: ReadonlySet<string>,
): Decision {
  const canon = canonicaliseIp(ip);
  if ('hosts' in egress) {
    const allow = new Set(egress.hosts.map((h) => h.toLowerCase()));
    if (!allow.has(host.toLowerCase())) return { allow: false, reason: 'not_model_host' };
    if (port !== 443) return { allow: false, reason: 'public_port' };
    if (!canon || classifyIp(canon, hubAddrs) !== 'public' || !isPublicAddress(canon)) {
      return { allow: false, reason: 'blocked_class' };
    }
    return { allow: true, ip: canon };
  }

  const cls = classifyIp(canon, hubAddrs);
  if (cls === 'blocked') return { allow: false, reason: 'blocked_class' };

  const hostLc = host.toLowerCase();
  const isModel = egress.modelHosts.some((h) => h.toLowerCase() === hostLc);

  if (isModel && cls === 'public' && port === 443) {
    return { allow: true, ip: canon };
  }

  if (cls === 'public') {
    if (!egress.network.public) return { allow: false, reason: 'public_off' };
    if (port !== 80 && port !== 443) return { allow: false, reason: 'public_port' };
    return { allow: true, ip: canon };
  }

  if (!egress.network.private) return { allow: false, reason: 'no_local_rule' };
  const rule = matchLocalRule(hostLc, canon, port, egress.network.localRules, cls);
  if (rule === undefined) return { allow: false, reason: 'no_local_rule' };
  return { allow: true, ip: canon, rule };
}

export function validateRulesAgainstHost(
  rules: LocalRule[],
  hubAddrs: ReadonlySet<string>,
): { ok: true } | { ok: false; index: number; error: 'rule_blocked_dest' } {
  for (let i = 0; i < rules.length; i++) {
    const dest = rules[i]!.dest.trim();
    const kind = parseDest(dest);
    if (!kind) continue;
    if (kind.kind === 'ip' && classifyIp(kind.ip, hubAddrs) !== 'private') {
      return { ok: false, index: i, error: 'rule_blocked_dest' };
    }
    // Exact /32 and /128 equal to a hub (or blocked) address are rejected at save.
    // Broader CIDRs that contain the hub (e.g. 192.168.1.0/24) are accepted;
    // classifyIp still blocks the hub's own address at connect time.
    if (kind.kind === 'cidr') {
      const slash = kind.cidr.lastIndexOf('/');
      const host = kind.cidr.slice(0, slash);
      const bits = Number(kind.cidr.slice(slash + 1));
      const v6 = host.includes(':');
      const exact = (!v6 && bits === 32) || (v6 && bits === 128);
      if (exact && classifyIp(host, hubAddrs) !== 'private') {
        return { ok: false, index: i, error: 'rule_blocked_dest' };
      }
    }
  }
  return { ok: true };
}

/** "Would the sandbox let me reach this?" for the settings Test buttons. Null = bad input. */
export async function testEgressTarget(
  target: { host?: unknown; port?: unknown },
  egress: BridgeEgress,
  lookup: (host: string) => Promise<string> = async (h) => (await dns.lookup(h)).address,
  hubAddrs: ReadonlySet<string> = hubOwnAddresses(),
): Promise<{ allow: boolean; ip?: string; rule?: unknown; reason?: string } | null> {
  const port = typeof target.port === 'number' ? target.port : Number(target.port);
  if (typeof target.host !== 'string' || !target.host.trim() || !Number.isInteger(port) || port < 1 || port > 65535) {
    return null;
  }
  const host = target.host.trim();
  // Same answer the sandbox would give, including names it refuses without looking up.
  const early = refuseBeforeLookup(host, egress);
  if (early) return { allow: false, reason: early };
  let ip: string;
  try {
    ip = await lookup(host);
  } catch {
    return { allow: false, reason: 'dns' };
  }
  // N-C: always lookup → decide; never decide on the raw operator string.
  const decision = decide(host, port, ip, egress, hubAddrs);
  if (decision.allow) {
    return { allow: true, ip: decision.ip, ...(decision.rule !== undefined ? { rule: decision.rule } : {}) };
  }
  return { allow: false, reason: decision.reason, ip };
}
