import {
  normaliseAllowHost,
  parseDest,
  sanitiseIsolation,
  type IsolationNetwork,
  type RuleError,
} from './isolation.js';

export type SandboxSetting = 'on' | 'off';

export type ProjectSandboxSetting = 'on' | 'off' | 'custom';

export type ProjectSandboxNetworkMode = 'host' | 'controlled';

export interface ProjectSandboxConfig {
  networkMode: ProjectSandboxNetworkMode;
  network: IsolationNetwork;
  masks: string[];
  /** Operator opt-in: hub plugin calls while Internet is off. Stored only when true. */
  hubPlugins?: true;
}

export type ProjectSandboxConfigError =
  | RuleError
  | 'invalid_config'
  | 'bad_network_mode'
  | 'bad_network'
  | 'bad_masks'
  | 'bad_hub_plugins';

export function defaultProjectSandboxConfig(): ProjectSandboxConfig {
  return {
    networkMode: 'host',
    network: { public: false, private: false, localRules: [] },
    masks: [],
  };
}

/** Typed to newly allow a broad LAN Local rule (`private`, or a /16 or wider range) on a Custom project. */
export const PROJECT_WHOLE_LAN_CONFIRM = 'allow whole local network';

/** Typed to newly allow hub plugin calls while Internet is off on a Custom project. */
export const PROJECT_PLUGINS_CONFIRM = 'allow plugins with internet off';

/** Offered by "Add common secret masks". Never a broad `.env*`: example files must stay readable. */
export const COMMON_SECRET_MASKS = [
  '.env', '.env.local', '.env.production', '.env.development.local', '.env.production.local',
  '*.pem', '*.key', '*.p12', '*.pfx', 'id_rsa', 'id_ed25519', 'secrets/',
] as const;

export interface ProjectModelHostSpec {
  hosts: readonly string[];
  baseUrlEnv?: readonly string[];
}

/**
 * Project-only controlled-network model hosts for stdio agents outside `ISOLATED_ADAPTERS`.
 * Kept separate from `ISOLATED_ADAPTERS` so Assistants, Coordinator, and credential staging
 * remain unchanged. Unlisted agents (e.g. Grok Build, Hermes) can still run under Internet Off
 * when the operator adds their provider under Allowed sites.
 */
export const PROJECT_MODEL_HOSTS: Readonly<Record<string, ProjectModelHostSpec>> = {
  kiro: {
    hosts: [
      'runtime.us-east-1.kiro.dev',
      'management.us-east-1.kiro.dev',
      'runtime.eu-central-1.kiro.dev',
      'management.eu-central-1.kiro.dev',
      'prod.us-east-1.auth.desktop.kiro.dev',
      'q.us-east-1.amazonaws.com',
      'q.eu-central-1.amazonaws.com',
      'cli.kiro.dev',
      'app.kiro.dev',
      'oidc.us-east-1.amazonaws.com',
    ],
  },
  kimi: {
    hosts: ['api.kimi.com', 'api.kimi.ai', 'auth.kimi.com', 'auth.kimi.ai'],
    baseUrlEnv: ['KIMI_CODE_BASE_URL', 'KIMI_CODE_OAUTH_HOST'],
  },
  qwen: {
    hosts: ['api.qwen.ai', 'auth.qwen.ai', 'chat.qwen.ai'],
    baseUrlEnv: ['OPENAI_BASE_URL'],
  },
  kilocode: {
    hosts: ['api.kilo.ai', 'ai-gateway.kilo.ai'],
    baseUrlEnv: ['KILO_API_URL', 'KILO_AI_GATEWAY_URL'],
  },
  opencode: {
    hosts: ['opencode.ai', 'models.opencode.ai'],
  },
  copilot: {
    // D7: api.github.com is required by Copilot CLI; github.com is intentionally excluded (blocks git push).
    hosts: [
      'api.githubcopilot.com',
      'api.individual.githubcopilot.com',
      'api.business.githubcopilot.com',
      'api.enterprise.githubcopilot.com',
      'api.github.com',
    ],
  },
};

/** Provider prefix of a model id ("zai/glm-…", "zai:glm-…") → API host. */
export const PROVIDER_HOSTS: Readonly<Record<string, string>> = {
  zai: 'api.z.ai',
  'zai-coding-plan': 'api.z.ai',
};

