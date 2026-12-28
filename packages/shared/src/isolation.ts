export interface IsolatedAdapterSpec {
  egressHosts: readonly string[];
  egressFromModel?: boolean;
  homeDirs: readonly string[];
  credFiles: readonly string[];
  sessionDirs: readonly string[];
  env: Readonly<Record<string, string>>;
  baseUrlEnv?: string;
  providerToolsOff: boolean;
  superCapable: boolean;
  label: string;
}

export const ISOLATED_ADAPTERS: Readonly<Record<string, IsolatedAdapterSpec>> = {
  'claude-code': {
    egressHosts: ['api.anthropic.com', 'console.anthropic.com', 'platform.claude.com'],
    homeDirs: ['.claude'],
    credFiles: ['.claude/.credentials.json'],
    sessionDirs: ['.claude/projects'],
    env: {
      CLAUDE_CONFIG_DIR: '$HOME/.claude',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    },
    baseUrlEnv: 'ANTHROPIC_BASE_URL',
    providerToolsOff: true,
    superCapable: true,
    label: 'Claude Code',
  },
  codex: {
    egressHosts: ['api.openai.com', 'chatgpt.com', 'auth.openai.com'],
    homeDirs: ['.codex'],
    credFiles: ['.codex/auth.json'],
    sessionDirs: ['.codex/sessions'],
    env: {
      CODEX_HOME: '$HOME/.codex',
    },
    baseUrlEnv: 'OPENAI_BASE_URL',
    providerToolsOff: true,
    superCapable: true,
    label: 'Codex',
  },
  pi: {
    egressHosts: [],
    egressFromModel: true,
    homeDirs: ['.pi'],
    credFiles: ['.pi/agent/auth.json', '.pi/agent/models.json', '.pi/agent/settings.json'],
    sessionDirs: ['.pi/agent/sessions'],
    env: { NODE_USE_ENV_PROXY: '1' },
    providerToolsOff: false,
    superCapable: false,
    label: 'Pi',
  },
  antigravity: {
    // agy acp defaults --cloud_code_endpoint to https://daily-cloudcode-pa.googleapis.com;
    // blocking it leaves session/new with no model catalogue and prompts fail with
    // "failed to construct executor: plan model not specified".
    // www.googleapis.com also serves the GCS JSON API, so it is effectively Google-API-wide
    // egress for a holder of the staged token.
    egressHosts: [
      'daily-cloudcode-pa.googleapis.com',
      'cloudcode-pa.googleapis.com',
      'oauth2.googleapis.com',
      'www.googleapis.com',
    ],
    homeDirs: ['.gemini'],
    credFiles: [
      '.gemini/antigravity-cli/antigravity-oauth-token',
      '.gemini/antigravity-cli/antigravity-oauth-token-unified-session',
      '.gemini/antigravity-cli/tierwyn-prompt/settings.json',
    ],
    sessionDirs: ['.gemini/antigravity-cli/conversations'],
    env: { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' },
    providerToolsOff: false,
    superCapable: false,
    label: 'Antigravity',
  },
  deepseek: {
    egressHosts: ['api.deepseek.com'],
    homeDirs: ['.dsh'],
    credFiles: [], // key comes from the agent env vault; never copy .credentials.yaml
    sessionDirs: ['.dsh/sessions', '.dsh/attachments'],
    env: { DSH_HOME: '$HOME/.dsh', DSH_TELEMETRY_MODE: 'DISABLED' },
    baseUrlEnv: 'DEEPSEEK_BASE_URL',
    providerToolsOff: true,
    superCapable: false,
    label: 'DeepSeek Harness',
  },
};

export const ISOLATED_WORKSPACE_WIPE: readonly string[] = [
  '.mcp.json',
  '.claude',
  '.codex',
  '.agents',
  '.kiro',
  '.qwen',
  '.opencode',
  '.kilocode',
  '.gemini',
  '.pi',
  '.antigravity',
  '.dsh',
  'AGENTS.md',
  'AGENTS.override.md',
  'CLAUDE.md',
  'CLAUDE.local.md',
];

export const ISOLATED_UNSUPPORTED: Readonly<Record<string, string>> = {
  'grok-bot': 'Desktop app, not a spawned CLI',
};

export function isolatedAgentAllowed(agentType: string | undefined): boolean {
  return !!agentType && Object.hasOwn(ISOLATED_ADAPTERS, agentType);
}

export interface LocalRule {
  dest: string;
  ports: string;
  label?: string;
}

export interface IsolationNetwork {
  public: boolean;
  private: boolean;
  localRules: LocalRule[];
  /** Public sites reachable on port 443 even with Public off. Operator-written only. */
  allowHosts?: string[];
}

export const ISOLATED_IDLE_RESET_DEFAULT_MINUTES = 60;
export const ISOLATED_IDLE_RESET_MAX_MINUTES = 1440;

export interface IsolationSettings {
  network: IsolationNetwork;
  masks: string[];
  enabled: boolean;
  idleResetMinutes: number;
  compactAtTokens?: number;
  defaultProfileId?: string | null;
  templateName?: string | null;
  /** Stored in isolation JSON — projects has no archived column. Only archive/unarchive routes set this. */
  archived?: boolean;
}

export const ISOLATION_DEFAULTS: IsolationSettings = {
  network: { public: false, private: false, localRules: [] },
  masks: [],
  enabled: true,
  idleResetMinutes: ISOLATED_IDLE_RESET_DEFAULT_MINUTES,
};

export const MAX_LOCAL_RULES = 32;
export const MAX_ALLOW_HOSTS = 32;
/** Mask limits: every entry walked is tested against every mask, on the event loop. */
export const MAX_MASKS = 64;
export const MAX_MASK_LENGTH = 256;
/** `*` groups per mask; each one multiplies regex backtracking. */
export const MAX_MASK_WILDCARDS = 3;

export type MaskLimitError = 'too_many_masks' | 'mask_too_long' | 'mask_too_complex';

export function checkMaskLimits(masks: readonly string[]): { error: MaskLimitError; index?: number } | null {
  if (new Set(masks).size > MAX_MASKS) return { error: 'too_many_masks' };
  for (let i = 0; i < masks.length; i++) {
    if (masks[i]!.length > MAX_MASK_LENGTH) return { error: 'mask_too_long', index: i };
    if ((masks[i]!.match(/\*+/g)?.length ?? 0) > MAX_MASK_WILDCARDS) return { error: 'mask_too_complex', index: i };
  }
  return null;
}

export type RuleError = 'rule_blocked_dest' | 'rule_bad_dest' | 'rule_bad_ports' | 'too_many_rules' | 'local_needs_rule' | 'site_bad_host' | 'too_many_sites' | MaskLimitError;

const PRIVATE_V4: Array<[string, number]> = [
  ['10.0.0.0', 8],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['100.64.0.0', 10],
];

function parseV4(addr: string): number | undefined {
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

function v4Mask(bits: number): number {
  return bits === 0 ? 0 : (0xFFFFFFFF << (32 - bits)) >>> 0;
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

function v6Prefixed(addr: number[], prefix: string, bits: number): boolean {
  const p = expandV6(prefix);
  if (!p) return false;
  let left = bits;
  for (let i = 0; i < 8 && left > 0; i++) {
    const take = Math.min(16, left);
    const mask = take === 16 ? 0xFFFF : (0xFFFF << (16 - take)) & 0xFFFF;
    if ((addr[i]! & mask) !== (p[i]! & mask)) return false;
    left -= take;
  }
  return true;
}

export function isLiteralIp(s: string): boolean {
  return parseV4(s) !== undefined || expandV6(s) !== undefined;
}

export function ipsEqual(a: string, b: string): boolean {
  const a4 = parseV4(a);
  const b4 = parseV4(b);
  if (a4 !== undefined && b4 !== undefined) return a4 === b4;
  const a6 = expandV6(a);
  const b6 = expandV6(b);
  if (a6 && b6) return a6.every((w, i) => w === b6[i]);
  return a.toLowerCase() === b.toLowerCase();
}

function parseCidr(cidr: string): { v4?: { ip: number; bits: number }; v6?: { addr: number[]; bits: number } } | null {
  const slash = cidr.lastIndexOf('/');
  if (slash < 0) return null;
  const host = cidr.slice(0, slash);
  const bits = Number(cidr.slice(slash + 1));
  if (!Number.isInteger(bits)) return null;
  const v4 = parseV4(host);
  if (v4 !== undefined) {
    if (bits < 0 || bits > 32) return null;
    return { v4: { ip: v4, bits } };
  }
  const v6 = expandV6(host);
  if (v6) {
    if (bits < 0 || bits > 128) return null;
    return { v6: { addr: v6, bits } };
  }
  return null;
}

export function ipInCidr(ip: string, cidr: string): boolean {
  const c = parseCidr(cidr);
  if (!c) return false;
  if (c.v4) {
    const n = parseV4(ip);
    if (n === undefined) return false;
    const mask = v4Mask(c.v4.bits);
    return (n & mask) === (c.v4.ip & mask);
  }
  if (c.v6) {
    const addr = expandV6(ip);
    if (!addr) return false;
    return v6Prefixed(addr, cidr.slice(0, cidr.lastIndexOf('/')), c.v6.bits);
  }
  return false;
}

function v4InsidePrivate(ip: number, bits: number): boolean {
  for (const [prefix, pb] of PRIVATE_V4) {
    if (bits < pb) continue;
    const base = parseV4(prefix);
    if (base === undefined) continue;
    const mask = v4Mask(pb);
    if ((ip & mask) === (base & mask)) return true;
  }
  return false;
}

export function cidrInsidePrivateRanges(cidr: string): boolean {
  const c = parseCidr(cidr);
  if (!c) return false;
  if (c.v4) return v4InsidePrivate(c.v4.ip, c.v4.bits);
  if (c.v6) return c.v6.bits >= 7 && v6Prefixed(c.v6.addr, 'fc00::', 7);
  return false;
}

const HOSTNAME_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;

function validHostname(s: string): boolean {
  return s.length > 0 && s.length <= 253 && HOSTNAME_RE.test(s);
}

/** A plain site name (`api.example.com`): no scheme, port, path, wildcard, IP or single label. */
export function normaliseAllowHost(raw: string): string | null {
  const host = raw.trim().toLowerCase();
  // A top-level label starting with a letter rules out every dotted-number IP form.
  return validHostname(host) && /\.[a-z][a-z0-9-]*$/.test(host) ? host : null;
}

export function parsePorts(s: string): { any: true } | { ranges: [number, number][] } | null {
  const t = s.trim();
  if (!t) return null;
  if (t === '*') return { any: true };
  const ranges: [number, number][] = [];
  for (const part of t.split(',')) {
    const p = part.trim();
    if (!p) return null;
    const dash = p.indexOf('-');
    if (dash >= 0) {
      const loS = p.slice(0, dash);
      const hiS = p.slice(dash + 1);
      if (!/^\d+$/.test(loS) || !/^\d+$/.test(hiS)) return null;
      const lo = Number(loS);
      const hi = Number(hiS);
      if (lo < 1 || hi > 65535 || lo > hi) return null;
      ranges.push([lo, hi]);
    } else {
      if (!/^\d+$/.test(p)) return null;
      const n = Number(p);
      if (n < 1 || n > 65535) return null;
      ranges.push([n, n]);
    }
  }
  return ranges.length ? { ranges } : null;
}

export function portAllowed(ports: string, port: number): boolean {
  const parsed = parsePorts(ports);
  if (!parsed) return false;
  if ('any' in parsed) return true;
  return parsed.ranges.some(([lo, hi]) => port >= lo && port <= hi);
}

function canonicalPorts(s: string): string | null {
  const parsed = parsePorts(s);
  if (!parsed) return null;
  if ('any' in parsed) return '*';
  const ranges = [...parsed.ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  return ranges.map(([lo, hi]) => (lo === hi ? String(lo) : `${lo}-${hi}`)).join(',');
}

export type DestKind =
  | { kind: 'private' }
  | { kind: 'ip'; ip: string }
  | { kind: 'cidr'; cidr: string }
  | { kind: 'host'; host: string }
  | { kind: 'wildcard'; suffix: string };

export function parseDest(raw: string): DestKind | null {
  const dest = raw.trim().toLowerCase();
  if (!dest) return null;
  // N-D: IPv4-mapped hex never matches a canonical dotted IP at decide-time.
  if (dest.startsWith('::ffff:')) return null;
  if (dest === 'private') return { kind: 'private' };
  if (dest.includes('/')) {
    if (!parseCidr(dest)) return null;
    return { kind: 'cidr', cidr: dest };
  }
  if (isLiteralIp(dest)) return { kind: 'ip', ip: dest };
  if (dest.startsWith('*.')) {
    const suffixHost = dest.slice(2);
    if (!validHostname(suffixHost)) return null;
    return { kind: 'wildcard', suffix: dest.slice(1) };
  }
  if (!validHostname(dest)) return null;
  return { kind: 'host', host: dest };
}

function cloneDefaults(): IsolationSettings {
  return {
    network: { public: false, private: false, localRules: [] },
    masks: [],
    enabled: true,
    idleResetMinutes: ISOLATED_IDLE_RESET_DEFAULT_MINUTES,
  };
}

function asBool(v: unknown, fallback: boolean): boolean {
  return typeof v === 'boolean' ? v : fallback;
}

function clampIntInRange(v: unknown, min: number, max: number, fallback: number): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return fallback;
  return Math.max(min, Math.min(max, Math.round(v)));
}

export function sanitiseIsolation(raw: unknown): { ok: true; value: IsolationSettings } | { ok: false; error: RuleError; index?: number } {
  const value = cloneDefaults();
  if (raw == null) return { ok: true, value };
  if (typeof raw !== 'object') return { ok: true, value };

  const o = raw as Record<string, unknown>;
  value.enabled = asBool(o.enabled, true);
  value.idleResetMinutes = clampIntInRange(
    o.idleResetMinutes,
    0,
    ISOLATED_IDLE_RESET_MAX_MINUTES,
    ISOLATED_IDLE_RESET_DEFAULT_MINUTES,
  );
  if (typeof o.compactAtTokens === 'number' && Number.isFinite(o.compactAtTokens)) {
    value.compactAtTokens = Math.max(1_000, Math.min(2_000_000, Math.round(o.compactAtTokens)));
  }
  if (Array.isArray(o.masks)) {
    value.masks = o.masks.filter((m): m is string => typeof m === 'string').map((m) => m.trim()).filter(Boolean);
    const over = checkMaskLimits(value.masks);
    if (over) return { ok: false, ...over };
  }
  if (typeof o.defaultProfileId === 'string' || o.defaultProfileId === null) {
    value.defaultProfileId = o.defaultProfileId;
  }
  if (typeof o.templateName === 'string' || o.templateName === null) {
    value.templateName = o.templateName;
  }

  const net = o.network;
  if (net != null && typeof net === 'object' && !Array.isArray(net)) {
    const n = net as Record<string, unknown>;
    value.network.public = asBool(n.public, false);
    value.network.private = asBool(n.private, false);
    const rawRules = Array.isArray(n.localRules) ? n.localRules : [];
    const parsed: LocalRule[] = [];
    for (let i = 0; i < rawRules.length; i++) {
      const r = rawRules[i];
      if (!r || typeof r !== 'object' || Array.isArray(r)) {
        return { ok: false, error: 'rule_bad_dest', index: i };
      }
      const row = r as Record<string, unknown>;
      if (typeof row.dest !== 'string' || typeof row.ports !== 'string') {
        return { ok: false, error: 'rule_bad_dest', index: i };
      }
      const destKind = parseDest(row.dest);
      if (!destKind) return { ok: false, error: 'rule_bad_dest', index: i };
      if (destKind.kind === 'cidr' && !cidrInsidePrivateRanges(destKind.cidr)) {
        return { ok: false, error: 'rule_blocked_dest', index: i };
      }
      const ports = canonicalPorts(row.ports);
      if (!ports) return { ok: false, error: 'rule_bad_ports', index: i };
      const dest = row.dest.trim().toLowerCase();
      const label = typeof row.label === 'string' ? row.label.trim() : undefined;
      parsed.push({ dest, ports, ...(label ? { label } : {}) });
    }
    const merged: LocalRule[] = [];
    const seen = new Set<string>();
    for (const r of parsed) {
      const key = `${r.dest}\n${r.ports}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(r);
    }
    if (merged.length > MAX_LOCAL_RULES) return { ok: false, error: 'too_many_rules' };
    value.network.localRules = merged;

    const rawHosts = Array.isArray(n.allowHosts) ? n.allowHosts : [];
    const hosts = new Set<string>();
    for (let i = 0; i < rawHosts.length; i++) {
      const raw: unknown = rawHosts[i];
      const host = typeof raw === 'string' ? normaliseAllowHost(raw) : null;
      if (!host) return { ok: false, error: 'site_bad_host', index: i };
      hosts.add(host);
    }
    if (hosts.size > MAX_ALLOW_HOSTS) return { ok: false, error: 'too_many_sites' };
    if (hosts.size > 0) value.network.allowHosts = [...hosts];
  }

  if (value.network.private && value.network.localRules.length === 0) {
    return { ok: false, error: 'local_needs_rule' };
  }
  // archived is never taken from a PATCH/POST body — only archive/unarchive set it.
  return { ok: true, value };
}

export interface PrivateAssistantsGlobal {
  killSwitch: boolean;
  allowBypassOnly: boolean;
}

export const PRIVATE_ASSISTANTS_GLOBAL_DEFAULTS: PrivateAssistantsGlobal = {
  killSwitch: false,
  allowBypassOnly: true,
};

export const ASSISTANT_TRIFECTA_CONFIRM = 'allow web with projects';

/** True when the operator has opened any way out beyond the model API. */
export function hasWebReach(network: { public?: boolean; allowHosts?: string[] } | undefined): boolean {
  return network?.public === true || (network?.allowHosts?.length ?? 0) > 0;
}

export function sanitisePrivateAssistantsGlobal(raw: unknown): PrivateAssistantsGlobal {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  return {
    killSwitch: typeof r.killSwitch === 'boolean' ? r.killSwitch : false,
    allowBypassOnly: typeof r.allowBypassOnly === 'boolean' ? r.allowBypassOnly : true,
  };
}

export interface AssistantGrantDto {
  id: string;
  targetProjectId: string;
  targetName: string;
  createdAt: number;
}

export interface AssistantDto {
  id: string;
  name: string;
  rootPath: string;
  conversationId: string | null;
  enabled: boolean;
  archived: boolean;
  isolation: IsolationSettings;
  grants: AssistantGrantDto[];
  conversationCount: number;
  status: 'ready' | 'running' | 'disabled' | 'killed' | 'killed_global' | 'sandbox_unavailable' | 'archived';
}

export interface AssistantsListResponse {
  assistants: AssistantDto[];
  sandboxReady: { ok: boolean; reason?: string };
  global: PrivateAssistantsGlobal;
}
