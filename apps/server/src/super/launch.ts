import { mkdirSync } from 'fs';
import type { Database } from 'better-sqlite3';
import { SUPER_ADAPTERS, SUPER_ALWAYS_MASKS } from '@tierwyn/shared';
import { bwrapAvailable, bwrapNetAvailable, SUPER_CHILD_ENV, type SuperSandboxLaunch } from '../sandbox/bwrap.js';
import {
  IsolatedError,
  collectRoProjects,
  isolatedForwarderPath,
  isolatedSandboxReady,
  prepareIsolatedLaunch,
  wipeSpaceConfig,
} from '../sandbox/isolatedLaunch.js';
import { catalogue } from '../catalogue.js';
import { getSuper, superHomeDir, superWorkspaceDir } from '../repositories/super.js';
import { grantedProjects } from './access.js';
import { SuperError } from './errors.js';
import { startSuperBridge, superBridgeRunRoot, SUPER_HUB_PATH_ALLOW, type SuperBridge } from './bridge.js';

export { SUPER_CHILD_ENV };
export type { SuperSandboxLaunch };
export const superSandboxReady = isolatedSandboxReady;
export const forwarderPath = isolatedForwarderPath;
export const wipeSuperWorkspaceConfig = wipeSpaceConfig;

function hostFromEnv(env: NodeJS.ProcessEnv | undefined, envKey: string | undefined): string | undefined {
  if (!envKey) return undefined;
  const raw = env?.[envKey];
  if (!raw) return undefined;
  try {
    const host = new URL(raw).hostname;
    return host || undefined;
  } catch {
    return undefined;
  }
}

function mapIsolatedError(e: IsolatedError): SuperError {
  if (e.code === 'isolated_sandbox_unavailable') return new SuperError('super_sandbox_unavailable', e.message);
  if (e.code === 'isolated_netns_unavailable') return new SuperError('super_netns_unavailable', e.message);
  if (e.code === 'isolated_bridge_failed') return new SuperError('super_bridge_failed', e.message);
  return new SuperError(e.code, e.message);
}

export async function prepareSuperLaunch(
  db: Database,
  i: {
    superId: string;
    sessionId: string;
    hubPort: number;
    dataDir: string;
    childEnv?: NodeJS.ProcessEnv;
    /** When true (flowing native-resume turn), wipe `super-home/<id>` except native session dirs and creds. */
    preserveSession?: boolean;
  },
  deps?: {
    bwrapAvailable?: () => boolean;
    bwrapNetAvailable?: () => boolean;
    startBridge?: typeof startSuperBridge;
  },
): Promise<{ launch: SuperSandboxLaunch; bridge: SuperBridge }> {
  const probeBwrap = deps?.bwrapAvailable ?? bwrapAvailable;
  const probeNet = deps?.bwrapNetAvailable ?? bwrapNetAvailable;
  if (!probeBwrap()) throw new SuperError('super_sandbox_unavailable');
  if (!probeNet()) throw new SuperError('super_netns_unavailable');

  const superRow = getSuper(db, i.superId);
  if (!superRow) throw new SuperError('not_found');
  const profile = superRow.profileId ? catalogue.getProfile(superRow.profileId) : undefined;
  const agentType = profile?.agentType;
  if (!agentType || !Object.hasOwn(SUPER_ADAPTERS, agentType)) {
    throw new SuperError('super_profile_required');
  }
  const adapterSpec = SUPER_ADAPTERS[agentType]!;

  const workspace = superWorkspaceDir(i.dataDir, i.superId);
  wipeSpaceConfig(workspace);
  const dummyHome = superHomeDir(i.dataDir, i.superId);
  mkdirSync(dummyHome, { recursive: true, mode: 0o700 });
  const masks = [...superRow.settings.masks, ...SUPER_ALWAYS_MASKS];
  const hubProjects = grantedProjects(db, i.superId)
    .filter((g) => !g.hostId)
    .map((g) => g.project);
  const roProjects = collectRoProjects(i.dataDir, hubProjects, masks);

  const extraHost = hostFromEnv(i.childEnv, adapterSpec.baseUrlEnv);
  const allowHosts = extraHost && !adapterSpec.egressHosts.includes(extraHost)
    ? [...adapterSpec.egressHosts, extraHost]
    : [...adapterSpec.egressHosts];
  const start = deps?.startBridge ?? startSuperBridge;

  try {
    return await prepareIsolatedLaunch({
      sessionId: i.sessionId,
      hubPort: i.hubPort,
      space: workspace,
      dummyHome,
      agentType,
      roProjects,
      egress: { hosts: allowHosts },
      hubPathAllow: [...SUPER_HUB_PATH_ALLOW],
      preserveSession: i.preserveSession,
    }, {
      bwrapAvailable: () => true,
      bwrapNetAvailable: () => true,
      startBridge: async (req) => {
        if (!('hosts' in req.egress)) {
          throw new SuperError('super_bridge_failed', 'super launch requires host-allowlist egress');
        }
        return start({
          sessionId: req.sessionId,
          runRoot: superBridgeRunRoot(),
          hubPort: req.hubPort,
          allowHosts: req.egress.hosts,
        });
      },
    });
  } catch (e) {
    if (e instanceof IsolatedError) throw mapIsolatedError(e);
    if (e instanceof SuperError) throw e;
    throw new SuperError('super_bridge_failed', e instanceof Error ? e.message : String(e));
  }
}
