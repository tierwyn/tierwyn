import {
  FALLBACK_CAPABILITY_PROFILE_ID,
  type AgentStatus,
  type AssistantDto,
  type PrivateAssistantsGlobal,
} from '@tierwyn/shared';
import type { AgentInboxRowMenuItem } from './components/AgentInboxGroup.js';

export type AssistantRowDot = 'live' | 'waiting' | 'error' | 'idle';

export interface AssistantRowState {
  killedGlobally: boolean;
  disabled: boolean;
  archived: boolean;
  badge: 'Killed' | 'Disabled' | 'Sandbox' | 'Archived' | null;
  badgeTone: 'error' | 'muted' | null;
  dot: AssistantRowDot;
  dotClass: string;
  dotTitle: string;
}

export type AssistantRowMenuItemId =
  | 'settings'
  | 'toggle_enabled'
  | 'archive'
  | 'unarchive'
  | 'delete';

export interface AssistantRowMenuItem extends AgentInboxRowMenuItem {
  id: AssistantRowMenuItemId;
  nextEnabled?: boolean;
}

/**
 * Whether the Assistants section renders at all. Like Super Agents: zero assistants keeps it
 * so the first one can be created; otherwise it shows only with an enabled assistant or the
 * Grok Bots entry in its trailing slot.
 */
export function shouldShowAssistantsGroup(assistants: readonly AssistantDto[], hasTrailing: boolean): boolean {
  if (assistants.length === 0) return true;
  return hasTrailing || assistants.some((a) => a.enabled && !a.archived);
}

/** Rows rendered in the Assistants sidebar group: enabled, non-archived assistants (disabled ones are managed in Settings). */
export function visibleAssistants(assistants: readonly AssistantDto[]): AssistantDto[] {
  return assistants.filter((a) => a.enabled && !a.archived);
}

export function assistantRowState(
  assistant: Pick<AssistantDto, 'enabled' | 'archived' | 'status'>,
  global: Pick<PrivateAssistantsGlobal, 'killSwitch'>,
  status: AgentStatus | undefined,
): AssistantRowState {
  const killedGlobally = Boolean(global.killSwitch) || assistant.status === 'killed_global' || assistant.status === 'killed';
  const archived = Boolean(assistant.archived) || assistant.status === 'archived';
  const disabled = !assistant.enabled || assistant.status === 'disabled';
  const sandboxDown = assistant.status === 'sandbox_unavailable';

  let badge: AssistantRowState['badge'] = null;
  let badgeTone: AssistantRowState['badgeTone'] = null;
  if (archived) {
    badge = 'Archived';
    badgeTone = 'muted';
  } else if (killedGlobally) {
    badge = 'Killed';
    badgeTone = 'error';
  } else if (disabled) {
    badge = 'Disabled';
    badgeTone = 'muted';
  } else if (sandboxDown) {
    badge = 'Sandbox';
    badgeTone = 'muted';
  }

  let dot: AssistantRowDot = 'idle';
  if (status === 'error') {
    dot = 'error';
  } else if (status === 'waiting') {
    dot = 'waiting';
  } else if (assistant.status === 'running' || status === 'running') {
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

  return {
    killedGlobally,
    disabled,
    archived,
    badge,
    badgeTone,
    dot,
    dotClass,
    dotTitle,
  };
}

export function assistantRowSubtitle(
  assistant: Pick<AssistantDto, 'isolation' | 'grants'>,
): string {
  const parts: string[] = [];
  if (assistant.isolation.network.public) parts.push('Public');
  if (assistant.isolation.network.private) parts.push('Local');
  if (assistant.grants.length > 0) {
    parts.push(`${assistant.grants.length} ${assistant.grants.length === 1 ? 'project' : 'projects'}`);
  }
  const capId = assistant.isolation.defaultProfileId ?? FALLBACK_CAPABILITY_PROFILE_ID;
  if (capId !== FALLBACK_CAPABILITY_PROFILE_ID) parts.push('Plugins');
  return parts.length > 0 ? parts.join(' · ') : 'Sealed';
}

export function assistantRowMenu(
  assistant: Pick<AssistantDto, 'enabled' | 'archived'>,
): AssistantRowMenuItem[] {
  const items: AssistantRowMenuItem[] = [
    { id: 'settings', label: 'Settings…' },
  ];
  if (!assistant.archived) {
    items.push({
      id: 'toggle_enabled',
      label: assistant.enabled ? 'Disable' : 'Enable',
      nextEnabled: !assistant.enabled,
    });
    items.push({ id: 'archive', label: 'Archive…' });
  } else {
    items.push({ id: 'unarchive', label: 'Unarchive' });
  }
  items.push({ id: 'delete', label: 'Delete…', danger: true });
  return items;
}
