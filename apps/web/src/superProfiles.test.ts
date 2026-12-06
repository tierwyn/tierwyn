import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import type { AgentProfile } from '@tierwyn/shared';
import { isSuperProject, lockedSuperProfileLabel, profilesForSuperProject } from './superProfiles';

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
  it('shows Super · <label> and falls back to Super', () => {
    expect(lockedSuperProfileLabel(makeProfile('claude-code:sonnet-4.6', 'claude-code'))).toBe('Super · claude-code:sonnet-4.6');
    expect(lockedSuperProfileLabel({ ...makeProfile('p', 'claude-code'), label: 'Sonnet 4.6' })).toBe('Super · Sonnet 4.6');
    expect(lockedSuperProfileLabel(undefined)).toBe('Super');
  });
});

describe('Super composer wiring', () => {
  const inputBar = readFileSync(new URL('./components/InputBar.tsx', import.meta.url), 'utf8');
  const app = readFileSync(new URL('./App.tsx', import.meta.url), 'utf8');

  it('InputBar locks model and sandbox and hides MCP when isSuper', () => {
    expect(inputBar).toContain('lockedProfileLabel');
    expect(inputBar).toContain('Super sandbox');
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
});
