import { describe, it, expect } from 'vitest';
import {
  isSandboxSetting,
  isProjectSandboxSetting,
  isSandboxPath,
  lookupSandboxDefault,
  resolveSandbox,
  sandboxChain,
  isAgentSandboxCapable,
  unionSandboxPaths,
  monotonicChildSandbox,
  sanitiseProjectSandboxConfig,
  defaultProjectSandboxConfig,
  addsWholeLanRule,
  addsPluginBypass,
  COMMON_SECRET_MASKS,
  PROJECT_MODEL_HOSTS,
  PROVIDER_HOSTS,
  PROJECT_CONTROLLED_NET_UNSUPPORTED,
  providerHostForModel,
  hostFromBaseUrlEnv,
  type SandboxDefaultRow,
  type SandboxResolveInput,
} from './sandbox.js';
import { checkMaskLimits, ISOLATED_ADAPTERS, normaliseAllowHost } from './isolation.js';

const rows = (...r: SandboxDefaultRow[]) => r;

function input(partial: Partial<SandboxResolveInput> & Pick<SandboxResolveInput, 'hostId' | 'agentType'>): SandboxResolveInput {
  return {
    ...partial,
    settings: partial.settings ?? { global: false, defaults: [] },
  };
}

describe('isSandboxSetting', () => {
  it('rejects bogus values', () => {
    expect(isSandboxSetting('bogus')).toBe(false);
    expect(isSandboxSetting('on')).toBe(true);
    expect(isSandboxSetting('off')).toBe(true);
  });
});

describe('isSandboxPath', () => {
  it('accepts an absolute path with ro or rw', () => {
    expect(isSandboxPath({ path: '/opt/models', mode: 'ro' })).toBe(true);
    expect(isSandboxPath({ path: '/data/cache', mode: 'rw' })).toBe(true);
  });

  it('rejects a relative path', () => {
    expect(isSandboxPath({ path: 'opt/models', mode: 'ro' })).toBe(false);
  });

  it('rejects .. segments', () => {
    expect(isSandboxPath({ path: '/opt/../etc', mode: 'ro' })).toBe(false);
    expect(isSandboxPath({ path: '/../etc', mode: 'rw' })).toBe(false);
  });

  it('rejects NUL and newline bytes', () => {
    expect(isSandboxPath({ path: '/opt/mod\0els', mode: 'ro' })).toBe(false);
    expect(isSandboxPath({ path: '/opt/mod\nels', mode: 'ro' })).toBe(false);
    expect(isSandboxPath({ path: '/opt/mod\rels', mode: 'rw' })).toBe(false);
  });

  it('rejects paths longer than 512 and invalid mode', () => {
    expect(isSandboxPath({ path: `/${'a'.repeat(512)}`, mode: 'ro' })).toBe(false);
    expect(isSandboxPath({ path: '/opt/models', mode: 'xx' })).toBe(false);
  });
});

describe('lookupSandboxDefault (Q1: exact → agent-wide → host-wide)', () => {
  const table: SandboxDefaultRow[] = rows(
    { hostId: 'h1', agentType: 'opencode', setting: 'on' },
    { hostId: '*', agentType: 'opencode', setting: 'off' },
    { hostId: 'h1', agentType: '*', setting: 'off' },
    { hostId: '*', agentType: '*', setting: 'on' },
  );

  it('exact (host, agent) wins over wildcards', () => {
    expect(lookupSandboxDefault(table, 'h1', 'opencode')).toEqual({ setting: 'on', source: 'host-agent' });
  });

  it('agent-wide (*, agent) beats host-wide (host, *)', () => {
    expect(lookupSandboxDefault(table, 'h2', 'opencode')).toEqual({ setting: 'off', source: 'agent' });
  });

  it('host-wide (host, *) when no agent-wide row', () => {
    expect(lookupSandboxDefault(table, 'h1', 'claude-code')).toEqual({ setting: 'off', source: 'host' });
  });

  it('ignores (*, *) — global is the catch-all', () => {
    expect(lookupSandboxDefault(table, 'h9', 'claude-code')).toBeNull();
  });

  it('returns null on empty rows', () => {
    expect(lookupSandboxDefault([], 'hub', 'claude-code')).toBeNull();
  });
});

