import { existsSync, readFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import { fileURLToPath } from 'url';
import { ISOLATED_ADAPTERS, type IsolationNetwork } from '@tierwyn/shared';
import { bwrapAvailable, bwrapNetAvailable } from './bwrap.js';
import type { HubPathRule } from './netBridge.js';

function hostFromUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    const host = new URL(raw).hostname;
    return host || undefined;
  } catch {
    return undefined;
  }
}

function piModelHosts(model: string | undefined): string[] {
  if (!model || !model.includes('/')) return [];
  const provider = model.split('/')[0]!;
  try {
    const raw = readFileSync(join(homedir(), '.pi/agent/models.json'), 'utf8');
    const json = JSON.parse(raw) as { providers?: Record<string, { baseUrl?: string }> };
    const host = hostFromUrl(json.providers?.[provider]?.baseUrl);
    return host ? [host] : [];
  } catch {
    return [];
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

/** The agent's model hosts plus the operator's allowed sites, under `network`. */
export function networkEgress(
  network: IsolationNetwork,
  agentType: string,
  model: string | undefined,
  childEnv?: NodeJS.ProcessEnv,
): { network: IsolationNetwork; modelHosts: string[] } {
  const spec = ISOLATED_ADAPTERS[agentType];
  const hosts = new Set<string>(spec?.egressHosts ?? []);
  if (spec?.baseUrlEnv) {
    const extra = hostFromUrl(childEnv?.[spec.baseUrlEnv]);
    if (extra) hosts.add(extra);
  }
  if (spec?.egressFromModel) {
    for (const h of piModelHosts(model)) hosts.add(h);
  }
  // Operator-listed sites get the model-host treatment: public address, port 443, even with Public off.
  for (const h of network.allowHosts ?? []) hosts.add(h);
  return { network, modelHosts: [...hosts] };
}

/** Hub routes an agent in a controlled-network Custom project may call. Bearer checks still apply. */
export function projectHubPathAllow(
  projectId: string,
  conversationId: string,
  pluginCalls: boolean,
  opts?: { remote?: boolean },
): HubPathRule[] {
  const rules: HubPathRule[] = [
    { prefix: '/agent/help/', methods: ['GET'] },
    { prefix: '/agent/schedule-help', methods: ['GET'], exact: true },
    { prefix: '/agent/mesh/peers', methods: ['GET'], exact: true },
    { prefix: '/agent/search', methods: ['GET'], exact: true },
    { prefix: '/agent/usage', methods: ['GET'] },
    // Plugins run on the hub, so with Internet off a call is blocked unless the operator opts in. Listing and help stay.
    { prefix: '/agent/plugins', methods: pluginCalls ? ['GET', 'POST'] : ['GET'] },
    { prefix: '/agent/memory', methods: ['GET', 'POST'] },
    { prefix: '/agent/conversations/', methods: ['GET'] },
    { prefix: '/spawn', methods: ['GET', 'POST'] },
    { prefix: `/projects/${projectId}/schedules/agent`, methods: ['POST'], exact: true },
    { prefix: `/conversations/${conversationId}/timers/agent`, methods: ['POST'], exact: true },
    { prefix: '/tasks/agent', methods: ['GET', 'POST', 'PATCH'] },
    { prefix: `/conversations/${conversationId}/tasks/agent`, methods: ['GET', 'POST', 'PATCH'] },
    { prefix: '/agent/work-requests/', methods: ['POST'] },
  ];
  if (opts?.remote && pluginCalls) {
    rules.push(
      { prefix: '/agent/artifacts/deliver', methods: ['POST'], exact: true },
      { prefix: '/agent/mcp/', methods: ['GET', 'POST', 'DELETE'] },
    );
  }
  return rules;
}
