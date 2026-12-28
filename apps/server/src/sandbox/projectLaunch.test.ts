import { describe, it, expect, vi } from 'vitest';
import { networkEgress, projectHubPathAllow } from '../isolated/access.js';
import { resolveHubPath } from './netBridge.js';
import { prepareProjectNet, projectNetworkEgress } from './projectLaunch.js';

const input = {
  network: { public: false, private: false, localRules: [] },
  projectId: 'p1',
  conversationId: 'c1',
  sessionId: 's1',
  agentType: 'claude-code',
  model: undefined,
  hubPort: 8787,
};

describe('projectHubPathAllow', () => {
  const rules = projectHubPathAllow('p1', 'c1', true);
  const ok = (method: string, url: string) => resolveHubPath(url, method, rules) !== undefined;

  it('allows what the preamble advertises for this project and chat only', () => {
    expect(ok('POST', '/spawn/raw')).toBe(true);
    expect(ok('GET', '/agent/memory?q=x')).toBe(true);
    expect(ok('POST', '/projects/p1/schedules/agent')).toBe(true);
    expect(ok('POST', '/conversations/c1/timers/agent')).toBe(true);
    expect(ok('POST', '/projects/p2/schedules/agent')).toBe(false);
    expect(ok('POST', '/conversations/c2/timers/agent')).toBe(false);
    expect(ok('GET', '/projects')).toBe(false);
    expect(ok('GET', '/agent/super/atlas')).toBe(false);
    expect(ok('POST', '/agent/plugins/firecrawl/capabilities/web.scrape')).toBe(true);
  });

  it('refuses every plugin call when Internet is off, but keeps listing and help', () => {
    const off = projectHubPathAllow('p1', 'c1', false);
    const allowed = (method: string, url: string) => resolveHubPath(url, method, off) !== undefined;
    for (const id of ['firecrawl', '%66irecrawl', 'gemini-image', 'local-tool']) {
      expect(allowed('POST', `/agent/plugins/${id}/capabilities/run`)).toBe(false);
    }
    expect(allowed('GET', '/agent/plugins')).toBe(true);
    expect(allowed('GET', '/agent/plugins/local-tool/help')).toBe(true);
  });
});