/** Agents that cannot run under a controlled network (even with Internet on or Allowed sites). */
export const PROJECT_CONTROLLED_NET_UNSUPPORTED: Readonly<Record<string, string>> = {
  openclaw:
    'OpenClaw relies on a local Gateway on this computer that is unreachable from a controlled-network session. Switch the project network mode to Host or pick another agent.',
};

/** Resolve a provider API host from a model id prefix (`provider/model` or `provider:model`). */
export function providerHostForModel(model: string | undefined): string | undefined {
  if (!model) return undefined;
  const trimmed = model.trim();
  if (!trimmed) return undefined;
  const sep = trimmed.search(/[/:]/);
  if (sep <= 0) return undefined;
  const prefix = trimmed.slice(0, sep).toLowerCase();
  if (Object.hasOwn(PROVIDER_HOSTS, prefix)) return PROVIDER_HOSTS[prefix];
  return undefined;
}

/** Parse a hostname from an agent base-URL env var (accepts either a full URL or a plain hostname). */
export function hostFromBaseUrlEnv(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const host = new URL(trimmed).hostname.toLowerCase();
    return host || undefined;
  } catch {
    return normaliseAllowHost(trimmed) ?? undefined;
  }
}

function pluginsBypassOff(c: ProjectSandboxConfig | null | undefined): boolean {
  return c?.networkMode === 'controlled' && !c.network.public && c.hubPlugins === true;
}

/** True when `next` enables hub plugin calls under Internet Off and `prev` did not. */
export function addsPluginBypass(
  next: ProjectSandboxConfig | null | undefined,
  prev: ProjectSandboxConfig | null | undefined,
): boolean {
  return pluginsBypassOff(next) && !pluginsBypassOff(prev);
}

function isBroadLanDest(dest: string): boolean {
  const parsed = parseDest(dest);
  if (parsed?.kind === 'private') return true;
  return parsed?.kind === 'cidr' && Number(parsed.cidr.split('/')[1]) <= 16;
}

/** True when `next` turns on a broad LAN rule (destination and ports) that `prev` did not already have on. */
export function addsWholeLanRule(
  next: ProjectSandboxConfig | null | undefined,
  prev: ProjectSandboxConfig | null | undefined,
): boolean {
  const active = (c: ProjectSandboxConfig | null | undefined): string[] =>
    c?.networkMode === 'controlled' && c.network.private
      ? c.network.localRules
          .filter((r) => isBroadLanDest(r.dest))
          .map((r) => `${r.dest.trim().toLowerCase()} ${r.ports}`)
      : [];
  const had = new Set(active(prev));
  return active(next).some((rule) => !had.has(rule));
}

export function isProjectSandboxSetting(v: unknown): v is ProjectSandboxSetting {
  return v === 'on' || v === 'off' || v === 'custom';
}

export function sanitiseProjectSandboxConfig(
  raw: unknown,
): { ok: true; value: ProjectSandboxConfig } | { ok: false; error: ProjectSandboxConfigError; index?: number } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'invalid_config' };
  }
  const o = raw as Record<string, unknown>;
  if (o.networkMode !== 'host' && o.networkMode !== 'controlled') {
    return { ok: false, error: 'bad_network_mode' };
  }
  if (o.network !== undefined && o.network !== null && (typeof o.network !== 'object' || Array.isArray(o.network))) {
    return { ok: false, error: 'bad_network' };
  }
  if (o.masks !== undefined) {
    if (!Array.isArray(o.masks) || o.masks.some((m) => typeof m !== 'string')) {
      return { ok: false, error: 'bad_masks' };
    }
  }
  if (o.hubPlugins !== undefined && typeof o.hubPlugins !== 'boolean') {
    return { ok: false, error: 'bad_hub_plugins' };
  }
  const iso = sanitiseIsolation({ network: o.network, masks: o.masks });
  if (!iso.ok) return iso;
  const masks: string[] = [];
  const seen = new Set<string>();
  for (const m of iso.value.masks) {
    if (seen.has(m)) continue;
    seen.add(m);
    masks.push(m);
  }
  const value: ProjectSandboxConfig = {
    networkMode: o.networkMode,
    network: iso.value.network,
    masks,
    ...(o.hubPlugins === true ? { hubPlugins: true } : {}),
  };
  return { ok: true, value };
}

export type NodeSandboxPolicy = 'off' | 'allow' | 'require';

/** Cap on hub-requested custom sandbox binds; advertised in node hello. */
export type NodeSandboxPathsAllow = 'none' | 'ro' | 'rw';