describe('resolveSandbox tiers', () => {
  it('conversation overrides project, defaults, and global', () => {
    expect(resolveSandbox(input({
      conv: 'off',
      project: 'on',
      hostId: 'hub',
      agentType: 'claude-code',
      settings: { global: true, defaults: [{ hostId: '*', agentType: 'claude-code', setting: 'on' }] },
    }))).toMatchObject({ on: false, source: 'conversation', wanted: false });
  });

  it('project when conversation unset', () => {
    expect(resolveSandbox(input({
      conv: null,
      project: 'on',
      hostId: 'hub',
      agentType: 'claude-code',
      settings: { global: false, defaults: [] },
    }))).toMatchObject({ on: true, source: 'project', wanted: true });
  });

  it('host-agent default when conv and project unset', () => {
    expect(resolveSandbox(input({
      hostId: 'h1',
      agentType: 'opencode',
      settings: {
        global: false,
        defaults: [{ hostId: 'h1', agentType: 'opencode', setting: 'on' }],
      },
    }))).toMatchObject({ on: true, source: 'host-agent', wanted: true });
  });

  it('agent-wide default when no exact pair', () => {
    expect(resolveSandbox(input({
      hostId: 'h1',
      agentType: 'opencode',
      settings: {
        global: false,
        defaults: [{ hostId: '*', agentType: 'opencode', setting: 'on' }],
      },
    }))).toMatchObject({ on: true, source: 'agent', wanted: true });
  });

  it('host-wide default when no agent-wide row', () => {
    expect(resolveSandbox(input({
      hostId: 'h1',
      agentType: 'claude-code',
      settings: {
        global: true,
        defaults: [{ hostId: 'h1', agentType: '*', setting: 'off' }],
      },
    }))).toMatchObject({ on: false, source: 'host', wanted: false });
  });

  it('global when both unset and no default rows', () => {
    expect(resolveSandbox(input({
      conv: undefined,
      project: null,
      hostId: 'hub',
      agentType: 'claude-code',
      settings: { global: true, defaults: [] },
    }))).toMatchObject({ on: true, source: 'global', wanted: true });
  });
});

describe('resolveSandbox node floor (Q2)', () => {
  it('forced require → source node, on true, wanted preserves 4-tier', () => {
    expect(resolveSandbox(input({
      conv: 'off',
      hostId: 'h1',
      agentType: 'claude-code',
      settings: { global: false, defaults: [] },
      capable: { ok: true, forced: true },
    }))).toEqual({ on: true, source: 'node', wanted: false });
  });

  it('inherited on + incapable → soft off (unavailable)', () => {
    expect(resolveSandbox(input({
      hostId: 'h1',
      agentType: 'opencode',
      settings: { global: true, defaults: [] },
      capable: { ok: false, reason: 'bubblewrap unavailable on host' },
    }))).toEqual({
      on: false,
      source: 'unavailable',
      reason: 'bubblewrap unavailable on host',
      wanted: true,
    });
  });

  it('explicit conversation on + incapable → still on (hard fail downstream)', () => {
    expect(resolveSandbox(input({
      conv: 'on',
      hostId: 'hub',
      agentType: 'claude-code',
      settings: { global: false, defaults: [] },
      capable: { ok: false, reason: 'bubblewrap unavailable on hub' },
    }))).toMatchObject({ on: true, source: 'conversation', wanted: true });
  });

  it('explicit project on + incapable → still on', () => {
    expect(resolveSandbox(input({
      project: 'on',
      hostId: 'hub',
      agentType: 'claude-code',
      settings: { global: false, defaults: [] },
      capable: { ok: false, reason: 'no sandbox profile' },
    }))).toMatchObject({ on: true, source: 'project', wanted: true });
  });

  it('unknown capable (null) does not soft-fallback', () => {
    expect(resolveSandbox(input({
      hostId: 'h1',
      agentType: 'claude-code',
      settings: { global: true, defaults: [] },
      capable: null,
    }))).toMatchObject({ on: true, source: 'global', wanted: true });
  });

  it('grok-bot is never sandboxed', () => {
    expect(resolveSandbox(input({
      conv: 'on',
      hostId: 'hub',
      agentType: 'grok-bot',
      settings: { global: true, defaults: [] },
    }))).toEqual({
      on: false,
      source: 'unavailable',
      reason: 'never sandboxed',
      wanted: false,
    });
  });
});

