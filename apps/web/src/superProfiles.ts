import {
  SUPER_ADAPTERS,
  SUPER_OTHER_AGENTS_CONFIRM,
  superAgentAllowed,
  type AgentProfile,
} from '@tierwyn/shared';

export function profilesForSuperProject(
  profiles: AgentProfile[],
  allowOtherAgents = false,
): AgentProfile[] {
  return profiles.filter((p) => superAgentAllowed(p.agentType, { allowOtherAgents }));
}

export function superConfirmMatches(text: string): boolean {
  return text.trim() === SUPER_OTHER_AGENTS_CONFIRM;
}

export function superUnlockList(): {
  agentType: string;
  label: string;
  egressHosts: readonly string[];
  providerToolsOff: boolean;
}[] {
  return Object.entries(SUPER_ADAPTERS)
    .filter(([agentType]) => agentType !== 'claude-code')
    .map(([agentType, spec]) => ({
      agentType,
      label: spec.label,
      egressHosts: spec.egressHosts,
      providerToolsOff: spec.providerToolsOff,
    }));
}

export function isSuperProject(
  projectId: string | undefined,
  superProjectIds: ReadonlySet<string> | null | undefined,
): boolean {
  return Boolean(projectId && superProjectIds && superProjectIds.has(projectId));
}

export function lockedSuperProfileLabel(profile: Pick<AgentProfile, 'label'> | undefined): string {
  return profile?.label ? `Coordinator · ${profile.label}` : 'Coordinator';
}
