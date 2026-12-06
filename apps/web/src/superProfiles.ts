import type { AgentProfile } from '@tierwyn/shared';

export function profilesForSuperProject(profiles: AgentProfile[]): AgentProfile[] {
  return profiles.filter((p) => p.agentType === 'claude-code');
}

export function isSuperProject(
  projectId: string | undefined,
  superProjectIds: ReadonlySet<string> | null | undefined,
): boolean {
  return Boolean(projectId && superProjectIds && superProjectIds.has(projectId));
}

export function lockedSuperProfileLabel(profile: Pick<AgentProfile, 'label'> | undefined): string {
  return profile?.label ? `Super · ${profile.label}` : 'Super';
}