describe('isAgentSandboxCapable', () => {
  it('hub: profile + bwrap → ok', () => {
    expect(isAgentSandboxCapable('claude-code', { hasProfile: true, available: true, remote: false }))
      .toEqual({ ok: true });
  });

  it('hub: no bwrap → not ok', () => {
    expect(isAgentSandboxCapable('claude-code', { hasProfile: true, available: false, remote: false }))
      .toMatchObject({ ok: false });
  });

  it('hub: unknown availability → null', () => {
    expect(isAgentSandboxCapable('claude-code', { hasProfile: true, remote: false })).toBeNull();
  });

  it('no profile → not ok', () => {
    expect(isAgentSandboxCapable('copilot', { hasProfile: false, available: true, remote: false }))
      .toMatchObject({ ok: false });
  });

  it('remote require → forced', () => {
    expect(isAgentSandboxCapable('claude-code', {
      hasProfile: true,
      available: true,
      remote: true,
      features: ['sandbox'],
      policy: 'require',
    })).toEqual({ ok: true, forced: true });
  });

  it('remote policy off → not ok', () => {
    expect(isAgentSandboxCapable('claude-code', {
      hasProfile: true,
      available: true,
      remote: true,
      features: ['sandbox'],
      policy: 'off',
    })).toMatchObject({ ok: false });
  });

  it('remote missing sandbox feature → not ok', () => {
    expect(isAgentSandboxCapable('claude-code', {
      hasProfile: true,
      available: true,
      remote: true,
      features: [],
      policy: 'allow',
    })).toMatchObject({ ok: false });
  });

  it('remote unknown hello (no features) → null', () => {
    expect(isAgentSandboxCapable('claude-code', {
      hasProfile: true,
      remote: true,
    })).toBeNull();
  });
});

describe('monotonicChildSandbox (Q3)', () => {
  it('parent effectively on → child written on', () => {
    expect(monotonicChildSandbox({ on: true })).toBe('on');
  });

  it('parent effectively off → child null (inherits)', () => {
    expect(monotonicChildSandbox({ on: false })).toBeNull();
  });
});

describe('unionSandboxPaths (host ∪ project, ro wins)', () => {
  it('unions and de-duplicates, ro beating rw', () => {
    const out = unionSandboxPaths(
      [{ path: '/opt/models', mode: 'rw' }],
      [{ path: '/opt/models', mode: 'ro' }, { path: '/data/cache', mode: 'ro' }],
    );
    expect(out).toEqual([
      { path: '/opt/models', mode: 'ro', from: 'project', status: 'ok' },
      { path: '/data/cache', mode: 'ro', from: 'project', status: 'ok' },
    ]);
  });

  it('keeps rw when both say rw', () => {
    const out = unionSandboxPaths(
      [{ path: '/opt/models', mode: 'rw' }],
      [{ path: '/opt/models', mode: 'rw' }],
    );
    expect(out).toEqual([{ path: '/opt/models', mode: 'rw', from: 'project', status: 'ok' }]);
  });
});

