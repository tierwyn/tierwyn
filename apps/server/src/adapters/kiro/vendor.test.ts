import { describe, it, expect } from 'vitest';
import { mapKiroVendor, detectKiroEngine, resolveKiroConfigId, mapKiroMcpStatus } from './mapping.js';

describe('mapKiroVendor', () => {
  it('maps _kiro.dev/metadata contextUsagePercentage: 42 to contextPct 42', () => {
    const out = mapKiroVendor('_kiro.dev/metadata', { contextUsagePercentage: 42 });
    expect(out.contextPct).toBe(42);
  });

  it('ignores non-finite contextUsagePercentage and clamps 140 to 100', () => {
    expect(mapKiroVendor('_kiro.dev/metadata', { contextUsagePercentage: 'nope' }).contextPct).toBeUndefined();
    expect(mapKiroVendor('_kiro.dev/metadata', { contextUsagePercentage: NaN }).contextPct).toBeUndefined();
    expect(mapKiroVendor('_kiro.dev/metadata', { contextUsagePercentage: 140 }).contextPct).toBe(100);
  });

  it('maps numeric meteringUsage.credits to status.payload.costUsd and drops non-numeric', () => {
    const withCredits = mapKiroVendor('_kiro.dev/metadata', { meteringUsage: { credits: 0.05 } });
    expect(withCredits.status?.type).toBe('status');
    expect(withCredits.status && withCredits.status.type === 'status' && withCredits.status.payload.costUsd).toBe(0.05);

    const missing = mapKiroVendor('_kiro.dev/metadata', {});
    expect(missing.status).toBeUndefined();

    const nonNumeric = mapKiroVendor('_kiro.dev/metadata', { meteringUsage: { credits: '0.05' } });
    expect(nonNumeric.status).toBeUndefined();
  });

  it('does not map turnDurationMs anywhere', () => {
    const out = mapKiroVendor('_kiro.dev/metadata', {
      contextUsagePercentage: 10,
      meteringUsage: { credits: 0.05 },
      turnDurationMs: 1234,
    });
    expect(JSON.stringify(out)).not.toMatch(/turnDuration/i);
    expect(out).not.toHaveProperty('turnDurationMs');
    if (out.status && out.status.type === 'status') {
      expect(out.status.payload).not.toHaveProperty('turnDurationMs');
    }
  });

  it('maps _kiro.dev/commands/available to CommandDescriptors, strips / prefix, drops nameless', () => {
    const out = mapKiroVendor('_kiro.dev/commands/available', {
      commands: [
        { name: '/review', description: 'Review diff' },
        { name: 'compact', description: 'Compact context' },
        { name: '', description: 'empty' },
        { description: 'no name' },
        { name: '/' },
      ],
    });
    expect(out.commands).toEqual([
      { name: 'review', label: 'review', description: 'Review diff', sourceDetail: 'builtin' },
      { name: 'compact', label: 'compact', description: 'Compact context', sourceDetail: 'builtin' },
    ]);
  });

  it('returns {} for unknown _kiro.dev/* methods including subagent list_update', () => {
    expect(mapKiroVendor('_kiro.dev/subagent/list_update', { agents: [] })).toEqual({});
    expect(mapKiroVendor('_kiro.dev/mystery', { foo: 1 })).toEqual({});
  });
});

describe('detectKiroEngine', () => {
  it('returns v3 when agentCapabilities._meta.kiro.extensionMethods is present', () => {
    expect(detectKiroEngine({
      protocolVersion: 1,
      agentCapabilities: { _meta: { kiro: { extensionMethods: ['_kiro/mcp/resetServer'] } } },
    })).toBe('v3');
  });

  it('returns v3 when agentInfo.version is 3.x or when no v2 markers exist', () => {
    expect(detectKiroEngine({ agentInfo: { name: 'Kiro CLI Agent', version: '3.5.0' } })).toBe('v3');
    expect(detectKiroEngine({ protocolVersion: 1, agentCapabilities: {} })).toBe('v3');
  });

  it('returns v3 when session/new returns configOptions', () => {
    expect(detectKiroEngine({}, { sessionId: 's1', configOptions: [{ id: 'model' }] })).toBe('v3');
  });

  it('returns v2 when agentInfo.version is 2.x or _meta.kiro.engine is v2', () => {
    expect(detectKiroEngine({ agentInfo: { name: 'kiro-cli', version: '2.19.2' } })).toBe('v2');
    expect(detectKiroEngine({ agentCapabilities: { _meta: { kiro: { engine: 'v2' } } } })).toBe('v2');
  });

  it('returns v2 when session/new returns models without configOptions', () => {
    expect(detectKiroEngine({}, { sessionId: 's1', models: { availableModels: [] } })).toBe('v2');
  });
});

describe('resolveKiroConfigId', () => {
  it('resolves model and effort configIds from advertised configOptions', () => {
    const opts = [
      { id: 'custom-model-id', category: 'model', currentValue: 'auto' },
      { id: 'custom-effort-id', category: 'thought_level', currentValue: 'medium' },
    ];
    expect(resolveKiroConfigId(opts, 'model')).toBe('custom-model-id');
    expect(resolveKiroConfigId(opts, 'effort')).toBe('custom-effort-id');
  });

  it('resolves by id name when category is absent and falls back to V3 defaults', () => {
    expect(resolveKiroConfigId([{ id: 'effortLevel' }, { id: 'model' }], 'effort')).toBe('effortLevel');
    expect(resolveKiroConfigId([{ id: 'reasoning_effort' }], 'effort')).toBe('reasoning_effort');
    expect(resolveKiroConfigId(undefined, 'model')).toBe('model');
    expect(resolveKiroConfigId([], 'effort')).toBe('effortLevel');
  });
});

describe('mapKiroMcpStatus', () => {
  it('maps connected, failed, needs-auth, pending, disabled and tags injected servers as tierwyn', () => {
    const injected = new Set(['docs', 'auth-srv']);
    const result = mapKiroMcpStatus({
      servers: [
        { name: 'docs', status: 'connected', toolCount: 4 },
        { name: 'broken', status: 'failed' },
        { name: 'auth-srv', status: 'needs-auth', tools: ['search', 'fetch'] },
        { name: 'booting', status: 'pending' },
        { name: 'muted', status: 'disabled', toolCount: 0 },
      ],
    }, injected);

    expect(result).toEqual([
      { name: 'docs', status: 'connected', source: 'tierwyn', toolCount: 4 },
      { name: 'broken', status: 'failed', source: 'native' },
      { name: 'auth-srv', status: 'needs-auth', source: 'tierwyn', toolCount: 2 },
      { name: 'booting', status: 'pending', source: 'native' },
      { name: 'muted', status: 'disabled', source: 'native', toolCount: 0 },
    ]);
  });

  it('normalises status aliases and handles record/empty shapes safely', () => {
    const result = mapKiroMcpStatus({
      servers: {
        alpha: { state: 'ready', tools: { a: {}, b: {}, c: {} } },
        beta: { status: 'error' },
        gamma: { status: 'auth_required' },
        delta: { status: 'connecting' },
        epsilon: { enabled: false },
      },
    }, new Set(['alpha']));

    expect(result).toEqual([
      { name: 'alpha', status: 'connected', source: 'tierwyn', toolCount: 3 },
      { name: 'beta', status: 'failed', source: 'native' },
      { name: 'gamma', status: 'needs-auth', source: 'native' },
      { name: 'delta', status: 'pending', source: 'native' },
      { name: 'epsilon', status: 'disabled', source: 'native' },
    ]);

    expect(mapKiroMcpStatus({}, new Set())).toEqual([]);
  });
});
