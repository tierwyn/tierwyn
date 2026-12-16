import { describe, expect, it } from 'vitest';
import type { AssistantDto, PrivateAssistantsGlobal } from '@tierwyn/shared';
import {
  assistantRowMenu,
  assistantRowState,
  assistantRowSubtitle,
  visibleAssistants,
  shouldShowAssistantsGroup,
} from './privateAssistantsGroup.js';

function makeAssistant(overrides: Partial<AssistantDto> = {}): AssistantDto {
  return {
    id: 'asst-1',
    name: 'Research',
    rootPath: '/data/isolated/asst-1',
    conversationId: 'conv-1',
    enabled: true,
    archived: false,
    isolation: {
      network: { public: false, private: false, localRules: [] },
      masks: [],
      enabled: true,
      idleResetMinutes: 60,
      defaultProfileId: 'minimal',
    },
    grants: [],
    conversationCount: 1,
    status: 'ready',
    ...overrides,
  };
}

const GLOBAL_OK: PrivateAssistantsGlobal = { killSwitch: false, allowBypassOnly: true };

describe('privateAssistantsGroup helpers', () => {
  it('visibleAssistants omits archived and disabled assistants', () => {
    const a1 = makeAssistant({ id: 'a1', archived: false, enabled: true });
    const a2 = makeAssistant({ id: 'a2', archived: true });
    const a3 = makeAssistant({ id: 'a3', enabled: false });
    expect(visibleAssistants([a1, a2, a3]).map((a) => a.id)).toEqual(['a1']);
  });

  it('assistantRowState maps status, kill switch, disabled, and live dot', () => {
    const ready = assistantRowState(makeAssistant(), GLOBAL_OK, undefined);
    expect(ready.badge).toBeNull();
    expect(ready.dot).toBe('idle');

    const running = assistantRowState(makeAssistant({ status: 'running' }), GLOBAL_OK, 'running');
    expect(running.dot).toBe('live');
    expect(running.dotClass).toBe('status-dot running');

    const disabled = assistantRowState(makeAssistant({ enabled: false, status: 'disabled' }), GLOBAL_OK, undefined);
    expect(disabled.badge).toBe('Disabled');
    expect(disabled.badgeTone).toBe('muted');

    const killed = assistantRowState(makeAssistant(), { ...GLOBAL_OK, killSwitch: true }, undefined);
    expect(killed.badge).toBe('Killed');
    expect(killed.badgeTone).toBe('error');
  });

  it('assistantRowSubtitle summarizes reach and grants cleanly', () => {
    expect(assistantRowSubtitle(makeAssistant())).toBe('Sealed');
    expect(
      assistantRowSubtitle(
        makeAssistant({
          isolation: {
            network: { public: true, private: true, localRules: [{ dest: '192.168.1.0/24', ports: '80,443' }] },
            masks: [],
            enabled: true,
            idleResetMinutes: 60,
            defaultProfileId: 'web',
          },
          grants: [{ id: 'g1', targetProjectId: 'p1', targetName: 'App', createdAt: 1 }],
        }),
      ),
    ).toBe('Public · Local · 1 project · Plugins');
  });

  it('assistantRowMenu includes Settings, Enable/Disable, Archive/Unarchive, Delete', () => {
    const active = assistantRowMenu(makeAssistant({ enabled: true, archived: false }));
    expect(active.map((i) => i.id)).toEqual(['settings', 'toggle_enabled', 'archive', 'delete']);
    expect(active[1]?.label).toBe('Disable');

    const disabled = assistantRowMenu(makeAssistant({ enabled: false, archived: false }));
    expect(disabled[1]?.label).toBe('Enable');

    const archived = assistantRowMenu(makeAssistant({ enabled: true, archived: true }));
    expect(archived.map((i) => i.id)).toEqual(['settings', 'unarchive', 'delete']);
  });
});

describe('shouldShowAssistantsGroup', () => {
  it('keeps the section with zero assistants so the first can be created', () => {
    expect(shouldShowAssistantsGroup([], false)).toBe(true);
  });
  it('hides the whole section when every assistant is disabled or archived', () => {
    expect(shouldShowAssistantsGroup([makeAssistant({ enabled: false }), makeAssistant({ archived: true })], false)).toBe(false);
  });
  it('shows the section with an enabled assistant or a Grok Bots trailing entry', () => {
    expect(shouldShowAssistantsGroup([makeAssistant({ enabled: true })], false)).toBe(true);
    expect(shouldShowAssistantsGroup([makeAssistant({ enabled: false })], true)).toBe(true);
  });
});
