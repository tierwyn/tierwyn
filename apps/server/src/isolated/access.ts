import { createHash } from 'crypto';
import { readFileSync, realpathSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import type { Database } from 'better-sqlite3';
import {
  DEFAULT_SUPER_MASKS,
  FALLBACK_CAPABILITY_PROFILE_ID,
  ISOLATED_ADAPTERS,
  isolatedAgentAllowed,
  SUPER_ALWAYS_MASKS,
  type IsolationNetwork,
  type LocalRule,
  type Project,
  type ResolvedCapabilityProfile,
  type SpawnTemplate,
} from '@tierwyn/shared';
import type { HubPathRule } from '../sandbox/netBridge.js';
import type { BridgeEgress } from '../sandbox/netPolicy.js';
import { collectRoProjects } from '../sandbox/isolatedLaunch.js';
import { getConversation } from '../repositories/conversations.js';
import { getProject } from '../repositories/projects.js';
import { isolatedSpaceDir, listGrants } from '../repositories/isolated.js';
import { resolveConversationProfile } from '../repositories/capabilityProfiles.js';
import { getGeneralSettings, getTemplate } from '../repositories/settings.js';
import { catalogue } from '../catalogue.js';
import type { TokenCapability } from '../spawn/tokens.js';
import { pluginRosterLines, type AgentPlugins } from '../spawn/preamble.js';

const WEB_PLUGINS = new Set([
  'firecrawl',
  'gemini-image',
  'gemini-video',
  'gemini-music',
  'gemini-podcast',
  'gemini-audiobook',
]);

export function isolationFingerprint(
  db: Database,
  projectId: string,
  capabilityProfile?: string | null,
): string {
  const p = getProject(db, projectId);
  const grants = listGrants(db, projectId).map((g) => g.targetProjectId).sort();
  return createHash('sha256')
    .update(JSON.stringify({
      isolation: p?.isolation ?? null,
      grants,
      profile: capabilityProfile ?? null,
    }))
    .digest('hex');
}

export function templateIsolatable(
  template: SpawnTemplate,
  resolveAgentType: (profileId: string) => string | undefined = (id) => catalogue.getProfile(id)?.agentType,
): { ok: boolean; reason?: string } {
  for (const role of template.roles) {
    const agentType = resolveAgentType(role.profileId) ?? role.profileId.split(':')[0];
    if (!isolatedAgentAllowed(agentType)) {
      return { ok: false, reason: `role "${role.role}" is not isolatable` };
    }
  }
  return { ok: true };
}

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

export function assistantEgress(
  project: Project,
  agentType: string,
  model: string | undefined,
  childEnv?: NodeJS.ProcessEnv,
): BridgeEgress {
  const network: IsolationNetwork = project.isolation?.network
    ?? { public: false, private: false, localRules: [] };
  return networkEgress(network, agentType, model, childEnv);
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

export function hubPathAllowFor(
  caps: ReadonlySet<TokenCapability>,
  profile: ResolvedCapabilityProfile | null,
): HubPathRule[] {
  const rules: HubPathRule[] = [
    { prefix: '/agent/help/', methods: ['GET'] },
  ];
  const plugins = profile?.plugins;
  const hasPlugins = plugins === '*' || (Array.isArray(plugins) && plugins.length > 0);
  if (hasPlugins) {
    rules.push({ prefix: '/agent/plugins/', methods: ['GET', 'POST'] });
  }
  if (profile?.usage) {
    rules.push({ prefix: '/agent/usage', methods: ['GET'] });
  }
  if (caps.has('memory')) {
    rules.push({ prefix: '/agent/memory', methods: ['GET', 'POST'] });
    rules.push({ prefix: '/agent/search', methods: ['GET'] });
  }
  if (caps.has('spawn')) {
    rules.push({ prefix: '/spawn', methods: ['POST'], exact: true });
    rules.push({ prefix: '/spawn/', methods: ['GET', 'POST'] });
  }
  return rules;
}

/** Hub routes an agent in a controlled-network Custom project may call. Bearer checks still apply. */
export function projectHubPathAllow(projectId: string, conversationId: string, pluginCalls: boolean): HubPathRule[] {
  return [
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
}

export interface SandboxAccess {
  files: { mode: 'rw' | 'ro' | 'hidden'; label: string; path?: string; maskedCount?: number }[];
  network: {
    modelHosts: string[];
    public: boolean;
    private: boolean;
    localRules: LocalRule[];
    allowHosts: string[];
    alwaysBlocked: string[];
  };
  tierwyn: {
    profileId: string;
    plugins: string[];
    webPlugins: string[];
    memory: boolean;
    delegation: { templateName: string; profiles: string[] } | null;
  };
  liveDiffers: boolean;
}

export function describeSandboxAccess(
  db: Database,
  conversationId: string,
  deps?: { dataDir?: string; liveIsolationFp?: string; agentType?: string; model?: string },
): SandboxAccess | null {
  const conv = getConversation(db, conversationId);
  if (!conv) return null;
  const project = getProject(db, conv.projectId);
  if (!project || project.kind !== 'isolated') return null;
  const dataDir = deps?.dataDir ?? '';
  const space = dataDir ? isolatedSpaceDir(dataDir, project.id) : project.rootPath;
  const masks = [...(project.isolation?.masks ?? []), ...SUPER_ALWAYS_MASKS, ...DEFAULT_SUPER_MASKS];
  const grantProjects = listGrants(db, project.id)
    .map((g) => getProject(db, g.targetProjectId))
    .filter((p): p is Project => !!p && p.kind !== 'isolated' && !p.system);
  const ro = dataDir
    ? collectRoProjects(dataDir, grantProjects.map((p) => ({ rootPath: p.rootPath, name: p.name })), masks)
    : grantProjects.map((p) => ({ root: p.rootPath, maskedFiles: [] as string[], maskedDirs: [] as string[] }));
  const roByRoot = new Map(ro.map((r) => [r.root, r]));
  const files: SandboxAccess['files'] = [
    { mode: 'rw', label: 'its folder', path: space },
    ...grantProjects.flatMap((p) => {
      let key: string;
      try {
        key = realpathSync(p.rootPath);
      } catch {
        return [];
      }
      const hit = roByRoot.get(key);
      if (dataDir && !hit) return [];
      return [{
        mode: 'ro' as const,
        label: p.name,
        path: hit?.root ?? p.rootPath,
        maskedCount: hit ? hit.maskedFiles.length + hit.maskedDirs.length : 0,
      }];
    }),
    { mode: 'hidden', label: 'everything else' },
  ];
  const agentType = deps?.agentType ?? 'pi';
  const egress = assistantEgress(project, agentType, deps?.model, process.env);
  const cap = resolveConversationProfile(
    db,
    conv.capabilityProfile ?? project.isolation?.defaultProfileId ?? FALLBACK_CAPABILITY_PROFILE_ID,
  );
  const plugins = cap.plugins === '*' ? ['*'] : [...cap.plugins];
  const template = conv.templateName ? getTemplate(db, conv.templateName) : undefined;
  const fp = isolationFingerprint(db, project.id, conv.capabilityProfile);
  return {
    files,
    network: {
      modelHosts: 'modelHosts' in egress ? egress.modelHosts : [],
      public: project.isolation?.network.public === true,
      private: project.isolation?.network.private === true,
      localRules: project.isolation?.network.localRules ?? [],
      allowHosts: project.isolation?.network.allowHosts ?? [],
      alwaysBlocked: ['loopback', 'link-local', 'cloud metadata', 'this computer'],
    },
    tierwyn: {
      profileId: cap.id || conv.capabilityProfile || FALLBACK_CAPABILITY_PROFILE_ID,
      plugins,
      webPlugins: plugins.filter((p) => WEB_PLUGINS.has(p)),
      memory: cap.memory !== false && getGeneralSettings(db).memories === true,
      delegation: template
        ? { templateName: template.name, profiles: template.roles.map((r) => r.profileId) }
        : null,
    },
    liveDiffers: !!(deps?.liveIsolationFp && deps.liveIsolationFp !== fp),
  };
}

export function buildIsolatedStub(args: {
  token: string;
  port: number;
  plugins?: AgentPlugins;
  usage?: boolean;
  memoryEnabled?: boolean;
  spawn?: boolean;
  access?: SandboxAccess | null;
}): string {
  const { token, port, plugins, usage = false, memoryEnabled, spawn, access } = args;
  const lines = [
    '## Assistant',
    `**New Bearer — every earlier token is dead, use only this one:** \`${token}\``,
    'This conversation cannot schedule jobs, message peers, or manage Global Tasks.',
    `Syntax: \`GET http://127.0.0.1:${port}/agent/help/<topic>\`.`,
  ];
  if (spawn) {
    lines.push(
      `Spawn: POST http://127.0.0.1:${port}/spawn/raw (file body) or /spawn (one-liner JSON). Message child: POST http://127.0.0.1:${port}/spawn/<childId>/message.`,
    );
  }
  lines.push(...pluginRosterLines(port, plugins, 'stub', usage));
  if (memoryEnabled) {
    lines.push(
      `Project memories: GET http://127.0.0.1:${port}/agent/memory?q=<words> · POST same path {"kind":"gotcha|decision|fact","text":"..."} (same Bearer).`,
      `History search: GET http://127.0.0.1:${port}/agent/search?q=<words> (this project only; same Bearer).`,
    );
  }
  if (access) lines.push(renderSandboxPreamble(access));
  return lines.join('\n');
}

export function renderSandboxPreamble(a: SandboxAccess): string {
  const fileLines = a.files.map((f) => {
    const hide = f.maskedCount ? ` (${f.maskedCount} hidden by masks)` : '';
    const path = f.path ? ` \`${f.path}\`` : '';
    return `- ${f.mode} ${f.label}${path}${hide}`;
  });
  const netLines = [
    `- always reachable (model hosts and allowed sites): ${a.network.modelHosts.join(', ') || '(none listed)'}`,
    `- public internet: ${a.network.public ? 'on (ports 80/443)' : 'off'}`,
    `- local network: ${a.network.private ? `on (${a.network.localRules.length} rule(s))` : 'off'}`,
    `- always blocked: ${a.network.alwaysBlocked.join(', ')}`,
  ];
  const tools = a.tierwyn.plugins.length ? a.tierwyn.plugins.join(', ') : '(none)';
  const deleg = a.tierwyn.delegation
    ? `${a.tierwyn.delegation.templateName} (${a.tierwyn.delegation.profiles.join(', ')})`
    : 'none';
  return [
    '## Your sandbox',
    'You run inside a sealed folder. You cannot see the operator\'s home, other projects, or agent history unless listed below.',
    '### Files',
    ...fileLines,
    '### Network',
    ...netLines,
    '### Tierwyn',
    `- tools: ${tools}`,
    `- memory: ${a.tierwyn.memory ? 'own project only' : 'off'}`,
    `- delegation: ${deleg}`,
    '- schedules, mesh, Global Tasks, MCP: not available',
  ].join('\n');
}
