import type { HubPathRule, NetBridge, NetBridgeDeps } from '../sandbox/netBridge.js';
import { startNetBridge, superBridgeRunRoot, sweepStaleBridgeDirs, SUPER_SANDBOX_PROXY_PORT } from '../sandbox/netBridge.js';

export type { HubPathRule };
export type SuperBridge = NetBridge;
export type SuperBridgeDeps = NetBridgeDeps;
export { superBridgeRunRoot, sweepStaleBridgeDirs, SUPER_SANDBOX_PROXY_PORT };

/** Exactly today's resolveHubPath behaviour, including `/agent/usage` exact-or-`/agent/usage/` prefix. */
export const SUPER_HUB_PATH_ALLOW: readonly HubPathRule[] = [
  { prefix: '/agent/super/', methods: ['GET', 'POST'] },
  { prefix: '/agent/usage', methods: ['GET'] },
  { prefix: '/agent/help/', methods: ['GET'] },
];

export async function startSuperBridge(
  i: { sessionId: string; runRoot: string; hubPort: number; allowHosts: string[] },
  deps: SuperBridgeDeps = {},
): Promise<SuperBridge> {
  return startNetBridge({
    sessionId: i.sessionId,
    runRoot: i.runRoot,
    hubPort: i.hubPort,
    egress: { hosts: i.allowHosts },
    hubPathAllow: SUPER_HUB_PATH_ALLOW,
  }, deps);
}