describe('project custom sandbox', () => {
  it('isProjectSandboxSetting accepts on, off, custom and rejects others', () => {
    expect(isProjectSandboxSetting('on')).toBe(true);
    expect(isProjectSandboxSetting('off')).toBe(true);
    expect(isProjectSandboxSetting('custom')).toBe(true);
    expect(isProjectSandboxSetting('bogus')).toBe(false);
    expect(isProjectSandboxSetting(null)).toBe(false);
    expect(isSandboxSetting('custom')).toBe(false);
  });

  it('resolves project custom to on, explicit, source project', () => {
    expect(resolveSandbox(input({
      conv: null,
      project: 'custom',
      hostId: 'hub',
      agentType: 'claude-code',
      settings: { global: false, defaults: [] },
    }))).toEqual({ on: true, source: 'project', wanted: true });
  });

  it('conversation on stays on and conversation off turns off under project custom', () => {
    expect(resolveSandbox(input({
      conv: 'on',
      project: 'custom',
      hostId: 'hub',
      agentType: 'claude-code',
      settings: { global: false, defaults: [] },
    }))).toEqual({ on: true, source: 'conversation', wanted: true });

    expect(resolveSandbox(input({
      conv: 'off',
      project: 'custom',
      hostId: 'hub',
      agentType: 'claude-code',
      settings: { global: false, defaults: [] },
    }))).toEqual({ on: false, source: 'conversation', wanted: false });
  });

  it('explicit project custom + incapable does not fall back to unsandboxed', () => {
    expect(resolveSandbox(input({
      project: 'custom',
      hostId: 'hub',
      agentType: 'claude-code',
      settings: { global: false, defaults: [] },
      capable: { ok: false, reason: 'bubblewrap unavailable on hub' },
    }))).toEqual({
      on: true,
      source: 'project',
      wanted: true,
      reason: 'bubblewrap unavailable on hub',
    });
  });

  it('sandboxChain preserves custom on the project tier', () => {
    const chain = sandboxChain(input({
      project: 'custom',
      hostId: 'hub',
      agentType: 'claude-code',
    }));
    expect(chain.find((c) => c.tier === 'project')?.value).toBe('custom');
  });

  it('sanitiseProjectSandboxConfig accepts baseline and normalises masks/rules', () => {
    expect(sanitiseProjectSandboxConfig(defaultProjectSandboxConfig())).toEqual({
      ok: true,
      value: {
        networkMode: 'host',
        network: { public: false, private: false, localRules: [] },
        masks: [],
      },
    });

    expect(sanitiseProjectSandboxConfig({
      networkMode: 'host',
      network: { public: false, private: false, localRules: [] },
      masks: [' .env ', '', '*.pem', '.env'],
    })).toEqual({
      ok: true,
      value: {
        networkMode: 'host',
        network: { public: false, private: false, localRules: [] },
        masks: ['.env', '*.pem'],
      },
    });

    expect(sanitiseProjectSandboxConfig({
      networkMode: 'controlled',
      network: {
        public: false,
        private: true,
        localRules: [{ dest: '192.168.1.50', ports: '8080, 5432' }],
        allowHosts: ['Registry.NPMJS.org'],
      },
      masks: ['secrets/'],
    })).toEqual({
      ok: true,
      value: {
        networkMode: 'controlled',
        network: {
          public: false,
          private: true,
          localRules: [{ dest: '192.168.1.50', ports: '5432,8080' }],
          allowHosts: ['registry.npmjs.org'],
        },
        masks: ['secrets/'],
      },
    });
  });

  it('sanitiseProjectSandboxConfig rejects invalid configs, modes, masks, and network rules', () => {
    expect(sanitiseProjectSandboxConfig(null)).toEqual({ ok: false, error: 'invalid_config' });
    expect(sanitiseProjectSandboxConfig('host')).toEqual({ ok: false, error: 'invalid_config' });
    expect(sanitiseProjectSandboxConfig([])).toEqual({ ok: false, error: 'invalid_config' });
    expect(sanitiseProjectSandboxConfig({ networkMode: 'bogus' })).toEqual({ ok: false, error: 'bad_network_mode' });
    expect(sanitiseProjectSandboxConfig({ networkMode: 'host', network: 'bad' })).toEqual({ ok: false, error: 'bad_network' });
    expect(sanitiseProjectSandboxConfig({ networkMode: 'host', masks: '.env' })).toEqual({ ok: false, error: 'bad_masks' });
    expect(sanitiseProjectSandboxConfig({ networkMode: 'host', masks: [123] })).toEqual({ ok: false, error: 'bad_masks' });
    expect(sanitiseProjectSandboxConfig({
      networkMode: 'controlled',
      network: { public: false, private: true, localRules: [] },
      masks: [],
    })).toEqual({ ok: false, error: 'local_needs_rule' });
    expect(sanitiseProjectSandboxConfig({
      networkMode: 'controlled',
      network: { public: false, private: false, localRules: [], allowHosts: ['http://bad'] },
      masks: [],
    })).toMatchObject({ ok: false, error: 'site_bad_host', index: 0 });
  });
});

