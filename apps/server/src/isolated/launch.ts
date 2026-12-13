import type { Database } from 'better-sqlite3';
import {
  DEFAULT_SUPER_MASKS,
  isolatedAgentAllowed,
  SUPER_ALWAYS_MASKS,
  type Project,
  type ResolvedCapabilityProfile,
} from '@tierwyn/shared';
import type { TokenCapability } from '../spawn/tokens.js';
import {
  IsolatedError,
  collectRoProjects,
  isolatedSandboxReady,
  prepareIsolatedLaunch,
  wipeSpaceConfig,
  type IsolatedSandboxLaunch,
  type NetBridge,
} from '../sandbox/isolatedLaunch.js';
import { ensureSpace } from './space.js';
import { isolatedHomeDir, isolatedThreadHomeDir, listGrants } from '../repositories/isolated.js';
import { getProject } from '../repositories/projects.js';
import { getPrivateAssistantsGlobal } from '../repositories/settings.js';
import { assistantEgress, hubPathAllowFor } from './access.js';

export { IsolatedError };

export function isolatedErrorMessage(e: IsolatedError): string {
  if (e.code === 'isolated_sandbox_unavailable') {
    return e.message && e.message !== e.code
      ? `Private Assistant sandbox unavailable: ${e.message}`
      : 'Private Assistant sandbox unavailable';
  }
  if (e.code === 'isolated_killed') return 'Private Assistants are currently killed';
  if (e.code === 'assistant_disabled') return 'This Private Assistant is disabled';
  if (e.code === 'isolated_archived') return 'This Private Assistant is archived';
  if (e.code === 'isolated_profile') return 'This agent cannot run in a Private Assistant';
  if (e.code === 'isolated_remote') return 'Private Assistants cannot run on a remote host';
  return e.message;
}

export async function prepareAssistantLaunch(
  db: Database,
  i: {
    project: Project;
    conversationId: string;
    sessionId: string;
    agentType: string;
    model?: string;
    hubPort: number;
    dataDir: string;
    caps: ReadonlySet<TokenCapability>;
    capProfile: ResolvedCapabilityProfile | null;
    childEnv?: NodeJS.ProcessEnv;
    preserveSession?: boolean;
  },
  deps?: {
    prepareIsolatedLaunch?: typeof prepareIsolatedLaunch;
    isolatedSandboxReady?: typeof isolatedSandboxReady;
  },
): Promise<{ launch: IsolatedSandboxLaunch; bridge: NetBridge }> {
  if (i.project.remoteHostId) throw new IsolatedError('isolated_remote');
  const global = getPrivateAssistantsGlobal(db);
  if (global.killSwitch) throw new IsolatedError('isolated_killed');
  if (i.project.isolation?.archived) throw new IsolatedError('isolated_archived');
  if (i.project.isolation?.enabled === false) throw new IsolatedError('assistant_disabled');
  if (!isolatedAgentAllowed(i.agentType)) throw new IsolatedError('isolated_profile');
  const ready = (deps?.isolatedSandboxReady ?? isolatedSandboxReady)();
  if (!ready.ok) {
    throw new IsolatedError('isolated_sandbox_unavailable', ready.reason);
  }

  const space = ensureSpace(i.dataDir, i.project.id);
  wipeSpaceConfig(space);
  const isInbox = Boolean(i.project.assistantConversationId && i.conversationId === i.project.assistantConversationId);
  const dummyHome = isInbox
    ? isolatedHomeDir(i.dataDir, i.project.id, i.agentType)
    : isolatedThreadHomeDir(i.dataDir, i.project.id, i.conversationId, i.agentType);
  const grantProjects = listGrants(db, i.project.id)
    .map((g) => getProject(db, g.targetProjectId))
    .filter((p): p is Project => !!p && p.kind !== 'isolated' && !p.system);
  const masks = [
    ...(i.project.isolation?.masks ?? []),
    ...SUPER_ALWAYS_MASKS,
    ...DEFAULT_SUPER_MASKS,
  ];
  const roProjects = collectRoProjects(
    i.dataDir,
    grantProjects.map((p) => ({ rootPath: p.rootPath, name: p.name })),
    masks,
  );
  const egress = assistantEgress(i.project, i.agentType, i.model, i.childEnv);
  const hubPathAllow = hubPathAllowFor(i.caps, i.capProfile);
  const prepare = deps?.prepareIsolatedLaunch ?? prepareIsolatedLaunch;
  return prepare({
    sessionId: i.sessionId,
    hubPort: i.hubPort,
    space,
    dummyHome,
    agentType: i.agentType,
    roProjects,
    egress,
    hubPathAllow,
    preserveSession: i.preserveSession,
  });
}
