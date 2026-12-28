import { describe, it, expect, vi } from 'vitest';
import { projectHubPathAllow } from '../isolated/access.js';
import { resolveHubPath } from './netBridge.js';
import { prepareProjectNet } from './projectLaunch.js';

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
  it('refuses Internet off for an unsupported agent and a host without netns', async () => {
    const startBridge = vi.fn();
    await expect(prepareProjectNet({ ...input, agentType: 'hermes' }, { startBridge })).rejects.toThrow('Internet off');
    await expect(
      prepareProjectNet(input, { ready: () => ({ ok: false, reason: 'no bwrap' }) as never, startBridge }),
    ).rejects.toThrow('no bwrap');
    expect(startBridge).not.toHaveBeenCalled();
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