export type SandboxSource =
  | 'conversation'
  | 'project'
  | 'host-agent'
  | 'agent'
  | 'host'
  | 'global'
  | 'node'
  | 'unavailable';

export interface SandboxPath {
  path: string;
  mode: 'ro' | 'rw';
  optional?: boolean;
}

export interface EffectivePath extends SandboxPath {
  from: 'host' | 'project' | 'global' | 'conversation' | `preset:${string}`;
  status: 'ok' | 'missing' | 'denied';
  reason?: string;
}

export interface SandboxDefaultRow {
  hostId: string;
  agentType: string;
  setting: SandboxSetting;
}

export interface SandboxSettings {
  global: boolean;
  defaults: SandboxDefaultRow[];
  hostPaths: Record<string, SandboxPath[]>;
}

export const SANDBOX_SETTINGS_DEFAULTS: SandboxSettings = {
  global: false,
  defaults: [],
  hostPaths: {},
};

export interface SandboxHostCaps {
  hasProfile: boolean;
  available?: boolean | null;
  features?: readonly string[] | null;
  policy?: NodeSandboxPolicy | null;
  remote?: boolean;
}

export interface SandboxResolveInput {
  conv?: SandboxSetting | null;
  project?: ProjectSandboxSetting | null;
  hostId: string;
  agentType: string;
  settings: Pick<SandboxSettings, 'global' | 'defaults'>;
  /** Host capability, null = unknown (don't soft-fallback on unknown). */
  capable?: { ok: boolean; forced?: boolean; reason?: string } | null;
}

export interface ResolvedSandbox {
  on: boolean;
  source: SandboxSource;
  reason?: string;
  wanted: boolean;
}

export interface SandboxChainEntry {
  tier: 'conversation' | 'project' | 'host-agent' | 'agent' | 'host' | 'global';
  value: ProjectSandboxSetting | boolean | null;
}

export function isSandboxSetting(v: unknown): v is SandboxSetting {
  return v === 'on' || v === 'off';
}

export function isSandboxPath(v: unknown): v is SandboxPath {
  if (!v || typeof v !== 'object') return false;
  const o = v as Record<string, unknown>;
  if (typeof o.path !== 'string') return false;
  const p = o.path;
  if (!p.startsWith('/') || p.length > 512) return false;
  if (p.split('/').includes('..')) return false;
  if (p.includes('\0') || p.includes('\n') || p.includes('\r')) return false;
  if (o.mode !== 'ro' && o.mode !== 'rw') return false;
  if (o.optional !== undefined && typeof o.optional !== 'boolean') return false;
  return true;
}

export function parseSandboxPathList(
  v: unknown,
): { ok: true; paths: SandboxPath[] | null } | { ok: false; error: string; entries?: { index: number; reason: string }[] } {
  if (v === null) return { ok: true, paths: null };
  if (!Array.isArray(v)) return { ok: false, error: 'must be an array or null' };
  if (v.length > 32) return { ok: false, error: 'max 32 entries' };
  const entries: { index: number; reason: string }[] = [];
  const paths: SandboxPath[] = [];
  for (let i = 0; i < v.length; i++) {
    if (!isSandboxPath(v[i])) {
      entries.push({ index: i, reason: 'invalid path entry (absolute path, mode ro|rw)' });
      continue;
    }
    const p = v[i] as SandboxPath;
    paths.push({ path: p.path, mode: p.mode, ...(p.optional !== undefined ? { optional: p.optional } : {}) });
  }
  if (entries.length) return { ok: false, error: 'invalid sandbox paths', entries };
  return { ok: true, paths };
}

export function isSandboxDefaultRow(v: unknown): v is SandboxDefaultRow {
  if (!v || typeof v !== 'object') return false;
  const o = v as Record<string, unknown>;
  return typeof o.hostId === 'string' && o.hostId.length > 0
    && typeof o.agentType === 'string' && o.agentType.length > 0
    && isSandboxSetting(o.setting);
}

export function lookupSandboxDefault(
  rows: readonly SandboxDefaultRow[],
  hostId: string,
  agentType: string,
): { setting: SandboxSetting; source: 'host-agent' | 'agent' | 'host' } | null {
  const exact = rows.find((r) => r.hostId === hostId && r.agentType === agentType);
  if (exact) return { setting: exact.setting, source: 'host-agent' };
  const agent = rows.find((r) => r.hostId === '*' && r.agentType === agentType);
  if (agent) return { setting: agent.setting, source: 'agent' };
  const host = rows.find((r) => r.hostId === hostId && r.agentType === '*');
  if (host) return { setting: host.setting, source: 'host' };
  return null;
}

