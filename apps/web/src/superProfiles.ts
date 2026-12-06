import type { AgentProfile } from '@tierwyn/shared';

export function profilesForSuperProject(profiles: AgentProfile[]): AgentProfile[] {
  return profiles.filter((p) => p.agentType === 'claude-code');
}

export function isSuperProject(
  projectId: string | undefined,
  superProjectId: string | null | undefined,
): boolean {
  return Boolean(projectId && superProjectId && projectId === superProjectId);
}

export function lockedSuperProfileLabel(profile: Pick<AgentProfile, 'label'> | undefined): string {
  return profile?.label ? `Super · ${profile.label}` : 'Super';
}
