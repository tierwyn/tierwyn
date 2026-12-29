import {
  hostHasFeature,
  isAgentSandboxCapable,
  isSandboxPath,
  resolveSandbox,
  type IsolationNetwork,
  type NodeHello,
  type ProjectSandboxSetting,
  type SandboxDefaultRow,
  type SandboxPath,
  type SandboxSetting,
  type SandboxSettings,
  type SandboxSource,
} from '@tierwyn/shared';

export type SandboxTriState = 'inherit' | 'on' | 'off';

export interface SandboxControlInput {
  agentType: string | undefined;
  conv: SandboxSetting | null | undefined;
  project: ProjectSandboxSetting | null | undefined;
  settings: Pick<SandboxSettings, 'global' | 'defaults'>;
  /** 'hub' or a remote host id. */
  hostId: string;
  supportedAgents: readonly string[];
  /** Hub probe; undefined = not loaded yet (treat as unknown, don't disable). */
  hubAvailable: boolean | undefined;
  /** True when the project is bound to a remote host (project.remoteHostId set). */
  remote: boolean;
  /** The bound host's hello (from RemoteHostView), if known. */
  hostHello?: Partial<NodeHello>;
}

export interface SandboxControlState {
  /** Chip text, e.g. "Sandbox: on (project)" / "Sandbox: on (forced by host)". */
  label: string;
  /** Effective resolved value (after node require / soft fallback). */
  on: boolean;
  /** Control fully disabled (node policy 'require', Super Agent, or Private Assistant). */
  locked: boolean;
  /** Optional tooltip override when locked; defaults to remote host policy message. */
  lockedTitle?: string;
  /** Non-null ⇒ the "On" option is disabled; string is the tooltip. */
  onDisabledReason: string | null;
  /** Label for the Inherit option, e.g. "Inherit (project: on)". */
  inheritLabel: string;
  /** Soft fallback: inherited on, host can't sandbox. */
  warning: boolean;
}

export const SANDBOX_ALWAYS_BLOCKED = [
  '/',
  '$HOME and ancestors',
  'cwd ancestors up to $HOME',
  '~/.ssh',
  '~/.gnupg',
  '~/.git-credentials',
  '~/.config/tierwyn',
  '/etc/tierwyn',
  'hub data/',
  '/etc/shadow',
  '/etc/gshadow',
  '/etc/sudoers*',
  '/proc',
  '/sys',
  '/dev',
  '/run',
  '/var/run',
  '/run/user/<uid>',
  'docker.sock',
  'podman.sock',
  'unix.socket / containerd.sock',
  '/var/lib/docker',
  '/tmp, /var/tmp, /dev/shm',
  '/tmp/tmux-* /tmp/.X11-unix /tmp/ssh-*',
  'lxd unix.socket',
  "other agents' profile dirs",
  'Tierwyn repo root as rw',
  '.env*',
  '~/.local/bin and toolchains (rw)',
  '~/.bashrc / .profile / .zshrc / .bash_profile (rw)',
  '~/.config/systemd, autostart, git (rw)',
  '~/.gitconfig (rw)',
  '/etc /usr /opt /var/spool/cron (rw)',
  'any PATH entry (rw)',
  "$HOME's dot-dirs (rw)",
  'outside node.json roots (rw, remote)',
] as const;

/** Any host × Any agent is the global toggle, not a stored default row. */
export const SANDBOX_FLEET_WIDE_CELL_LABEL = '= Global default';

export function isFleetWideCell(hostId: string, agentType: string): boolean {
  return hostId === '*' && agentType === '*';
}

export function sandboxOriginLabel(source: SandboxSource): string {
  switch (source) {
    case 'conversation': return 'this chat';
    case 'project': return 'project';
    case 'agent': return 'agent default';
    case 'host': return 'host default';
    case 'host-agent': return 'host · agent default';
    case 'global': return 'global';
    case 'node': return 'forced by host';
    case 'unavailable': return "host can't sandbox";
  }
}

