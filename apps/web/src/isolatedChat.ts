import {
  agentSupportsPermissionMode,
  isolatedAgentAllowed,
  type AssistantDto,
  type Project,
  type SuperAgentListItem,
} from '@tierwyn/shared';

/** Isolated (Private Assistant) project membership — same shape as isSuperProject. */
export function isAssistantProject(
  projectId: string | undefined,
  assistantIds: ReadonlySet<string> | null | undefined,
): boolean {
  return Boolean(projectId && assistantIds && assistantIds.has(projectId));
}

/** Minimal Project projection for an isolated Private Assistant so conversation selection works identically. */
export function assistantToProject(a: AssistantDto): Project {
  return {
    id: a.id,
    name: a.name,
    rootPath: a.rootPath,
    createdAt: 0,
    kind: 'isolated',
    isolation: a.isolation,
  };
}

/**
 * Resolve the Project object for a conversation's projectId across normal projects,
 * Super Agents, and Private Assistants (both omitted from GET /projects).
 */
export function resolveProjectForConversation(
  projectId: string,
  sources: {
    projects: readonly Project[];
    superAgents?: readonly SuperAgentListItem[];
    assistants?: readonly AssistantDto[];
  },
): Project | undefined {
  const proj = sources.projects.find((p) => p.id === projectId);
  if (proj) return proj;

  const matchedSuper = sources.superAgents?.find((s) => s.projectId === projectId);
  if (matchedSuper) {
    return {
      id: matchedSuper.projectId,
      name: matchedSuper.name,
      rootPath: '',
      createdAt: matchedSuper.createdAt,
      system: true,
    };
  }

  const matchedAssistant = sources.assistants?.find((a) => a.id === projectId);
  if (matchedAssistant) {
    return assistantToProject(matchedAssistant);
  }

  return undefined;
}

/** Projects that may be granted read-only to a Private Assistant. */
export function grantableProjects(projects: readonly Project[]): Project[] {
  return projects.filter((p) => p.kind !== 'isolated' && !p.system && !p.remoteHostId);
}

/** Composer model list for an isolated chat: isolated-capable adapters only. */
export function filterIsolatedChatProfiles<T extends { agentType: string }>(
  profiles: readonly T[],
  opts: { allowBypassOnly: boolean },
): T[] {
  return profiles.filter((p) => {
    if (!isolatedAgentAllowed(p.agentType)) return false;
    if (!opts.allowBypassOnly && !agentSupportsPermissionMode(p.agentType)) return false;
    return true;
  });
}

/** Palette actions the operator must not see while an isolated chat is open. */
export const ISOLATED_HIDDEN_PALETTE_ACTIONS = [
  'duplicate_conversation',
  'open_git_panel',
  'open_checkpoints',
] as const;
