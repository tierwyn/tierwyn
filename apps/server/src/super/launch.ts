import { existsSync, lstatSync, mkdirSync, realpathSync, rmSync, unlinkSync } from 'fs';
import { join, resolve } from 'path';
import { fileURLToPath } from 'url';
import type { Database } from 'better-sqlite3';
import { SUPER_ADAPTERS, SUPER_ALWAYS_MASKS, SUPER_WORKSPACE_WIPE } from '@tierwyn/shared';
import {
  bwrapAvailable,
  bwrapNetAvailable,
  SUPER_CHILD_ENV,
  wipeSuperHome,
  type SuperBwrapSpec,
  type SuperSandboxLaunch,
} from '../sandbox/bwrap.js';
import { catalogue } from '../catalogue.js';
import { getSuper, superHomeDir, superWorkspaceDir } from '../repositories/super.js';
import { grantedProjects } from './access.js';
import { SuperError } from './errors.js';
import { pathInside, resolveHubSensitiveRoots } from './hubSensitive.js';
import { collectMaskedPaths } from './masks.js';
import { startSuperBridge, superBridgeRunRoot, type SuperBridge } from './bridge.js';

export { SUPER_CHILD_ENV };
export type { SuperSandboxLaunch };

export function forwarderPath(): string {
  return fileURLToPath(new URL('./forwarder.mjs', import.meta.url));
}

export function superSandboxReady(): { ok: boolean; reason?: string } {
  if (!bwrapAvailable()) return { ok: false, reason: 'bwrap missing' };
  if (!bwrapNetAvailable()) return { ok: false, reason: 'bwrap --unshare-net unavailable' };
  if (!existsSync(forwarderPath())) return { ok: false, reason: 'forwarder missing' };
  return { ok: true };
}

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

export function wipeSuperWorkspaceConfig(workspace: string): void {
  const root = resolve(workspace);
  for (const name of SUPER_WORKSPACE_WIPE) {
    if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\') || name.includes('\0')) {
      continue;
    }
    const target = join(root, name);
    if (!target.startsWith(root + '/')) continue;
    let st;
    try {
      st = lstatSync(target);
    } catch {
      continue;
    }
    try {
      if (st.isSymbolicLink() || st.isFile()) unlinkSync(target);
      else if (st.isDirectory()) rmSync(target, { recursive: true, force: true });
    } catch {
      /* best-effort */
    }
  }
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
  const bwrapOk = deps?.bwrapAvailable ?? bwrapAvailable;
  const netOk = deps?.bwrapNetAvailable ?? bwrapNetAvailable;
  const start = deps?.startBridge ?? startSuperBridge;
  if (!bwrapOk()) throw new SuperError('super_sandbox_unavailable');
  if (!netOk()) throw new SuperError('super_netns_unavailable');

  const superRow = getSuper(db, i.superId);
  if (!superRow) throw new SuperError('not_found');
  const profile = superRow.profileId ? catalogue.getProfile(superRow.profileId) : undefined;
  const agentType = profile?.agentType;
  if (!agentType || !Object.hasOwn(SUPER_ADAPTERS, agentType)) {
    throw new SuperError('super_profile_required');
  }
  const adapterSpec = SUPER_ADAPTERS[agentType]!;

  const workspace = superWorkspaceDir(i.dataDir, i.superId);
  wipeSuperWorkspaceConfig(workspace);
  const dummyHome = superHomeDir(i.dataDir, i.superId);
  mkdirSync(dummyHome, { recursive: true, mode: 0o700 });
  wipeSuperHome(dummyHome, agentType, { preserveSession: i.preserveSession });
  const masks = [...superRow.settings.masks, ...SUPER_ALWAYS_MASKS];
  const hubSensitive = resolveHubSensitiveRoots({ dataDir: i.dataDir });
  const roProjects: SuperBwrapSpec['roProjects'] = [];
  for (const g of grantedProjects(db, i.superId)) {
    if (g.hostId) continue;
    let root: string;
    try {
      root = realpathSync(g.project.rootPath);
    } catch {
      continue;
    }
    const collected = collectMaskedPaths(root, masks, { context: { projectName: g.project.name } });
    for (const s of hubSensitive) {
      if (pathInside(root, s)) {
        if (!collected.maskedDirs.includes(root)) collected.maskedDirs.push(root);
        continue;
      }
      if (!pathInside(s, root)) continue;
      let dir = false;
      try {
        dir = lstatSync(s).isDirectory();
      } catch {
        continue;
      }
      if (dir) {
        if (!collected.maskedDirs.includes(s)) collected.maskedDirs.push(s);
      } else if (!collected.maskedFiles.includes(s)) {
        collected.maskedFiles.push(s);
      }
    }
    roProjects.push({
      root,
      maskedFiles: collected.maskedFiles,
      maskedDirs: collected.maskedDirs,
    });
  }

  const extraHost = hostFromEnv(i.childEnv, adapterSpec.baseUrlEnv);
  const allowHosts = extraHost && !adapterSpec.egressHosts.includes(extraHost)
    ? [...adapterSpec.egressHosts, extraHost]
    : [...adapterSpec.egressHosts];
  let bridge: SuperBridge;
  try {
    bridge = await start({
      sessionId: i.sessionId,
      runRoot: superBridgeRunRoot(),
      hubPort: i.hubPort,
      allowHosts,
    });
  } catch (e) {
    throw new SuperError('super_bridge_failed', e instanceof Error ? e.message : String(e));
  }

  return {
    launch: {
      spec: {
        workspace,
        agentType,
        dummyHome,
        roProjects,
        proxySock: bridge.proxySock,
        hubSock: bridge.hubSock,
      },
      hubPort: i.hubPort,
      forwarderPath: forwarderPath(),
      ...(i.preserveSession ? { preserveSession: true } : {}),
    },
    bridge,
  };
}
