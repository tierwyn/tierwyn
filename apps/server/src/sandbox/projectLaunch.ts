import { isolatedAgentAllowed, ISOLATED_ADAPTERS, type IsolationNetwork } from '@tierwyn/shared';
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

/** Bridge for a controlled-network Custom project. Throws (fail closed) when it cannot be enforced. */
export async function prepareProjectNet(
  i: ProjectNetInput,
  deps: { ready?: typeof isolatedSandboxReady; startBridge?: typeof startNetBridge } = {},
): Promise<{ net: SandboxNetLaunch; bridge: NetBridge }> {
  if (!i.network.public && !isolatedAgentAllowed(i.agentType)) {
    const supported = Object.values(ISOLATED_ADAPTERS).map((a) => a.label).join(', ');
    throw new Error(
      `Custom sandbox cannot start: with Internet off only ${supported} can run. Turn Internet on for this project or pick one of them.`,
    );
  }
  const ready = (deps.ready ?? isolatedSandboxReady)();
  if (!ready.ok) throw new Error(`Custom sandbox cannot start: controlled network unavailable (${ready.reason}).`);
  // The child's real env, so a base URL set in Settings → Agents counts as a model host.
  const egress = networkEgress(i.network, i.agentType, i.model, buildChildEnv(undefined, undefined, i.agentType));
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
