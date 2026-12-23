import { describe, it, expect, beforeEach } from 'vitest';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { readdirSync, statSync } from 'fs';
import type { ChildProcess } from 'child_process';
import {
  parseAvailableModels, providerForModel, probeGrokModels, discoverGrokModels, discoverGrokCatalogue,
  pickGrokCatalogue, grokSpawnArgv, peekGrokLaunch, resetGrokModelsProbeCache,
  GROK_UNIFIED_LAUNCH, GROK_XAI_LAUNCH, neutralGrokCwd,
} from './modelsProbe.js';
import { GrokBuildAdapter } from './index.js';

const SESSION_NEW = {
  sessionId: 's1',
  models: {
    currentModelId: 'grok-4.7',
    availableModels: [
      { modelId: 'default', name: 'Auto', _meta: { totalContextTokens: 256000 } },
      { modelId: 'grok-4.7', name: 'Grok 4.7', _meta: { totalContextTokens: 256000, supportsReasoningEffort: true } },
      { modelId: 'composer-2.5', name: 'Composer 2.5', _meta: { totalContextTokens: 200000 } },
      { modelId: 'claude-opus-5-5', name: 'Claude Opus 5.5', _meta: { totalContextTokens: 1000000 } },
      { modelId: 'mystery-1', name: 'Mystery' },
      { name: 'no id' },
    ],
  },
};

/** Fake `grok agent stdio`: answers initialize + session/new, records kill. */
function fakeGrok(opts: { result?: unknown; silent?: boolean } = {}) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const proc = new EventEmitter() as EventEmitter & { stdin: PassThrough; stdout: PassThrough; pid: number; killed: boolean; kill: () => boolean };
  proc.stdin = stdin; proc.stdout = stdout; proc.pid = 0; proc.killed = false;
  proc.kill = () => { proc.killed = true; return true; };
  let buf = '';
  stdin.on('data', (d) => {
    buf += String(d);
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (opts.silent || !line.trim()) continue;
      const msg = JSON.parse(line) as { id: number; method: string };
      const result = msg.method === 'initialize'
        ? { protocolVersion: 1, agentCapabilities: {} }
        : (opts.result ?? SESSION_NEW);
      stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\n');
    }
  });
  return proc;
}

