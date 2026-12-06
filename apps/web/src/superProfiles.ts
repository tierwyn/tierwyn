import type { AgentProfile } from '@tierwyn/shared';

export function profilesForSuperProject(profiles: AgentProfile[]): AgentProfile[] {
  return profiles.filter((p) => p.agentType === 'claude-code');
}
