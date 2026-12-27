import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import type { AgentProfile } from '@tierwyn/shared';
import {
  isSuperProject,
  lockedSuperProfileLabel,
  profilesForSuperProject,
  superConfirmMatches,
  superUnlockList,
} from './superProfiles';

function makeProfile(id: string, agentType: AgentProfile['agentType']): AgentProfile {
  return {
    id,
    label: id,
    description: '',
    agentType,
    model: 'sonnet',
    enabled: true,
    vision: false,
    steer: false,
  };
}

describe('profilesForSuperProject', () => {
  it('keeps only claude-code profiles in order', () => {
    const mixed: AgentProfile[] = [
      makeProfile('p1', 'cursor'),
      makeProfile('p2', 'claude-code'),
      makeProfile('p3', 'codex'),
      makeProfile('p4', 'claude-code'),
      makeProfile('p5', 'grok-build'),
    ];
    expect(profilesForSuperProject(mixed).map((p) => p.id)).toEqual(['p2', 'p4']);
  });

  it('filters to claude-code when off, adds codex when on, never others', () => {
    const ps = [makeProfile('a', 'claude-code'), makeProfile('b', 'codex'), makeProfile('c', 'pi')];
    expect(profilesForSuperProject(ps).map((x) => x.id)).toEqual(['a']);
    expect(profilesForSuperProject(ps, true).map((x) => x.id)).toEqual(['a', 'b']);
  });
});

describe('superConfirmMatches', () => {
  it('is exact modulo surrounding whitespace', () => {
    expect(superConfirmMatches(' allow other coordinators ')).toBe(true);
    expect(superConfirmMatches('Allow other coordinators')).toBe(false);
    expect(superConfirmMatches('allow other coordinator')).toBe(false);
  });
});

describe('superUnlockList', () => {
  it('excludes claude-code and includes codex hosts', () => {
    const l = superUnlockList();
    expect(l.map((r) => r.agentType)).toEqual(['codex']);
    expect(l[0]!.egressHosts).toContain('api.openai.com');
  });
});

describe('isSuperProject', () => {
  it('is true only when projectId is in superProjectIds', () => {
    const ids = new Set(['super-1', 'super-2']);
    expect(isSuperProject('super-1', ids)).toBe(true);
    expect(isSuperProject('super-2', ids)).toBe(true);
    expect(isSuperProject('other', ids)).toBe(false);
    expect(isSuperProject('super-1', new Set())).toBe(false);
    expect(isSuperProject('super-1', null)).toBe(false);
    expect(isSuperProject(undefined, ids)).toBe(false);
  });
});

describe('lockedSuperProfileLabel', () => {
  it('shows Coordinator · <label> and falls back to Coordinator', () => {
    expect(lockedSuperProfileLabel(makeProfile('claude-code:sonnet-4.6', 'claude-code'))).toBe('Coordinator · claude-code:sonnet-4.6');
    expect(lockedSuperProfileLabel({ ...makeProfile('p', 'claude-code'), label: 'Sonnet 4.6' })).toBe('Coordinator · Sonnet 4.6');
    expect(lockedSuperProfileLabel(undefined)).toBe('Coordinator');
  });
});

describe('Super composer wiring', () => {
  const inputBar = readFileSync(new URL('./components/InputBar.tsx', import.meta.url), 'utf8');
  const app = readFileSync(new URL('./App.tsx', import.meta.url), 'utf8');

  it('InputBar locks model and sandbox and hides MCP when isSuper', () => {
    expect(inputBar).toContain('lockedProfileLabel');
    expect(inputBar).toContain('Coordinator sandbox');
    expect(inputBar).toMatch(/!isSuper[\s\S]{0,80}<McpStatusChip/);
  });

  it('App passes isSuper lock props and empty spawn roles', () => {
    expect(app).toContain('isSuperProject');
    expect(app).toContain('lockedProfileLabel');
    expect(app).toMatch(/roles=\{isSuper \? \[\] :/);
  });

  it('parked send, deferred steer flush, and git prompt use composerProfile', () => {
    expect(app).toMatch(/dispatchPrompt\(text, composerProfile/);
    expect(app).toMatch(/dispatchCommand\(command\.name, command\.args, composerProfile/);
    expect(app).toMatch(/handleSend\(text, composerProfile\.id/);
    expect(app).toMatch(/dispatchPrompt\(\s*pending\.text,\s*composerProfile/);
  });

  it('Super UI model pickers use InputBar-style ModelSelector', () => {
    const settings = readFileSync(new URL('./components/SuperAgentSettings.tsx', import.meta.url), 'utf8');
    const group = readFileSync(new URL('./components/SuperAgentsGroup.tsx', import.meta.url), 'utf8');
    const cardView = readFileSync(new URL('./components/SuperCardView.tsx', import.meta.url), 'utf8');
    expect(settings).toContain('<ModelSelector');
    expect(settings).toContain('emptyOptionLabel="Default"');
    expect(settings).not.toContain('id="super-profile"');
    expect(group).toContain('<ModelSelector');
    expect(group).not.toContain('id="new-super-model"');
    expect(cardView).toContain('<ModelSelector');
  });
});