/** Placeholder hint for project custom sandbox file masks (operator decision B5: never suggest `.env*`). */
export const PROJECT_MASK_PLACEHOLDER = '.env, .env.local, *.pem, *.key, secrets/';

/** Short network label for the bar above the composer: what a restricted sandbox can reach. */
export function networkReachLabel(net: IsolationNetwork): string {
  const sites = net.public ? 0 : net.allowHosts?.length ?? 0;
  const reach = [
    net.public ? 'Internet' : '',
    sites ? `${sites} allowed ${sites === 1 ? 'site' : 'sites'}` : '',
    net.private ? 'Local network' : '',
  ].filter(Boolean);
  return reach.join(' + ') || 'Model provider only';
}

/** One-line effective policy for a controlled-network Custom project. */
export function projectNetworkSummary(net: IsolationNetwork, hubPlugins?: boolean, hostName?: string): string {
  const sites = net.allowHosts?.length ? net.allowHosts.join(', ') : 'none';
  const local = net.private
    ? net.localRules.filter((r) => r.dest.trim()).map((r) => `${r.dest}:${r.ports}`).join(', ') || 'no rules yet'
    : 'off';
  const pluginsPart = net.public
    ? ''
    : hostName
      ? (hubPlugins ? 'hub plugins & MCP allowed (opt-in) · ' : 'hub plugins & MCP blocked · ')
      : (hubPlugins ? 'hub plugin calls allowed (opt-in) · ' : 'hub plugin calls blocked · ');
  const blockedTarget = hostName ? `${hostName}, the hub, and cloud metadata` : 'this computer and cloud metadata';
  return `Effective: model provider · Internet ${net.public ? 'on (ports 80/443)' : 'off'} · `
    + `${pluginsPart}Allowed sites: ${sites} · Local: ${local} · ${blockedTarget} always blocked.`;
}

export function sandboxEffectiveLabel(on: boolean, source: SandboxSource, custom = false): string {
  const mode = on ? (custom ? 'custom' : 'on') : 'off';
  return `Sandbox: ${mode} (${sandboxOriginLabel(source)})`;
}

export function projectSandboxInheritLabel(globalOn: boolean, overrideCount: number): string {
  const g = `global: ${globalOn ? 'on' : 'off'}`;
  if (overrideCount <= 0) return `Inherit (${g})`;
  const noun = overrideCount === 1 ? 'override' : 'overrides';
  return `Inherit (${g} · ${overrideCount} agent/host ${noun})`;
}

/** Non-null when Custom sandbox cannot be selected for this host (e.g. remote node lacks `sandbox_masks`). */
export function customSandboxDisabledReason(
  remoteHostId: string | undefined,
  hostHello?: Partial<NodeHello>,
): string | null {
  if (!remoteHostId) return null;
  if (!hostHasFeature(hostHello, 'sandbox_masks')) {
    return 'Update tierwyn node on this host to use Custom sandbox';
  }
  return null;
}

/** Non-null when Controlled network cannot be configured for this host. */
export function customNetworkDisabledReason(
  remoteHostId: string | undefined,
  hostHello?: Partial<NodeHello>,
): string | null {
  if (!remoteHostId) return null;
  if (!hostHasFeature(hostHello, 'sandbox_net')) {
    return 'Update tierwyn node on this host to use Controlled network';
  }
  if (hostHello?.sandbox?.netAvailable !== true) {
    return 'Network isolation is unavailable on this remote host';
  }
  return null;
}

function capableFor(i: SandboxControlInput, agentType: string) {
  return isAgentSandboxCapable(agentType, {
    hasProfile: i.supportedAgents.includes(agentType),
    available: i.remote ? i.hostHello?.sandbox?.available : i.hubAvailable,
    features: i.remote ? i.hostHello?.features : undefined,
    policy: i.remote ? i.hostHello?.sandbox?.policy : undefined,
    remote: i.remote,
  });
}