describe('grok model probe', () => {
  beforeEach(() => resetGrokModelsProbeCache());

  it('maps ids to providers', () => {
    expect(providerForModel('grok-4.7')).toBe('xai');
    expect(providerForModel('cursor-grok-4.7')).toBe('xai');
    expect(providerForModel('claude-opus-5-5')).toBe('anthropic');
    expect(providerForModel('gemini-4-neon')).toBe('google');
    expect(providerForModel('gpt-6.1')).toBe('openai');
    expect(providerForModel('composer-2.5')).toBe('cursor');
    expect(providerForModel('muse-1')).toBe('meta');
    expect(providerForModel('zzz')).toBe('unknown');
  });

  it('parseAvailableModels skips default/malformed and reads context window', () => {
    const m = parseAvailableModels(SESSION_NEW);
    expect(m.map((x) => x.name)).toEqual(['grok-4.7', 'composer-2.5', 'claude-opus-5-5', 'mystery-1']);
    const opus = m.find((x) => x.name === 'claude-opus-5-5')!;
    expect(opus).toMatchObject({ label: 'Grok Build · Claude Opus 5.5', provider: 'anthropic', contextWindow: 1_000_000, steer: true });
    expect(m.find((x) => x.name === 'mystery-1')?.contextWindow).toBeUndefined();
    expect(parseAvailableModels(null)).toEqual([]);
  });

  it('spawns the argv it was given', async () => {
    const proc = fakeGrok();
    let got: { cmd: string; args: string[] } | undefined;
    await probeGrokModels('agent', {
      args: ['acp'],
      spawnFn: (cmd, args) => { got = { cmd, args }; return proc as unknown as ChildProcess; },
    });
    expect(got).toEqual({ cmd: 'agent', args: ['acp'] });
  });

  it('probes in a private empty directory, never the shared temp dir (--trust loads config from the cwd)', async () => {
    const cwds: unknown[] = [];
    const proc = fakeGrok();
    proc.stdin.on('data', (d) => {
      for (const line of String(d).split('\n').filter(Boolean)) {
        const m = JSON.parse(line) as { method: string; params?: { cwd?: string } };
        if (m.method === 'session/new') cwds.push(m.params?.cwd);
      }
    });
    await probeGrokModels('agent', {
      args: GROK_UNIFIED_LAUNCH.args,
      spawnFn: (_c, _a, o) => { cwds.push(o.cwd); return proc as unknown as ChildProcess; },
    });
    expect(cwds).toEqual([neutralGrokCwd(), neutralGrokCwd()]);
    expect(statSync(neutralGrokCwd()).mode & 0o077).toBe(0);
    expect(readdirSync(neutralGrokCwd())).toEqual([]);
  });

  it('keeps a merged catalogue ahead of the 4-model xAI list', () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ name: `m${i}`, label: `m${i}`, provider: 'unknown', vision: true, steer: true }));
    const four = Array.from({ length: 4 }, (_, i) => ({ name: `g${i}`, label: `g${i}`, provider: 'xai', vision: true, steer: true }));
    expect(pickGrokCatalogue(many, four).launch).toEqual(GROK_UNIFIED_LAUNCH);
    expect(pickGrokCatalogue(many, four).models).toHaveLength(12);
    expect(pickGrokCatalogue([], four).launch).toEqual(GROK_XAI_LAUNCH);
    expect(pickGrokCatalogue([{ name: 'only', label: 'only', provider: 'xai', vision: true, steer: true }], [])
      .launch).toEqual(GROK_UNIFIED_LAUNCH);
  });

  it('does not pass grok --sandbox through to agent acp', () => {
    expect(grokSpawnArgv(GROK_XAI_LAUNCH, 'workspace')).toEqual({ bin: 'grok', args: ['--sandbox', 'workspace', 'agent', 'stdio'] });
    expect(grokSpawnArgv(GROK_UNIFIED_LAUNCH, 'workspace')).toEqual({ bin: 'agent', args: ['acp', '--trust'] });
    expect(grokSpawnArgv(GROK_XAI_LAUNCH, undefined).args).toEqual(['agent', 'stdio']);
  });

  it('pre-grants workspace trust on the unified ACP launch (headless hub spawns cannot answer the trust prompt)', () => {
    expect(GROK_UNIFIED_LAUNCH.args).toContain('--trust');
  });

  it('an injected spawn stays on grok agent stdio', async () => {
    let got: { cmd: string; args: string[] } | undefined;
    await discoverGrokCatalogue({
      spawnFn: (cmd, args) => {
        got = { cmd, args };
        return fakeGrok() as unknown as ChildProcess;
      },
    });
    expect(got).toEqual({ cmd: 'grok', args: ['agent', 'stdio'] });
    expect(peekGrokLaunch()).toEqual(GROK_XAI_LAUNCH);
  });

  it('probes a fake ACP child and kills it', async () => {
    const proc = fakeGrok();
    const models = await probeGrokModels('grok', { spawnFn: () => proc as unknown as ChildProcess });
    expect(models).toHaveLength(4);
    expect(proc.killed).toBe(true);
  });

  it('times out on a silent child, still kills it', async () => {
    const proc = fakeGrok({ silent: true });
    await expect(probeGrokModels('grok', { spawnFn: () => proc as unknown as ChildProcess, timeoutMs: 50 })).rejects.toThrow(/timed out/);
    expect(proc.killed).toBe(true);
  });

  it('discover caches (one spawn) and returns [] on failure', async () => {
    let spawns = 0;
    const spawnFn = () => { spawns++; return fakeGrok() as unknown as ChildProcess; };
    await discoverGrokModels('grok', { spawnFn });
    await discoverGrokModels('grok', { spawnFn });
    expect(spawns).toBe(1);
    resetGrokModelsProbeCache();
    expect(await discoverGrokModels('grok', { spawnFn: () => fakeGrok({ result: {} }) as unknown as ChildProcess })).toEqual([]);
  });

  it('adapter.listModels returns the probed unified list', async () => {
    const a = new GrokBuildAdapter({ grokHome: '/nonexistent', probeSpawn: () => fakeGrok() as unknown as ChildProcess });
    const names = (await a.listModels()).map((m) => m.name);
    expect(names).toContain('claude-opus-5-5');
    expect(names).toContain('composer-2.5');
  });

  it('fails fast on a spawn error instead of waiting for the timeout', async () => {
    const t0 = Date.now();
    await expect(probeGrokModels('nope', {
      timeoutMs: 10_000,
      spawnFn: () => {
        const p = fakeGrok({ silent: true });
        setImmediate(() => p.emit('error', new Error('spawn nope ENOENT')));
        return p as unknown as ChildProcess;
      },
    })).rejects.toThrow(/spawn failed/);
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it('fails fast when the child exits early', async () => {
    await expect(probeGrokModels('x', {
      timeoutMs: 10_000,
      spawnFn: () => {
        const p = fakeGrok({ silent: true });
        setImmediate(() => p.emit('exit', 1));
        return p as unknown as ChildProcess;
      },
    })).rejects.toThrow(/exited early/);
  });

  it('negative-caches a failed probe so callers do not re-spawn', async () => {
    let spawns = 0;
    const spawnFn = () => {
      spawns++;
      const p = fakeGrok({ silent: true });
      setImmediate(() => p.emit('exit', 1));
      return p as unknown as ChildProcess;
    };
    expect(await discoverGrokModels('x', { spawnFn })).toEqual([]);
    expect(await discoverGrokModels('x', { spawnFn })).toEqual([]);
    expect(spawns).toBe(1);
    // After the short fail TTL it probes again.
    expect(await discoverGrokModels('x', { spawnFn, now: Date.now() + 61_000 })).toEqual([]);
    expect(spawns).toBe(2);
  });
});

