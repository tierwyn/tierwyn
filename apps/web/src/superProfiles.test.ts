import { describe, expect, it } from 'vitest';
import type { AgentProfile } from '@tierwyn/shared';
import { profilesForSuperProject } from './superProfiles';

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
