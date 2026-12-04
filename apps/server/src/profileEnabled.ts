import type { AgentProfile, Project, RemoteHostView } from '@tierwyn/shared';
import { profileEnabledForHost } from '@tierwyn/shared';

/**
 * Project-aware enable gate (per-host agent & model selection, Phase B — plan D9 option B).
 *
 * A catalogue row is usable in `project` when it is enabled hub-wide, or when the project is bound
 * to a Remote Host whose selection explicitly names the row — even if the operator switched that
 * row off hub-wide (`profileEnabledForHost`). Hub projects, a missing project, and remote projects
 * with no view wired all fall back to the hub `enabled` flag alone, i.e. today's behaviour.
 *
 * Every `!profile.enabled` gate that knows a project goes through here, so the rule lives in one
 * place. Gates with no project context (`GET /profiles`, `stampUsageProfiles`, template validation,
 * the `?resolve=` help) stay hub-global on purpose.
 *
 * Enablement only: callers still run `profileAvailableOnHost` next, so deselection, install, login,
 * model drift and connectivity keep their precise reasons instead of collapsing into "disabled".
 */
export function profileEnabledForProject(
  profile: Pick<AgentProfile, 'id' | 'agentType' | 'enabled'>,
  project: Pick<Project, 'remoteHostId'> | undefined,
  view?: (hostId: string) => RemoteHostView | undefined,
): boolean {
  return profileEnabledForHost(profile, project?.remoteHostId ? view?.(project.remoteHostId) : undefined);
}