describe('custom sandbox limits', () => {
  const cfg = (masks: string[]) => sanitiseProjectSandboxConfig({ networkMode: 'host', masks });

  it('rejects too many, too long, or too wildcard-heavy masks', () => {
    expect(cfg(Array.from({ length: 64 }, (_, i) => `m${i}`)).ok).toBe(true);
    expect(cfg(Array.from({ length: 65 }, (_, i) => `m${i}`)).ok).toBe(false);
    expect(cfg(['a'.repeat(256)]).ok).toBe(true);
    expect(cfg(['a'.repeat(257)]).ok).toBe(false);
    expect(cfg(['*a*b*c']).ok).toBe(true);
    expect(cfg(['*a*b*c*d']).ok).toBe(false);
  });

  it('addsWholeLanRule fires only for a newly allowed whole LAN', () => {
    const lan = {
      networkMode: 'controlled' as const,
      network: { public: false, private: true, localRules: [{ dest: 'private' as const, ports: '443' }] },
      masks: [],
    };
    expect(addsWholeLanRule(lan, undefined)).toBe(true);
    expect(addsWholeLanRule(lan, lan)).toBe(false);
    expect(addsWholeLanRule({ ...lan, networkMode: 'host' }, undefined)).toBe(false);
    const typed = { ...lan, network: { ...lan.network, localRules: [{ dest: ' Private' as 'private', ports: '443' }] } };
    expect(addsWholeLanRule(typed, undefined)).toBe(true);

    const rule = (dest: string) => ({ ...lan, network: { ...lan.network, localRules: [{ dest, ports: '443' }] } });
    for (const dest of ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', 'fc00::/7']) {
      expect(addsWholeLanRule(rule(dest), undefined), dest).toBe(true);
    }
    for (const dest of ['192.168.1.0/24', '10.0.0.0/17', '192.168.1.5', 'nas.lan']) {
      expect(addsWholeLanRule(rule(dest), undefined), dest).toBe(false);
    }
    // Confirming one broad range does not cover another.
    expect(addsWholeLanRule(rule('10.0.0.0/8'), rule('192.168.0.0/16'))).toBe(true);
    expect(addsWholeLanRule(rule('10.0.0.0/8'), rule('10.0.0.0/8'))).toBe(false);
  });

  it('hubPlugins round-trips byte-identical when absent, omits false, keeps true, rejects junk', () => {
    const base = {
      networkMode: 'controlled' as const,
      network: { public: false, private: false, localRules: [] },
      masks: ['.env'],
    };
    const r0 = sanitiseProjectSandboxConfig(base);
    expect(r0.ok).toBe(true);
    if (r0.ok) {
      expect(JSON.stringify(r0.value)).toBe(JSON.stringify(base));
      expect('hubPlugins' in r0.value).toBe(false);
    }

    const rFalse = sanitiseProjectSandboxConfig({ ...base, hubPlugins: false });
    expect(rFalse.ok).toBe(true);
    if (rFalse.ok) {
      expect(JSON.stringify(rFalse.value)).toBe(JSON.stringify(base));
      expect('hubPlugins' in rFalse.value).toBe(false);
    }

    const rTrue = sanitiseProjectSandboxConfig({ ...base, hubPlugins: true });
    expect(rTrue.ok).toBe(true);
    if (rTrue.ok) {
      expect(rTrue.value.hubPlugins).toBe(true);
    }

    for (const bad of ['yes', 1, null, {}]) {
      expect(sanitiseProjectSandboxConfig({ ...base, hubPlugins: bad })).toEqual({
        ok: false,
        error: 'bad_hub_plugins',
      });
    }
  });

  it('addsPluginBypass fires for newly on and Internet On->Off with flag already set', () => {
    const offNoFlag = {
      networkMode: 'controlled' as const,
      network: { public: false, private: false, localRules: [] },
      masks: [],
    };
    const offFlag = { ...offNoFlag, hubPlugins: true as const };
    const onFlag = {
      networkMode: 'controlled' as const,
      network: { public: true, private: false, localRules: [] },
      masks: [],
      hubPlugins: true as const,
    };
    const hostFlag = { ...offFlag, networkMode: 'host' as const };

    expect(addsPluginBypass(offFlag, undefined)).toBe(true);
    expect(addsPluginBypass(offFlag, offNoFlag)).toBe(true);
    expect(addsPluginBypass(offFlag, onFlag)).toBe(true);
    expect(addsPluginBypass(offFlag, hostFlag)).toBe(true);
    expect(addsPluginBypass(offFlag, offFlag)).toBe(false);
    expect(addsPluginBypass(onFlag, undefined)).toBe(false);
    expect(addsPluginBypass(hostFlag, undefined)).toBe(false);
    expect(addsPluginBypass(offNoFlag, offFlag)).toBe(false);
  });

  it('COMMON_SECRET_MASKS avoids broad .env* and passes checkMaskLimits', () => {
    expect(COMMON_SECRET_MASKS).not.toContain('.env*');
    expect(COMMON_SECRET_MASKS.some((m) => m.includes('.env*'))).toBe(false);
    expect(checkMaskLimits(COMMON_SECRET_MASKS)).toBeNull();
  });

  it('PROJECT_MODEL_HOSTS is disjoint from ISOLATED_ADAPTERS, uses valid hosts, excludes github.com and openclaw', () => {
    for (const [agent, spec] of Object.entries(PROJECT_MODEL_HOSTS)) {
      expect(Object.hasOwn(ISOLATED_ADAPTERS, agent), `${agent} must not overlap ISOLATED_ADAPTERS`).toBe(false);
      expect(spec.hosts.length, `${agent} hosts`).toBeGreaterThan(0);
      for (const h of spec.hosts) {
        expect(normaliseAllowHost(h), `${agent}: ${h}`).toBe(h);
      }
    }
    expect(PROJECT_MODEL_HOSTS.copilot?.hosts).toContain('api.github.com');
    expect(PROJECT_MODEL_HOSTS.copilot?.hosts).not.toContain('github.com');
    expect(Object.hasOwn(PROJECT_MODEL_HOSTS, 'openclaw')).toBe(false);
    expect(Object.hasOwn(PROJECT_MODEL_HOSTS, 'grok-build')).toBe(false);
    expect(Object.hasOwn(PROJECT_MODEL_HOSTS, 'hermes')).toBe(false);
    expect(PROJECT_CONTROLLED_NET_UNSUPPORTED.openclaw).toBeTruthy();
    expect(Object.keys(ISOLATED_ADAPTERS).sort()).toEqual(['antigravity', 'claude-code', 'codex', 'deepseek', 'pi']);
  });

  it('providerHostForModel resolves slash and colon provider prefixes', () => {
    expect(providerHostForModel('zai/glm-5.3')).toBe(PROVIDER_HOSTS.zai);
    expect(providerHostForModel('zai:glm-5.3')).toBe('api.z.ai');
    expect(providerHostForModel('zai-coding-plan/glm-5.3')).toBe('api.z.ai');
    expect(providerHostForModel('ZAI-CODING-PLAN:glm-5.3-flash')).toBe('api.z.ai');
    expect(providerHostForModel('glm-5.3')).toBeUndefined();
    expect(providerHostForModel('unknown/model')).toBeUndefined();
    expect(providerHostForModel(undefined)).toBeUndefined();
  });

  it('hostFromBaseUrlEnv accepts full URLs and plain hostnames and rejects junk', () => {
    expect(hostFromBaseUrlEnv('https://gw.example.com/v1')).toBe('gw.example.com');
    expect(hostFromBaseUrlEnv('auth.kimi.example.com')).toBe('auth.kimi.example.com');
    expect(hostFromBaseUrlEnv('not a host')).toBeUndefined();
    expect(hostFromBaseUrlEnv('')).toBeUndefined();
    expect(hostFromBaseUrlEnv(undefined)).toBeUndefined();
  });
});
