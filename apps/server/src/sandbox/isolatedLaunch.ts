import { existsSync, lstatSync, mkdirSync, realpathSync, rmSync, unlinkSync } from 'fs';
import { join, resolve } from 'path';
import { fileURLToPath } from 'url';
import { ISOLATED_WORKSPACE_WIPE } from '@tierwyn/shared';
import {
  bwrapAvailable,
  bwrapNetAvailable,
  wipeIsolatedHome,
  type IsolatedBwrapSpec,
  type IsolatedSandboxLaunch,
} from './bwrap.js';
import {
  isolatedBridgeRunRoot,
  startNetBridge,
  type BridgeEgress,
  type HubPathRule,
  type NetBridge,
} from './netBridge.js';
import { pathInside, resolveHubSensitiveRoots } from '../super/hubSensitive.js';
import { collectMaskedPaths } from '../super/masks.js';

export type { BridgeEgress, HubPathRule, NetBridge };

export class IsolatedError extends Error {
  name = 'IsolatedError';
  constructor(
    public code: string,
    message?: string,
  ) {
    super(message ?? code);
  }
}

export function isolatedForwarderPath(): string {
  return fileURLToPath(new URL('../super/forwarder.mjs', import.meta.url));
}

export function isolatedSandboxReady(): { ok: boolean; reason?: string } {
  if (!bwrapAvailable()) return { ok: false, reason: 'bwrap missing' };
  if (!bwrapNetAvailable()) return { ok: false, reason: 'bwrap --unshare-net unavailable' };
  if (!existsSync(isolatedForwarderPath())) return { ok: false, reason: 'forwarder missing' };
  return { ok: true };
}

export function wipeSpaceConfig(space: string): void {
  const root = resolve(space);
  for (const name of ISOLATED_WORKSPACE_WIPE) {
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

export function collectRoProjects(
  dataDir: string,
  projects: { rootPath: string; name: string }[],
  masks: string[],
): IsolatedBwrapSpec['roProjects'] {
  const hubSensitive = resolveHubSensitiveRoots({ dataDir });
  const roProjects: IsolatedBwrapSpec['roProjects'] = [];
  for (const g of projects) {
    let root: string;
    try {
      root = realpathSync(g.rootPath);
    } catch {
      continue;
    }
    const collected = collectMaskedPaths(root, masks, { context: { projectName: g.name } });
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
  return roProjects;
}

export interface IsolatedLaunchInput {
  sessionId: string;
  hubPort: number;
  space: string;
  dummyHome: string;
  agentType: string;
  roProjects: IsolatedBwrapSpec['roProjects'];
  egress: BridgeEgress;
  hubPathAllow: HubPathRule[];
  preserveSession?: boolean;
}

export async function prepareIsolatedLaunch(
  i: IsolatedLaunchInput,
  deps?: {
    bwrapAvailable?: () => boolean;
    bwrapNetAvailable?: () => boolean;
    startBridge?: typeof startNetBridge;
  },
): Promise<{ launch: IsolatedSandboxLaunch; bridge: NetBridge }> {
  const bwrapOk = deps?.bwrapAvailable ?? bwrapAvailable;
  const netOk = deps?.bwrapNetAvailable ?? bwrapNetAvailable;
  const start = deps?.startBridge ?? startNetBridge;
  if (!bwrapOk()) throw new IsolatedError('isolated_sandbox_unavailable');
  if (!netOk()) throw new IsolatedError('isolated_netns_unavailable');

  mkdirSync(i.dummyHome, { recursive: true, mode: 0o700 });
  wipeIsolatedHome(i.dummyHome, i.agentType, { preserveSession: i.preserveSession });

  let bridge: NetBridge;
  try {
    bridge = await start({
      sessionId: i.sessionId,
      runRoot: isolatedBridgeRunRoot(),
      hubPort: i.hubPort,
      egress: i.egress,
      hubPathAllow: i.hubPathAllow,
    });
  } catch (e) {
    throw new IsolatedError('isolated_bridge_failed', e instanceof Error ? e.message : String(e));
  }

  return {
    launch: {
      spec: {
        space: i.space,
        workspace: i.space,
        agentType: i.agentType,
        dummyHome: i.dummyHome,
        roProjects: i.roProjects,
        proxySock: bridge.proxySock,
        hubSock: bridge.hubSock,
      },
      hubPort: i.hubPort,
      forwarderPath: isolatedForwarderPath(),
      ...(i.preserveSession ? { preserveSession: true } : {}),
    },
    bridge,
  };
}