/** Returns null when no control should render (grok-bot or no agent). */
export function sandboxControlState(i: SandboxControlInput): SandboxControlState | null {
  if (i.agentType === 'grok-bot' || !i.agentType) return null;

  const capable = capableFor(i, i.agentType);
  const input = {
    conv: i.conv,
    project: i.project,
    hostId: i.hostId,
    agentType: i.agentType,
    settings: i.settings,
    capable,
  };
  const r = resolveSandbox(input);
  const inh = resolveSandbox({ ...input, conv: null });
  const customActive = r.on && i.project === 'custom' && r.source !== 'node';
  const inhCustom = inh.on && i.project === 'custom' && inh.source === 'project';
  const inheritLabel = `Inherit (${sandboxOriginLabel(inh.source)}: ${inhCustom ? 'custom' : (inh.on ? 'on' : 'off')})`;

  let onDisabledReason: string | null = null;
  if (!i.supportedAgents.includes(i.agentType)) {
    onDisabledReason = 'This agent has no sandbox profile';
  } else if (i.remote && !i.hostHello?.features?.includes('sandbox')) {
    onDisabledReason = 'Remote host has not advertised sandbox support (offline, or run tierwyn node update)';
  } else if (i.remote && i.hostHello?.sandbox?.policy === 'off') {
    onDisabledReason = 'Sandbox is disabled on this host (node.json)';
  } else if (i.remote && i.hostHello?.sandbox?.available === false) {
    onDisabledReason = 'bubblewrap is unavailable on this host';
  } else if (!i.remote && i.hubAvailable === false) {
    onDisabledReason = 'bubblewrap (bwrap) is unavailable on the hub';
  }

  const locked = r.source === 'node';
  return {
    label: sandboxEffectiveLabel(r.on, r.source, customActive),
    on: r.on,
    locked,
    onDisabledReason: locked ? null : onDisabledReason,
    inheritLabel,
    warning: r.source === 'unavailable',
  };
}

export function cellSetting(
  rows: readonly SandboxDefaultRow[],
  hostId: string,
  agentType: string,
): SandboxTriState {
  const hit = rows.find((r) => r.hostId === hostId && r.agentType === agentType);
  return hit ? hit.setting : 'inherit';
}

export function setCell(
  rows: readonly SandboxDefaultRow[],
  hostId: string,
  agentType: string,
  value: SandboxTriState,
): SandboxDefaultRow[] {
  const next = rows.filter((r) => !(r.hostId === hostId && r.agentType === agentType));
  if (isFleetWideCell(hostId, agentType) || value === 'inherit') return next;
  return [...next, { hostId, agentType, setting: value }];
}

export interface SandboxCellCaps {
  hostId: string;
  agentType: string;
  supportedAgents: readonly string[];
  hubAvailable: boolean | undefined;
  hosts: ReadonlyArray<{ id: string; hello: Partial<NodeHello> }>;
}

export function sandboxCellDisableReason(c: SandboxCellCaps): string | null {
  if (c.agentType !== '*' && !c.supportedAgents.includes(c.agentType)) {
    return 'Agent lacks sandbox profile';
  }
  if (c.hostId === '*') return null;
  if (c.hostId === 'hub') {
    return c.hubAvailable === false ? 'Host lacks bwrap' : null;
  }
  const host = c.hosts.find((h) => h.id === c.hostId);
  const hello = host?.hello;
  if (!hello?.features?.includes('sandbox') || hello.sandbox?.available === false || hello.sandbox?.policy === 'off') {
    return 'Host lacks bwrap';
  }
  return null;
}

export function sandboxPathFromDraft(path: string, mode: 'ro' | 'rw'): SandboxPath | null {
  const entry = { path: path.trim(), mode };
  return isSandboxPath(entry) ? entry : null;
}
