import { existsSync, lstatSync, mkdirSync, realpathSync } from 'fs';
import { fileURLToPath } from 'url';
import type { Database } from 'better-sqlite3';
import { SUPER_ALWAYS_MASKS } from '@tierwyn/shared';
import {
  bwrapAvailable,
  bwrapNetAvailable,
  SUPER_CHILD_ENV,
  wipeSuperClaudeDir,
  type SuperBwrapSpec,
  type SuperSandboxLaunch,
} from '../sandbox/bwrap.js';
import { getSuper, superClaudeDir, superWorkspaceDir } from '../repositories/super.js';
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

function extraHostsFromEnv(env?: NodeJS.ProcessEnv): string[] | undefined {
  const raw = env?.ANTHROPIC_BASE_URL;
  if (!raw) return undefined;
  try {
    const host = new URL(raw).hostname;
    return host ? [host] : undefined;
  } catch {
    return undefined;
  }
}

export async function prepareSuperLaunch(
  db: Database,
  i: { superId: string; sessionId: string; hubPort: number; dataDir: string; childEnv?: NodeJS.ProcessEnv },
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
  const workspace = superWorkspaceDir(i.dataDir, i.superId);
  const dummyClaude = superClaudeDir(i.dataDir, i.superId);
  mkdirSync(dummyClaude, { recursive: true, mode: 0o700 });
  wipeSuperClaudeDir(dummyClaude);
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
    const collected = collectMaskedPaths(root, masks);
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

  const extraHosts = extraHostsFromEnv(i.childEnv);
  let bridge: SuperBridge;
  try {
    bridge = await start({
      sessionId: i.sessionId,
      runRoot: superBridgeRunRoot(),
      hubPort: i.hubPort,
      ...(extraHosts ? { extraHosts } : {}),
    });
  } catch (e) {
    throw new SuperError('super_bridge_failed', e instanceof Error ? e.message : String(e));
  }

  return {
    launch: {
      spec: {
        workspace,
        dummyClaude,
        roProjects,
        proxySock: bridge.proxySock,
        hubSock: bridge.hubSock,
      },
      hubPort: i.hubPort,
      forwarderPath: forwarderPath(),
    },
    bridge,
  };
}
