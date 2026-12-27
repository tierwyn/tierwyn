import { describe, expect, it } from 'vitest';
import {
  SUPER_GLOBAL_DEFAULTS,
  SUPER_SETTINGS_DEFAULTS,
  type SuperAgentListItem,
  type SuperGlobalSettings,
} from '@tierwyn/shared';
import {
  shouldShowSuperAgentsGroup,
  superRowMenu,
  superRowState,
} from './superAgentsGroup.js';

function makeAgent(overrides: Partial<SuperAgentListItem> = {}): SuperAgentListItem {
  return {
    id: 'sup-1',
    name: 'Coordinator',
    enabled: true,
    projectId: 'proj-super-1',
    conversationId: 'conv-super-1',
    profileId: 'claude-code:sonnet',
    settings: { ...SUPER_SETTINGS_DEFAULTS, killSwitch: false },
    createdAt: 1000,
    grantCount: 2,
    readCount: 2,
    delegateCount: 0,
    needsYou: 0,
    live: false,
    ...overrides,
  };
}

function makeGlobal(overrides: Partial<SuperGlobalSettings> = {}): SuperGlobalSettings {
  return { ...SUPER_GLOBAL_DEFAULTS, ...overrides };
}

describe('shouldShowSuperAgentsGroup', () => {
  it('hides when zero supers and sandbox is not ready', () => {
    expect(shouldShowSuperAgentsGroup([], { ok: false, reason: 'bwrap_missing' })).toBe(false);
  });

  it('shows when zero supers but sandbox is ready', () => {
    expect(shouldShowSuperAgentsGroup([], { ok: true })).toBe(true);
  });

  it('shows when supers exist even if sandbox is not ready', () => {
    expect(shouldShowSuperAgentsGroup([makeAgent()], { ok: false })).toBe(true);
  });
});

describe('superRowState', () => {
  it('shows Killed badge with error tone when global kill switch is on', () => {
    const state = superRowState(makeAgent(), makeGlobal({ killSwitch: true }), 'idle');
    expect(state.killed).toBe(true);
    expect(state.killedGlobally).toBe(true);
    expect(state.badge).toBe('Killed');
    expect(state.badgeTone).toBe('error');
  });

  it('shows Killed badge when per-agent kill switch is on', () => {
    const state = superRowState(
      makeAgent({ settings: { ...SUPER_SETTINGS_DEFAULTS, killSwitch: true } }),
      makeGlobal({ killSwitch: false }),
      'idle',
    );
    expect(state.killed).toBe(true);
    expect(state.killedGlobally).toBe(false);
    expect(state.badge).toBe('Killed');
    expect(state.badgeTone).toBe('error');
  });

  it('shows Disabled muted badge when disabled and not killed', () => {
    const state = superRowState(makeAgent({ enabled: false }), makeGlobal(), undefined);
    expect(state.disabled).toBe(true);
    expect(state.badge).toBe('Disabled');
    expect(state.badgeTone).toBe('muted');
  });

  it('shows no badge when enabled and not killed', () => {
    const state = superRowState(makeAgent(), makeGlobal(), 'idle');
    expect(state.badge).toBeNull();
    expect(state.badgeTone).toBeNull();
  });

  it('suppresses needsYou pill when count is 0 and formats counts otherwise', () => {
    expect(superRowState(makeAgent({ needsYou: 0 }), makeGlobal(), undefined).needsYouPill).toBeNull();
    expect(superRowState(makeAgent({ needsYou: 3 }), makeGlobal(), undefined).needsYouPill).toBe('3');
    expect(superRowState(makeAgent({ needsYou: 120 }), makeGlobal(), undefined).needsYouPill).toBe('99+');
  });

  it('derives live, waiting, error, and idle dot states', () => {
    expect(superRowState(makeAgent({ live: true }), makeGlobal(), undefined).dot).toBe('live');
    expect(superRowState(makeAgent({ live: false }), makeGlobal(), 'running').dot).toBe('live');
    expect(superRowState(makeAgent({ live: true }), makeGlobal(), 'waiting').dot).toBe('waiting');
    expect(superRowState(makeAgent({ live: true }), makeGlobal(), 'error').dot).toBe('error');
    expect(superRowState(makeAgent({ live: false }), makeGlobal(), 'idle').dot).toBe('idle');
  });
});

describe('superRowMenu', () => {
  it('shows "Kill switch: off" when killed globally', () => {
    const items = superRowMenu(makeAgent({ enabled: true }), makeGlobal({ killSwitch: true }));
    const kill = items.find((i) => i.id === 'toggle_kill');
    expect(kill).toBeDefined();
    expect(kill?.label).toBe('Kill switch: off');
    expect(kill?.disabled).toBe(true);
  });

  it('shows enabled "Kill switch: off" when per-agent kill switch is on', () => {
    const items = superRowMenu(
      makeAgent({ enabled: true, settings: { ...SUPER_SETTINGS_DEFAULTS, killSwitch: true } }),
      makeGlobal({ killSwitch: false }),
    );
    const kill = items.find((i) => i.id === 'toggle_kill');
    expect(kill?.label).toBe('Kill switch: off');
    expect(kill?.nextKill).toBe(false);
    expect(kill?.disabled).toBe(false);
  });

  it('omits kill switch item when Coordinator is disabled', () => {
    const items = superRowMenu(makeAgent({ enabled: false }), makeGlobal());
    expect(items.find((i) => i.id === 'toggle_kill')).toBeUndefined();
    expect(items.find((i) => i.id === 'toggle_enabled')?.label).toBe('Enable');
  });

  it('includes settings, rename, disable, kill on, and danger delete for active Super', () => {
    const items = superRowMenu(makeAgent({ enabled: true }), makeGlobal());
    expect(items.map((i) => i.id)).toEqual([
      'settings',
      'rename',
      'toggle_enabled',
      'toggle_kill',
      'delete',
    ]);
    expect(items.find((i) => i.id === 'toggle_enabled')?.label).toBe('Disable');
    expect(items.find((i) => i.id === 'toggle_kill')?.label).toBe('Kill switch: on');
    expect(items.find((i) => i.id === 'delete')?.danger).toBe(true);
  });
});

describe('disabled Supers are hidden', () => {
  it('shows only enabled agents and hides the group when none are enabled', async () => {
    const { visibleSuperAgents } = await import('./superAgentsGroup');
    const off = makeAgent({ enabled: false });
    expect(visibleSuperAgents([off, makeAgent()])).toHaveLength(1);
    expect(shouldShowSuperAgentsGroup([off], { ok: true })).toBe(false);
  });
});
