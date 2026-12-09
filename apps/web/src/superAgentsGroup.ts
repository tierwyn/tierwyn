import type {
  AgentStatus,
  SuperAgentListItem,
  SuperGlobalSettings,
} from '@tierwyn/shared';

export type SuperRowDot = 'live' | 'waiting' | 'error' | 'idle';

export interface SuperRowState {
  killed: boolean;
  killedGlobally: boolean;
  disabled: boolean;
  badge: 'Killed' | 'Disabled' | null;
  badgeTone: 'error' | 'muted' | null;
  dot: SuperRowDot;
  dotClass: string;
  dotTitle: string;
  needsYouCount: number;
  needsYouPill: string | null;
}

export type SuperRowMenuItemId =
  | 'settings'
  | 'rename'
  | 'toggle_enabled'
  | 'toggle_kill'
  | 'delete';

export interface SuperRowMenuItem {
  id: SuperRowMenuItemId;
  label: string;
  danger?: boolean;
  disabled?: boolean;
  title?: string;
  nextEnabled?: boolean;
  nextKill?: boolean;
}

export function shouldShowSuperAgentsGroup(
  agents: readonly SuperAgentListItem[],
  sandboxReady: { ok: boolean; reason?: string },
): boolean {
  // Disabled Supers are hidden. With none created yet the group stays so the first one can be made.
  if (agents.length === 0) return sandboxReady.ok;
  return agents.some((a) => a.enabled);
}

/** Rows the sidebar renders: enabled Supers only (disabled ones are managed in Settings → Super Agent). */
export function visibleSuperAgents(agents: readonly SuperAgentListItem[]): SuperAgentListItem[] {
  return agents.filter((a) => a.enabled);
}

export function superRowState(
  agent: Pick<SuperAgentListItem, 'enabled' | 'live' | 'needsYou' | 'settings'>,
  global: Pick<SuperGlobalSettings, 'killSwitch'>,
  status: AgentStatus | undefined,
): SuperRowState {
  const killedGlobally = Boolean(global.killSwitch);
  const killed = killedGlobally || Boolean(agent.settings.killSwitch);
  const disabled = !agent.enabled;

  const badge: 'Killed' | 'Disabled' | null = killed
    ? 'Killed'
    : disabled
      ? 'Disabled'
      : null;
  const badgeTone: 'error' | 'muted' | null = killed
    ? 'error'
    : disabled
      ? 'muted'
      : null;

  let dot: SuperRowDot = 'idle';
  if (status === 'error') {
    dot = 'error';
  } else if (status === 'waiting') {
    dot = 'waiting';
  } else if (agent.live || status === 'running') {
    dot = 'live';
  }

  const dotClass = dot === 'live'
    ? 'status-dot running'
    : dot === 'waiting'
      ? 'status-dot waiting'
      : dot === 'error'
        ? 'status-dot error'
        : 'status-dot idle';

  const dotTitle = dot === 'live'
    ? 'Running'
    : dot === 'waiting'
      ? 'Waiting on you'
      : dot === 'error'
        ? 'Error'
        : 'Idle';

  const needsYouCount = Math.max(0, Math.floor(agent.needsYou || 0));
  const needsYouPill = needsYouCount > 0
    ? (needsYouCount > 99 ? '99+' : String(needsYouCount))
    : null;

  return {
    killed,
    killedGlobally,
    disabled,
    badge,
    badgeTone,
    dot,
    dotClass,
    dotTitle,
    needsYouCount,
    needsYouPill,
  };
}

export function superRowMenu(
  agent: Pick<SuperAgentListItem, 'enabled' | 'settings'>,
  global: Pick<SuperGlobalSettings, 'killSwitch'>,
): SuperRowMenuItem[] {
  const killedGlobally = Boolean(global.killSwitch);
  const killed = killedGlobally || Boolean(agent.settings.killSwitch);

  const items: SuperRowMenuItem[] = [
    { id: 'settings', label: 'Settings…' },
    { id: 'rename', label: 'Rename…' },
    {
      id: 'toggle_enabled',
      label: agent.enabled ? 'Disable' : 'Enable',
      nextEnabled: !agent.enabled,
    },
  ];

  if (agent.enabled) {
    const globalOnly = killedGlobally && !agent.settings.killSwitch;
    items.push({
      id: 'toggle_kill',
      label: killed ? 'Kill switch: off' : 'Kill switch: on',
      nextKill: !killed,
      disabled: globalOnly,
      title: globalOnly
        ? 'Global kill switch is active — turn it off in Settings → Super Agent'
        : undefined,
    });
  }

  items.push({ id: 'delete', label: 'Delete…', danger: true });
  return items;
}