describe('per-model effort caps', () => {
  it('records supports/levels and resets with the cache', async () => {
    const { recordEffortCaps, effortCapsFor } = await import('./modelsProbe.js');
    recordEffortCaps({ models: { availableModels: [
      { modelId: 'claude-opus-5-5', _meta: { supportsReasoningEffort: true, reasoningEfforts: [{ id: 'low' }, { id: 'max' }] } },
      { modelId: 'composer-2.5', _meta: {} },
    ] } });
    expect(effortCapsFor('claude-opus-5-5')).toEqual({ supports: true, levels: ['low', 'max'] });
    expect(effortCapsFor('composer-2.5')).toEqual({ supports: false, levels: [] });
    expect(effortCapsFor('zzz')).toBeUndefined();
    resetGrokModelsProbeCache();
    expect(effortCapsFor('claude-opus-5-5')).toBeUndefined();
  });
});

describe('adapter effort resolution', () => {
  it('uses the probed per-model list: max allowed, none for models without effort', async () => {
    const { recordEffortCaps } = await import('./modelsProbe.js');
    recordEffortCaps({ models: { availableModels: [
      { modelId: 'claude-opus-5-5', _meta: { supportsReasoningEffort: true, reasoningEfforts: [{ id: 'low' }, { id: 'max' }] } },
      { modelId: 'composer-2.5', _meta: {} },
    ] } });
    const a = new GrokBuildAdapter() as unknown as { _model: string; _resolveEffort(l?: string): string | undefined };
    a._model = 'claude-opus-5-5';
    expect(a._resolveEffort('max')).toBe('max');
    expect(a._resolveEffort('medium')).toBeUndefined();
    a._model = 'composer-2.5';
    expect(a._resolveEffort('high')).toBeUndefined();
    a._model = 'unprobed';
    expect(a._resolveEffort('xhigh')).toBe('xhigh');
    expect(a._resolveEffort('max')).toBeUndefined();
    resetGrokModelsProbeCache();
  });
});