describe('prepareProjectNet fails closed', () => {
  it('refuses openclaw under controlled network (both Internet off and Internet on) and a host without netns', async () => {
    const startBridge = vi.fn();
    const ready = () => ({ ok: true }) as never;
    await expect(prepareProjectNet({ ...input, agentType: 'openclaw' }, { ready, startBridge })).rejects.toThrow('OpenClaw');
    await expect(
      prepareProjectNet(
        { ...input, agentType: 'openclaw', network: { ...input.network, public: true } },
        { ready, startBridge },
      ),
    ).rejects.toThrow('OpenClaw');
    await expect(
      prepareProjectNet(input, { ready: () => ({ ok: false, reason: 'no bwrap' }) as never, startBridge }),
    ).rejects.toThrow('no bwrap');
    expect(startBridge).not.toHaveBeenCalled();
  });

  it('refuses Internet off for unlisted agents (hermes, grok-build) until Allowed sites are set', async () => {
    const startBridge = vi.fn(async () => ({ proxySock: 'p', hubSock: 'h', close: async () => {} }));
    const deps = { ready: () => ({ ok: true }) as never, startBridge: startBridge as never };
    for (const agentType of ['hermes', 'grok-build']) {
      await expect(prepareProjectNet({ ...input, agentType, model: 'zai:glm-5.3' }, deps)).rejects.toThrow('Allowed sites');
    }
    expect(startBridge).not.toHaveBeenCalled();
    await prepareProjectNet(
      { ...input, agentType: 'hermes', network: { ...input.network, allowHosts: ['api.z.ai'] } },
      deps,
    );
    expect(startBridge).toHaveBeenCalledTimes(1);
  });

  it('refuses Internet off when no model host or Allowed site is known', async () => {
    const startBridge = vi.fn(async () => ({ proxySock: 'p', hubSock: 'h', close: async () => {} }));
    const deps = { ready: () => ({ ok: true }) as never, startBridge: startBridge as never };
    const pi = { ...input, agentType: 'pi', model: 'no-such-provider/x' };
    await expect(prepareProjectNet(pi, deps)).rejects.toThrow('Allowed sites');
    expect(startBridge).not.toHaveBeenCalled();
    await prepareProjectNet({ ...pi, network: { ...pi.network, allowHosts: ['api.example.com'] } }, deps);
    expect(startBridge).toHaveBeenCalledTimes(1);
  });

  it('starts listed Phase 2b agents under Internet off with their project-only hosts', async () => {
    const calls: Array<Parameters<typeof import('./netBridge.js').startNetBridge>[0]> = [];
    const startBridge = vi.fn(async (opts: Parameters<typeof import('./netBridge.js').startNetBridge>[0]) => {
      calls.push(opts);
      return { proxySock: 'p', hubSock: 'h', close: async () => {} };
    });
    const deps = { ready: () => ({ ok: true }) as never, startBridge: startBridge as never };

    for (const agentType of ['kiro', 'kimi', 'qwen', 'kilocode', 'opencode', 'copilot']) {
      await prepareProjectNet({ ...input, agentType, model: agentType === 'kimi' ? 'zai-coding-plan/glm-5.3' : undefined }, deps);
    }
    expect(calls).toHaveLength(6);
    const hostsAt = (i: number) => ('modelHosts' in calls[i]!.egress ? calls[i]!.egress.modelHosts : []);
    expect(hostsAt(0)).toContain('runtime.us-east-1.kiro.dev');
    expect(hostsAt(1)).toEqual(expect.arrayContaining(['api.kimi.com', 'api.z.ai']));
    expect(hostsAt(2)).toContain('api.qwen.ai');
    expect(hostsAt(3)).toContain('api.kilo.ai');
    expect(hostsAt(4)).toContain('opencode.ai');
    expect(hostsAt(5)).toEqual(expect.arrayContaining(['api.githubcopilot.com', 'api.github.com']));
    expect(hostsAt(5)).not.toContain('github.com');
  });

  it('projectNetworkEgress reads baseUrlEnv and PROVIDER_HOSTS without affecting Assistant networkEgress', () => {
    const net = { public: false, private: false, localRules: [] };
    const kimi = projectNetworkEgress(net, 'kimi', 'zai-coding-plan/glm-5.3', {
      KIMI_CODE_BASE_URL: 'https://kimi-proxy.example.com/v1',
      KIMI_CODE_OAUTH_HOST: 'oauth.example.com',
    });
    expect(kimi.modelHosts).toEqual(
      expect.arrayContaining(['api.kimi.com', 'kimi-proxy.example.com', 'oauth.example.com', 'api.z.ai']),
    );
    const qwen = projectNetworkEgress(net, 'qwen', 'glm-5.3', { OPENAI_BASE_URL: 'https://api.z.ai/v1' });
    expect(qwen.modelHosts).toEqual(expect.arrayContaining(['api.qwen.ai', 'api.z.ai']));
    // Assistants use networkEgress directly, which stays unaware of PROJECT_MODEL_HOSTS.
    expect(networkEgress(net, 'kimi', 'zai-coding-plan/glm-5.3', {}).modelHosts).toEqual([]);
    expect(networkEgress(net, 'copilot', undefined, {}).modelHosts).toEqual([]);
  });

  it('allows plugin POST only with Internet on or hubPlugins opt-in; GET always', async () => {
    const calls: Array<Parameters<typeof import('./netBridge.js').startNetBridge>[0]> = [];
    const startBridge = vi.fn(async (opts: Parameters<typeof import('./netBridge.js').startNetBridge>[0]) => {
      calls.push(opts);
      return { proxySock: 'p', hubSock: 'h', close: async () => {} };
    });
    const deps = { ready: () => ({ ok: true }) as never, startBridge: startBridge as never };

    await prepareProjectNet(input, deps);
    await prepareProjectNet({ ...input, hubPlugins: true }, deps);
    await prepareProjectNet({ ...input, network: { ...input.network, public: true } }, deps);

    const canPost = (idx: number) =>
      resolveHubPath('/agent/plugins/firecrawl/capabilities/web.scrape', 'POST', calls[idx]!.hubPathAllow) !== undefined;
    const canGet = (idx: number) =>
      resolveHubPath('/agent/plugins', 'GET', calls[idx]!.hubPathAllow) !== undefined;

    expect(canPost(0)).toBe(false);
    expect(canGet(0)).toBe(true);
    expect(canPost(1)).toBe(true);
    expect(canGet(1)).toBe(true);
    expect(canPost(2)).toBe(true);
    expect(canGet(2)).toBe(true);
  });
});