export function resolveSandbox(i: SandboxResolveInput): ResolvedSandbox {
  if (i.agentType === 'grok-bot') {
    return { on: false, source: 'unavailable', reason: 'never sandboxed', wanted: false };
  }

  let on: boolean;
  let source: SandboxSource;
  let explicit = false;
  if (i.conv === 'on' || i.conv === 'off') {
    on = i.conv === 'on';
    source = 'conversation';
    explicit = true;
  } else if (i.project === 'on' || i.project === 'off' || i.project === 'custom') {
    on = i.project !== 'off';
    source = 'project';
    explicit = true;
  } else {
    const hit = lookupSandboxDefault(i.settings.defaults ?? [], i.hostId, i.agentType);
    if (hit) {
      on = hit.setting === 'on';
      source = hit.source;
    } else {
      on = i.settings.global === true;
      source = 'global';
    }
  }

  const wanted = on;
  const cap = i.capable;
  if (cap?.forced) return { on: true, source: 'node', wanted };
  if (wanted && cap && cap.ok === false) {
    if (explicit) return { on: true, source, wanted, reason: cap.reason };
    return { on: false, source: 'unavailable', reason: cap.reason, wanted: true };
  }
  return { on, source, wanted };
}

export function sandboxChain(i: SandboxResolveInput): SandboxChainEntry[] {
  const defaults = i.settings.defaults ?? [];
  const exact = defaults.find((r) => r.hostId === i.hostId && r.agentType === i.agentType);
  const agent = defaults.find((r) => r.hostId === '*' && r.agentType === i.agentType);
  const host = defaults.find((r) => r.hostId === i.hostId && r.agentType === '*');
  return [
    { tier: 'conversation', value: i.conv === 'on' || i.conv === 'off' ? i.conv : null },
    { tier: 'project', value: isProjectSandboxSetting(i.project) ? i.project : null },
    { tier: 'host-agent', value: exact?.setting ?? null },
    { tier: 'agent', value: agent?.setting ?? null },
    { tier: 'host', value: host?.setting ?? null },
    { tier: 'global', value: i.settings.global === true },
  ];
}

export function isAgentSandboxCapable(
  agentType: string,
  hostCaps: SandboxHostCaps,
): { ok: boolean; forced?: boolean; reason?: string } | null {
  if (agentType === 'grok-bot') {
    return { ok: false, reason: 'never sandboxed' };
  }
  if (!hostCaps.hasProfile) {
    return { ok: false, reason: 'no sandbox profile' };
  }
  if (hostCaps.policy === 'require') {
    return { ok: true, forced: true };
  }
  if (hostCaps.policy === 'off') {
    return { ok: false, reason: 'sandbox disabled on host' };
  }
  if (hostCaps.remote) {
    if (hostCaps.features == null) return null;
    if (!hostCaps.features.includes('sandbox')) {
      return { ok: false, reason: 'host has not advertised sandbox support' };
    }
    if (hostCaps.available === false) {
      return { ok: false, reason: 'bubblewrap unavailable on host' };
    }
    if (hostCaps.available == null) return null;
  } else {
    if (hostCaps.available === false) {
      return { ok: false, reason: 'bubblewrap unavailable on hub' };
    }
    if (hostCaps.available == null) return null;
  }
  return { ok: true };
}

export function monotonicChildSandbox(parent: Pick<ResolvedSandbox, 'on'>): SandboxSetting | null {
  return parent.on ? 'on' : null;
}

export function unionSandboxPaths(host: readonly SandboxPath[], project: readonly SandboxPath[]): EffectivePath[] {
  const byPath = new Map<string, EffectivePath>();
  const add = (p: SandboxPath, from: 'host' | 'project') => {
    const existing = byPath.get(p.path);
    if (!existing) {
      byPath.set(p.path, { path: p.path, mode: p.mode, optional: p.optional, from, status: 'ok' });
      return;
    }
    const mode: 'ro' | 'rw' = existing.mode === 'rw' && p.mode === 'rw' ? 'rw' : 'ro';
    byPath.set(p.path, { ...existing, mode, from: 'project' });
  };
  for (const p of host) add(p, 'host');
  for (const p of project) add(p, 'project');
  return [...byPath.values()];
}
