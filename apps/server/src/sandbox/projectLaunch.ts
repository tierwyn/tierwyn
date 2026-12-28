import {
  hostFromBaseUrlEnv,
  PROJECT_CONTROLLED_NET_UNSUPPORTED,
  PROJECT_MODEL_HOSTS,
  providerHostForModel,
  type IsolationNetwork,
} from '@tierwyn/shared';
import { buildChildEnv } from '../childEnv.js';
import { networkEgress, projectHubPathAllow } from '../isolated/access.js';
import type { SandboxNetLaunch } from './bwrap.js';
import { isolatedForwarderPath, isolatedSandboxReady } from './isolatedLaunch.js';
import { isolatedBridgeRunRoot, startNetBridge, type NetBridge } from './netBridge.js';

export interface ProjectNetInput {
  network: IsolationNetwork;
  /** Operator opt-in: allow hub plugin calls even when Internet is off. */
  hubPlugins?: boolean;
  projectId: string;
  conversationId: string;
  sessionId: string;
  agentType: string;
  model: string | undefined;
  hubPort: number;
}

/**
 * Model hosts + operator Allowed sites for a controlled-network Custom project.
 * Starts from `networkEgress` (leaving `ISOLATED_ADAPTERS` untouched for Assistants)
 * and merges project-only hosts from `PROJECT_MODEL_HOSTS` and `PROVIDER_HOSTS`.
 */
export function projectNetworkEgress(
  network: IsolationNetwork,
  agentType: string | undefined,
  model: string | undefined,
  childEnv?: NodeJS.ProcessEnv,
): { network: IsolationNetwork; modelHosts: string[] } {
  const base = networkEgress(network, agentType ?? '', model, childEnv);
  if (!agentType) return base;
  const spec = Object.hasOwn(PROJECT_MODEL_HOSTS, agentType) ? PROJECT_MODEL_HOSTS[agentType] : undefined;
  if (!spec) return base;
  const hosts = new Set<string>(base.modelHosts);
  for (const h of spec.hosts) hosts.add(h);
  for (const envKey of spec.baseUrlEnv ?? []) {
    const extra = hostFromBaseUrlEnv(childEnv?.[envKey]);
    if (extra) hosts.add(extra);
  }
  const providerHost = providerHostForModel(model);
  if (providerHost) hosts.add(providerHost);
  return { network, modelHosts: [...hosts] };
}

/** Bridge for a controlled-network Custom project. Throws (fail closed) when it cannot be enforced. */
export async function prepareProjectNet(
  i: ProjectNetInput,
  deps: { ready?: typeof isolatedSandboxReady; startBridge?: typeof startNetBridge } = {},
): Promise<{ net: SandboxNetLaunch; bridge: NetBridge }> {
  if (Object.hasOwn(PROJECT_CONTROLLED_NET_UNSUPPORTED, i.agentType)) {
    throw new Error(`Custom sandbox cannot start: ${PROJECT_CONTROLLED_NET_UNSUPPORTED[i.agentType]}`);
  }
  const ready = (deps.ready ?? isolatedSandboxReady)();
  if (!ready.ok) throw new Error(`Custom sandbox cannot start: controlled network unavailable (${ready.reason}).`);
  // The child's real env, so a base URL set in Settings → Agents counts as a model host.
  const egress = projectNetworkEgress(i.network, i.agentType, i.model, buildChildEnv(undefined, undefined, i.agentType));
  if (!i.network.public && egress.modelHosts.length === 0) {
    throw new Error(
      'Custom sandbox cannot start: with Internet off no model provider host is known for this agent. Add the provider under Allowed sites.',
    );
  }
  const bridge = await (deps.startBridge ?? startNetBridge)({
    sessionId: i.sessionId,
    runRoot: isolatedBridgeRunRoot(),
    hubPort: i.hubPort,
    egress,
    hubPathAllow: projectHubPathAllow(i.projectId, i.conversationId, i.network.public || i.hubPlugins === true),
  });
  return {
    net: {
      proxySock: bridge.proxySock,
      hubSock: bridge.hubSock,
      hubPort: i.hubPort,
      forwarderPath: isolatedForwarderPath(),
    },
    bridge,
  };
}
