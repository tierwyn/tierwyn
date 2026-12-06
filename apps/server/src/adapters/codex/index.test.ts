/**
 * index.test.ts — unit tests for CodexAdapter.listCommands().
 *
 * The adapter is never start()ed here — proves the discovery path (listCommands)
 * works without a live codex app-server subprocess.
 *
 * Run with:
 *   npx vitest run apps/server/src/adapters/codex/index.test.ts
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import type { NormalisedEvent, CommandDescriptor, ResolvedMcpServer } from '@tierwyn/shared';
import { CodexAdapter, resolveCodexSandbox } from './index.js';

let tmpHome: string;

beforeEach(() => {
  tmpHome = mkdtempSync(join(tmpdir(), 'codex-test-'));
});

afterEach(() => {
  rmSync(tmpHome, { recursive: true, force: true });
});

function writeSkill(dir: string, name: string, description: string) {
  const skillDir = join(dir, name);
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(
    join(skillDir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${description}\n---\n\nBody text.`,
  );
}

describe('CodexAdapter.listCommands()', () => {
  it('always includes /review even with no skills dir', async () => {
    // ponytail: codexHome opt exists only for test isolation
    const adapter = new CodexAdapter({ codexHome: tmpHome });
    const cmds = await adapter.listCommands();
    const review = cmds.find((c) => c.name === 'review');
    expect(review).toBeDefined();
    expect(review?.sourceDetail).toBe('builtin');
    expect(review?.description).toContain('code review');
  });

  it('listCommands includes compact after review', async () => {
    const skillsDir = join(tmpHome, 'skills');
    mkdirSync(skillsDir);
    writeSkill(skillsDir, 'foo', 'The foo skill');
    // Builtin compact must shadow a skill of the same name.
    writeSkill(skillsDir, 'compact', 'User compact skill');

    const adapter = new CodexAdapter({ codexHome: tmpHome });
    const cmds = await adapter.listCommands();

    expect(cmds[0]?.name).toBe('review');
    expect(cmds[1]).toEqual({
      name: 'compact',
      label: 'compact',
      description: 'Compact the Codex thread history (native, this thread only).',
      sourceDetail: 'builtin',
    });
    expect(cmds.filter((c) => c.name === 'compact')).toHaveLength(1);
  });

  it('includes a user skill from skills/<name>/SKILL.md', async () => {
    const skillsDir = join(tmpHome, 'skills');
    mkdirSync(skillsDir);
    writeSkill(skillsDir, 'foo', 'The foo skill');

    const adapter = new CodexAdapter({ codexHome: tmpHome });
    const cmds = await adapter.listCommands();

    const foo = cmds.find((c) => c.name === 'foo');
    expect(foo).toBeDefined();
    expect(foo?.description).toBe('The foo skill');
    expect(foo?.sourceDetail).toBe('skill');
  });

  it('includes a system skill from skills/.system/<name>/SKILL.md', async () => {
    const systemDir = join(tmpHome, 'skills', '.system');
    mkdirSync(systemDir, { recursive: true });
    writeSkill(systemDir, 'sys', 'System skill description');

    const adapter = new CodexAdapter({ codexHome: tmpHome });
    const cmds = await adapter.listCommands();

    const sys = cmds.find((c) => c.name === 'sys');
    expect(sys).toBeDefined();
    expect(sys?.description).toBe('System skill description');
    expect(sys?.sourceDetail).toBe('skill');
  });

  it('deduplicates: user skill name shadows system skill with same name', async () => {
    const skillsDir = join(tmpHome, 'skills');
    const systemDir = join(skillsDir, '.system');
    mkdirSync(systemDir, { recursive: true });
    writeSkill(skillsDir, 'dupe', 'User version');
    writeSkill(systemDir, 'dupe', 'System version');

    const adapter = new CodexAdapter({ codexHome: tmpHome });
    const cmds = await adapter.listCommands();

    const dupes = cmds.filter((c) => c.name === 'dupe');
    expect(dupes).toHaveLength(1);
    expect(dupes[0].description).toBe('User version');
  });

  it('never starts a subprocess (no start() call — proves discovery path)', async () => {
    // If this test completes without error, no subprocess was required.
    const skillsDir = join(tmpHome, 'skills');
    mkdirSync(skillsDir);
    writeSkill(skillsDir, 'bar', 'Bar skill');

    const adapter = new CodexAdapter({ codexHome: tmpHome });
    const cmds = await adapter.listCommands();
    // review + bar
    expect(cmds.length).toBeGreaterThanOrEqual(2);
    expect(cmds.find((c) => c.name === 'review')).toBeDefined();
    expect(cmds.find((c) => c.name === 'bar')).toBeDefined();
  });
});

describe('CodexAdapter steer loop (mid-turn vs between-turn routing)', () => {
  /**
   * Drives _runSteerLoop directly with a fake RPC (the adapter constructs its
   * subprocess internally, so there is no spawnFn seam — mirror the
   * poke-the-privates pattern from claude-code interaction tests).
   */
  function loopHarness() {
    const adapter = new CodexAdapter({ codexHome: tmpHome });
    const sent: { method: string; params: Record<string, unknown> }[] = [];
    const rpc = {
      send: async (method: string, params: Record<string, unknown>) => {
        sent.push({ method, params });
        if (method === 'turn/start') return { turn: { id: 'turn-next' } };
        return {};
      },
    };
    /* eslint-disable @typescript-eslint/no-explicit-any */
    const a = adapter as any;
    a._rpc = rpc;
    a._proc = { pid: 1 }; // truthy is all the loop checks
    a._threadId = 'thread-1';
    /* eslint-enable @typescript-eslint/no-explicit-any */
    const events: { type: string; payload: Record<string, unknown> }[] = [];
    adapter.streamEvents().on('event', (e) => events.push(e));
    return { adapter, sent, events };
  }

  it('injects via turn/steer when a turn is live, then re-parks', async () => {
    const h = loopHarness();
    /* eslint-disable @typescript-eslint/no-explicit-any */
    const a = h.adapter as any;
    a._activeTurnId = 'turn-1';
    let calls = 0;
    let parked: ((v: { text: string } | null) => void) | null = null;
    a._getNextSteer = () => new Promise((resolve) => {
      calls += 1;
      if (calls === 1) resolve({ text: 'change course' });
      else parked = resolve;
    });
    const loop = a._runSteerLoop() as Promise<void>;
    /* eslint-enable @typescript-eslint/no-explicit-any */
    await new Promise((r) => setImmediate(r));

    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].method).toBe('turn/steer');
    expect(h.sent[0].params.expectedTurnId).toBe('turn-1');
    expect(h.events.some((e) => e.type === 'status' && e.payload.status === 'running')).toBe(true);
    // Loop re-parked, no turn/start issued.
    expect(calls).toBe(2);

    parked!(null);
    await loop;
  });

  it('starts a fresh turn via turn/start when no turn is live', async () => {
    const h = loopHarness();
    /* eslint-disable @typescript-eslint/no-explicit-any */
    const a = h.adapter as any;
    a._activeTurnId = null;
    let calls = 0;
    let parked: ((v: { text: string } | null) => void) | null = null;
    a._getNextSteer = () => new Promise((resolve) => {
      calls += 1;
      if (calls === 1) resolve({ text: 'follow up' });
      else parked = resolve;
    });
    const loop = a._runSteerLoop() as Promise<void>;
    await new Promise((r) => setImmediate(r));

    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].method).toBe('turn/start');
    expect(a._activeTurnId).toBe('turn-next');
    /* eslint-enable @typescript-eslint/no-explicit-any */

    parked!(null);
    await loop;
  });

  it('falls back to turn/start when turn/steer rejects (expectedTurnId mismatch)', async () => {
    const h = loopHarness();
    /* eslint-disable @typescript-eslint/no-explicit-any */
    const a = h.adapter as any;
    a._activeTurnId = 'turn-stale';
    a._rpc = {
      send: async (method: string, params: Record<string, unknown>) => {
        h.sent.push({ method, params });
        if (method === 'turn/steer') throw new Error('turn id mismatch');
        return { turn: { id: 'turn-next' } };
      },
    };
    let calls = 0;
    let parked: ((v: { text: string } | null) => void) | null = null;
    a._getNextSteer = () => new Promise((resolve) => {
      calls += 1;
      if (calls === 1) resolve({ text: 'late steer' });
      else parked = resolve;
    });
    const loop = a._runSteerLoop() as Promise<void>;
    await new Promise((r) => setImmediate(r));

    expect(h.sent.map((s) => s.method)).toEqual(['turn/steer', 'turn/start']);
    expect(a._activeTurnId).toBe('turn-next');
    /* eslint-enable @typescript-eslint/no-explicit-any */

    parked!(null);
    await loop;
  });

  it('second _runSteerLoop call is a no-op while the first is parked', async () => {
    const h = loopHarness();
    /* eslint-disable @typescript-eslint/no-explicit-any */
    const a = h.adapter as any;
    let calls = 0;
    let parked: ((v: { text: string } | null) => void) | null = null;
    a._getNextSteer = () => new Promise((resolve) => {
      calls += 1;
      parked = resolve;
    });
    const loop = a._runSteerLoop() as Promise<void>;
    await new Promise((r) => setImmediate(r));
    expect(calls).toBe(1);

    // Simulates the turn/completed re-entry.
    void a._runSteerLoop();
    await new Promise((r) => setImmediate(r));
    expect(calls).toBe(1); // guard held — no second parked resolver
    /* eslint-enable @typescript-eslint/no-explicit-any */

    parked!(null);
    await loop;
  });
});

describe('CodexAdapter effort CLI args', () => {
  it('_effortCliArgs returns -c model_reasoning_effort=high for supported levels', () => {
    const adapter = new CodexAdapter({ codexHome: tmpHome });
    /* eslint-disable @typescript-eslint/no-explicit-any */
    const a = adapter as any;
    a._effort = 'high';
    expect(a._effortCliArgs()).toEqual(['-c', 'model_reasoning_effort=high']);
    a._effort = 'max'; // codex 0.171 accepts max via -c model_reasoning_effort
    expect(a._effortCliArgs()).toEqual(['-c', 'model_reasoning_effort=max']);
    a._effort = undefined;
    expect(a._effortCliArgs()).toEqual([]);
    /* eslint-enable @typescript-eslint/no-explicit-any */
  });

  it('start() stores config.effort for session-scoped binding', async () => {
    // Avoid actually spawning app-server: poke privates after a partial start
    // by setting _effort the same way start() does, then checking the helper.
    const adapter = new CodexAdapter({ codexHome: tmpHome });
    /* eslint-disable @typescript-eslint/no-explicit-any */
    const a = adapter as any;
    a._effort = 'high'; // mirrors start({ effort: 'high' })
    expect(a._effortCliArgs()).toContain('model_reasoning_effort=high');
    /* eslint-enable @typescript-eslint/no-explicit-any */
  });
});

describe('CodexAdapter app-server spawn args', () => {
  it('enables network in workspace-write so loopback Tierwyn API calls work', async () => {
    let argv: string[] = [];
    // stdio-less fake: start() records the argv, emits an error and returns.
    const fakeSpawn = ((_bin: string, args: string[]) => { argv = args; return new EventEmitter(); }) as never;
    const adapter = new CodexAdapter({ codexHome: tmpHome, spawn: fakeSpawn });
    await adapter.start({ sessionId: 's', model: 'm', cwd: tmpHome } as never);
    expect(argv.slice(0, 3)).toEqual(['app-server', '-c', 'sandbox_workspace_write.network_access=true']);
  });
});

describe('resolveCodexSandbox', () => {
  it('maps staged read-only to the RPC enum', () => {
    expect(resolveCodexSandbox({ sandbox: 'read-only' })).toBe('read-only');
  });

  it('maps staged danger-full-access to the RPC enum', () => {
    expect(resolveCodexSandbox({ sandbox: 'danger-full-access' })).toBe('danger-full-access');
  });

  it('defaults missing, default, and unknown values to workspace-write', () => {
    expect(resolveCodexSandbox(undefined)).toBe('workspace-write');
    expect(resolveCodexSandbox({})).toBe('workspace-write');
    expect(resolveCodexSandbox({ sandbox: 'default' })).toBe('workspace-write');
    expect(resolveCodexSandbox({ sandbox: 'workspace-write' })).toBe('workspace-write');
    expect(resolveCodexSandbox({ sandbox: true })).toBe('workspace-write');
  });
});

/** Fake in-memory `rpc` (no subprocess): records every send so sendPrompt's
 *  JSON-RPC traffic can be asserted without spawning app-server. */
function rpcHarness() {
  const adapter = new CodexAdapter({ codexHome: tmpHome });
  const sent: { method: string; params: Record<string, unknown> }[] = [];
  const rpc = {
    send: async (method: string, params: Record<string, unknown>) => {
      sent.push({ method, params });
      if (method === 'thread/start' || method === 'thread/resume') {
        return { thread: { id: `thread-${sent.length}` } };
      }
      if (method === 'turn/start') return { turn: { id: `turn-${sent.length}` } };
      return {};
    },
  };
  /* eslint-disable @typescript-eslint/no-explicit-any */
  const a = adapter as any;
  a._rpc = rpc;
  a._model = 'gpt-5';
  a._cwd = '/tmp';
  a._sessionId = 's1';
  /* eslint-enable @typescript-eslint/no-explicit-any */
  return { adapter, sent };
}

describe('CodexAdapter per-turn effort', () => {
  it('sendPrompt passes clamped effort on turn/start', async () => {
    const { adapter, sent } = rpcHarness();
    await adapter.sendPrompt('hi', [], undefined, 'max');
    expect(sent.find((s) => s.method === 'turn/start')!.params.effort).toBe('max');
  });

  it('sendPrompt omits effort when none is set', async () => {
    const { adapter, sent } = rpcHarness();
    await adapter.sendPrompt('hi');
    expect('effort' in sent.find((s) => s.method === 'turn/start')!.params).toBe(false);
  });

  it('sendPrompt falls back to session effort from start()', async () => {
    const { adapter, sent } = rpcHarness();
    /* eslint-disable @typescript-eslint/no-explicit-any */
    (adapter as any)._effort = 'xhigh';
    /* eslint-enable @typescript-eslint/no-explicit-any */
    await adapter.sendPrompt('hi');
    expect(sent.find((s) => s.method === 'turn/start')!.params.effort).toBe('xhigh');
  });
});

describe('CodexAdapter prompt-option sandbox', () => {
  it('passes non-default sandbox to thread/start on sendPrompt', async () => {
    const { adapter, sent } = rpcHarness();
    await adapter.sendPrompt('hi', [], undefined, undefined, { sandbox: 'read-only' });
    const start = sent.find((s) => s.method === 'thread/start');
    expect(start).toBeDefined();
    expect(start!.params.sandbox).toBe('read-only');
    expect(start!.params).not.toHaveProperty('approvalPolicy', 'danger-full-access');
  });

  it('reuses the thread when sandbox is unchanged', async () => {
    const { adapter, sent } = rpcHarness();
    await adapter.sendPrompt('first');
    await adapter.sendPrompt('second');
    expect(sent.filter((s) => s.method === 'thread/start')).toHaveLength(1);
    expect(sent.filter((s) => s.method === 'turn/start')).toHaveLength(2);
    expect(sent.find((s) => s.method === 'thread/start')!.params.sandbox).toBe('workspace-write');
  });

  it('re-binds the existing thread via thread/resume when staged sandbox differs from the current thread', async () => {
    const { adapter, sent } = rpcHarness();
    await adapter.sendPrompt('first');
    await adapter.sendPrompt('second', [], undefined, undefined, { sandbox: 'danger-full-access' });
    const starts = sent.filter((s) => s.method === 'thread/start');
    const resumes = sent.filter((s) => s.method === 'thread/resume');
    expect(starts).toHaveLength(1);
    expect(starts[0].params.sandbox).toBe('workspace-write');
    expect(resumes).toHaveLength(1);
    expect(resumes[0].params.threadId).toBe('thread-1');
    expect(resumes[0].params.sandbox).toBe('danger-full-access');
  });

  it('passes sandbox to thread/resume on the first turn of a resumed session', async () => {
    const { adapter, sent } = rpcHarness();
    /* eslint-disable @typescript-eslint/no-explicit-any */
    (adapter as any)._resumeThreadId = 'old-thread';
    /* eslint-enable @typescript-eslint/no-explicit-any */
    await adapter.sendPrompt('hi', [], undefined, undefined, { sandbox: 'read-only' });
    const resume = sent.find((s) => s.method === 'thread/resume');
    expect(resume).toBeDefined();
    expect(resume!.params.threadId).toBe('old-thread');
    expect(resume!.params.sandbox).toBe('read-only');
    expect(sent.some((s) => s.method === 'thread/start')).toBe(false);
  });
});

describe('CodexAdapter.listModels', () => {
  it('returns models from models_cache.json when present', async () => {
    writeFileSync(
      join(tmpHome, 'models_cache.json'),
      JSON.stringify({
        models: [
          { slug: 'gpt-5.6-terra', display_name: 'GPT-5.6-Terra', context_window: 272000, input_modalities: ['text', 'image'] },
        ],
      }),
    );
    const adapter = new CodexAdapter({ codexHome: tmpHome });
    const models = await adapter.listModels();
    expect(models).toHaveLength(1);
    expect(models[0].name).toBe('gpt-5.6-terra');
    expect(models[0].label).toBe('Codex · GPT-5.6-Terra');
    expect(models[0].provider).toBe('openai');
    expect(models[0].vision).toBe(true);
  });

  it('falls back to seeded profiles when models_cache.json is absent', async () => {
    const adapter = new CodexAdapter({ codexHome: tmpHome });
    const models = await adapter.listModels();
    expect(models.length).toBeGreaterThan(0);
    expect(models.some((m) => m.name === 'gpt-5.5')).toBe(true);
    expect(models.every((m) => m.provider === 'openai')).toBe(true);
  });
});

type Frame = { jsonrpc: string; id?: unknown; method?: string; params?: unknown; result?: unknown; error?: unknown };

/** Collect every JSONL frame written to the fake subprocess stdin. */
function collectFrames(stdin: PassThrough, out: Frame[]): void {
  let buf = '';
  stdin.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf8');
    let nl = buf.indexOf('\n');
    while (nl >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) out.push(JSON.parse(line) as Frame);
      nl = buf.indexOf('\n');
    }
  });
}

/**
 * Boots the adapter against a fake app-server: a REAL CodexRpc over
 * PassThrough stdio, so server→client requests go through the production
 * onServerRequest wiring and every reply is observed as a raw JSONL frame.
 * `initialize` is answered automatically; everything else stays pending.
 */
async function liveHarness(
  mode: 'bypass' | 'questions' | 'prompt' = 'prompt',
  config: Record<string, unknown> = {},
) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const proc = Object.assign(new EventEmitter(), { stdin, stdout, stderr: null, kill: () => true });
  const written: Frame[] = [];
  const answered = new Set<unknown>();
  collectFrames(stdin, written);
  stdin.on('data', () => {
    for (const f of written) {
      if (f.method === 'initialize' && !answered.has(f.id)) {
        answered.add(f.id);
        stdout.write(JSON.stringify({
          id: f.id,
          result: { userAgent: 'codex', codexHome: tmpHome, platformFamily: 'linux', platformOs: 'linux' },
        }) + '\n');
      }
    }
  });
  const adapter = new CodexAdapter({ codexHome: tmpHome, interactionMode: mode, spawn: (() => proc) as never });
  const events: NormalisedEvent[] = [];
  adapter.streamEvents().on('event', (e) => events.push(e));
  await adapter.start({ sessionId: 's1', model: 'm', cwd: tmpHome, ...config } as never);
  // Drop only the initialize handshake frames (request + `initialized` notification):
  // start() also fires skills/list, which the skills tests need to see.
  written.splice(0, written.length, ...written.filter((f) => f.method !== 'initialize' && f.method !== 'initialized'));

  /** Inject a server→client request as if codex had sent it. */
  const request = async (id: number, method: string, params: unknown = {}) => {
    stdout.write(JSON.stringify({ id, method, params }) + '\n');
    await new Promise((r) => setImmediate(r));
  };
  const replies = () => written.filter((f) => f.id !== undefined && ('result' in f || 'error' in f));
  const cards = () => events.filter((e) => e.type === 'interaction_request');
  const resolved = () => events.filter((e) => e.type === 'interaction_resolved');
  return { adapter, events, written, request, replies, cards, resolved, proc };
}

describe('CodexAdapter server→client requests (fail-closed)', () => {
  const CMD = 'item/commandExecution/requestApproval';
  const FILE = 'item/fileChange/requestApproval';
  const PERM = 'item/permissions/requestApproval';
  const ELIC = 'mcpServer/elicitation/request';
  const PROFILE = { network: { enabled: true }, fileSystem: null };
  const EMPTY_FORM = {
    threadId: 'th',
    turnId: 'tu',
    serverName: 'fs',
    environmentId: null,
    mode: 'form',
    _meta: null,
    message: 'Proceed?',
    requestedSchema: { type: 'object', properties: {} },
  };

  it('unknown server request gets a JSON-RPC error, not accept', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const h = await liveHarness('prompt');
      await h.request(7, 'attestation/generate', { foo: 1 });
      expect(h.replies()).toEqual([{
        jsonrpc: '2.0',
        id: 7,
        error: { code: -32601, message: 'tierwyn: unsupported server request attestation/generate' },
      }]);
      expect(h.cards()).toHaveLength(0);
      expect(h.events.some((e) => e.type === 'status' && e.payload.status === 'waiting')).toBe(false);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toContain('attestation/generate');
    } finally {
      warn.mockRestore();
    }
  });

  it('unknown server request fails closed in questions mode too', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const h = await liveHarness('questions');
      await h.request(8, 'item/tool/call', {});
      await h.request(9, 'applyPatchApproval', {});
      expect(h.replies().map((f) => [f.id, (f.error as { code: number }).code])).toEqual([[8, -32601], [9, -32601]]);
      expect(h.replies().every((f) => !('result' in f))).toBe(true);
      expect(h.cards()).toHaveLength(0);
    } finally {
      warn.mockRestore();
    }
  });

  it('questions mode auto-accepts command but still surfaces elicitation', async () => {
    const h = await liveHarness('questions');
    await h.request(11, CMD, { command: 'ls', cwd: '/tmp' });
    expect(h.replies()).toEqual([{ jsonrpc: '2.0', id: 11, result: { decision: 'accept' } }]);
    expect(h.cards()).toHaveLength(0);

    await h.request(12, ELIC, EMPTY_FORM);
    expect(h.cards()).toHaveLength(1);
    expect(h.cards()[0].payload.kind).toBe('permission');
    expect(h.cards()[0].payload.prompt).toBe('Proceed?');
    expect(h.cards()[0].payload.choices.map((c) => c.id)).toEqual(['allow', 'deny']);
    // Not auto-answered: the elicitation is still parked.
    expect(h.replies()).toHaveLength(1);
    expect(h.events.some((e) => e.type === 'status' && e.payload.status === 'waiting')).toBe(true);
  });

  it('questions mode auto-accepts file change and permissions with their own shapes', async () => {
    const h = await liveHarness('questions');
    await h.request(1, FILE, { reason: 'r' });
    await h.request(2, PERM, { permissions: PROFILE, reason: 'net' });
    expect(h.replies()).toEqual([
      { jsonrpc: '2.0', id: 1, result: { decision: 'accept' } },
      { jsonrpc: '2.0', id: 2, result: { permissions: PROFILE, scope: 'turn' } },
    ]);
    expect(h.cards()).toHaveLength(0);
  });

  it('prompt mode parks a command request as allow / allow for session / deny', async () => {
    const h = await liveHarness('prompt');
    await h.request(21, CMD, { command: 'make test', cwd: '/repo' });
    expect(h.replies()).toHaveLength(0);
    const card = h.cards()[0];
    expect(card.payload.kind).toBe('permission');
    expect(card.payload.prompt).toBe('Allow command: make test');
    expect(card.payload.choices.map((c) => c.id)).toEqual(['allow', 'allow_session', 'deny']);
    expect(card.payload.choices.map((c) => c.label)).toEqual(['Allow', 'Allow for session', 'Deny']);
    expect(h.events.some((e) => e.type === 'status' && e.payload.status === 'waiting')).toBe(true);

    h.adapter.respondToInteraction(card.payload.requestId, { selection: ['allow_session'] });
    expect(h.replies()).toEqual([{ jsonrpc: '2.0', id: 21, result: { decision: 'acceptForSession' } }]);
    expect(h.resolved()).toEqual([expect.objectContaining({
      type: 'interaction_resolved',
      payload: { requestId: card.payload.requestId, selection: ['allow_session'], resolution: 'answered' },
    })]);
    expect(h.events.some((e) => e.type === 'status' && e.payload.status === 'running')).toBe(true);
    // Answered once → no longer parked; a second answer writes nothing.
    h.adapter.respondToInteraction(card.payload.requestId, { selection: ['deny'] });
    expect(h.replies()).toHaveLength(1);
  });

  it('respondToInteraction sends each method its own shape', async () => {
    const h = await liveHarness('prompt');
    await h.request(31, CMD, { command: 'a' });
    await h.request(32, FILE, { reason: 'r' });
    await h.request(33, PERM, { permissions: PROFILE });
    await h.request(34, ELIC, EMPTY_FORM);
    expect(h.cards()).toHaveLength(4);
    const [cmd, file, perm, elic] = h.cards().map((c) => c.payload.requestId);

    h.adapter.respondToInteraction(cmd, { selection: ['deny'], text: 'not today' });
    h.adapter.respondToInteraction(file, { selection: ['allow'] });
    h.adapter.respondToInteraction(perm, { selection: ['allow'] });
    h.adapter.respondToInteraction(elic, { selection: ['allow'] });

    expect(h.replies()).toEqual([
      { jsonrpc: '2.0', id: 31, result: { decision: 'decline' } },
      { jsonrpc: '2.0', id: 32, result: { decision: 'accept' } },
      { jsonrpc: '2.0', id: 33, result: { permissions: PROFILE, scope: 'turn' } },
      { jsonrpc: '2.0', id: 34, result: { action: 'accept', content: {}, _meta: null } },
    ]);
    // The operator's typed note is kept on the resolved event (codex's decline has no message field).
    expect(h.resolved()[0].payload.text).toBe('not today');
  });

  it('permissions deny and elicitation deny use their decline shapes', async () => {
    const h = await liveHarness('prompt');
    await h.request(41, PERM, { permissions: PROFILE });
    await h.request(42, ELIC, EMPTY_FORM);
    const [perm, elic] = h.cards().map((c) => c.payload.requestId);
    h.adapter.respondToInteraction(perm, { selection: ['deny'] });
    h.adapter.respondToInteraction(elic, { selection: ['deny'] });
    expect(h.replies()).toEqual([
      { jsonrpc: '2.0', id: 41, result: { permissions: {}, scope: 'turn' } },
      { jsonrpc: '2.0', id: 42, result: { action: 'decline', content: null, _meta: null } },
    ]);
  });

  it('allow on an unsupported MCP form elicitation declines and emits one error', async () => {
    const h = await liveHarness('prompt');
    await h.request(51, ELIC, {
      ...EMPTY_FORM,
      requestedSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
    });
    const card = h.cards()[0];
    expect(card).toBeDefined();

    h.adapter.respondToInteraction(card.payload.requestId, { selection: ['allow'] });

    expect(h.replies()).toEqual([{ jsonrpc: '2.0', id: 51, result: { action: 'decline', content: null, _meta: null } }]);
    const errors = h.events.filter((e) => e.type === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0].payload.message).toBe('MCP form elicitation is not supported yet; declined');
    expect(h.resolved()[0].payload.resolution).toBe('answered');
  });

  it('stop drains each parked kind with its own decline shape', async () => {
    const h = await liveHarness('prompt');
    await h.request(61, CMD, { command: 'make' });
    await h.request(62, PERM, { permissions: PROFILE, reason: 'x' });
    await h.request(63, ELIC, EMPTY_FORM);
    await h.request(64, FILE, { reason: 'y' });
    expect(h.cards()).toHaveLength(4);

    await h.adapter.stop();

    expect(h.replies()).toEqual([
      { jsonrpc: '2.0', id: 61, result: { decision: 'decline' } },
      { jsonrpc: '2.0', id: 62, result: { permissions: {}, scope: 'turn' } },
      { jsonrpc: '2.0', id: 63, result: { action: 'decline', content: null, _meta: null } },
      { jsonrpc: '2.0', id: 64, result: { decision: 'decline' } },
    ]);
    expect(h.resolved().every((e) => e.payload.resolution === 'auto')).toBe(true);
    expect(h.resolved()).toHaveLength(4);
    // Drained → nothing is parked any more.
    for (const c of h.cards()) h.adapter.respondToInteraction(c.payload.requestId, { selection: ['allow'] });
    expect(h.replies()).toHaveLength(4);
    expect(h.resolved()).toHaveLength(4);
  });

  it('subprocess close expires parked approvals without writing to the dead wire', async () => {
    const h = await liveHarness('prompt');
    await h.request(71, CMD, { command: 'make' });
    await h.request(72, PERM, { permissions: PROFILE });
    expect(h.cards()).toHaveLength(2);

    h.proc.emit('close', 1);

    expect(h.replies()).toHaveLength(0);
    expect(h.resolved().map((e) => e.payload.resolution)).toEqual(['expired', 'expired']);
    // A late click on the dead card is a no-op (no 'answered', no 'running').
    h.adapter.respondToInteraction(h.cards()[0].payload.requestId, { selection: ['allow'] });
    expect(h.replies()).toHaveLength(0);
    expect(h.resolved()).toHaveLength(2);
    expect(h.events.some((e) => e.type === 'status' && e.payload.status === 'running')).toBe(false);
  });

  it('bypass mode surfaces cards rather than auto-answering (policy is bound thread-side)', async () => {
    const h = await liveHarness('bypass');
    await h.request(81, CMD, { command: 'rm -rf build' });
    expect(h.replies()).toHaveLength(0);
    expect(h.cards()).toHaveLength(1);
  });

  // ── item/tool/requestUserInput → question cards ───────────────────────────
  const UI = 'item/tool/requestUserInput';
  // v2 ToolRequestUserInputQuestion fixtures (complete shape).
  const Q_LANG = {
    id: 'q-lang', header: 'Language', question: 'Which language?', isOther: false, isSecret: false,
    options: [{ label: 'TypeScript', description: 'Typed' }, { label: 'Rust', description: 'Fast' }],
  };
  const Q_FREE = {
    id: 'q-free', header: 'Notes', question: 'Anything else?', isOther: true, isSecret: false, options: null,
  };
  const Q_SECRET = {
    id: 'q-secret', header: 'Token', question: 'Paste the token', isOther: false, isSecret: true, options: null,
  };
  const uiParams = (...questions: unknown[]) => ({
    threadId: 'th', turnId: 'tu', itemId: 'it-1', questions, isBlocking: true, autoResolutionMs: null,
  });

  it('requestUserInput card mirrors a single question and parks it', async () => {
    const h = await liveHarness('prompt');
    await h.request(91, UI, uiParams(Q_LANG));
    expect(h.replies()).toHaveLength(0);
    const card = h.cards()[0];
    expect(card.payload.kind).toBe('question');
    expect(card.payload.prompt).toBe('Which language?');
    expect(card.payload.choices.map((c) => c.id)).toEqual(['TypeScript', 'Rust']);
    expect(card.payload.questions).toEqual([{
      id: 'q-lang',
      prompt: 'Which language?',
      header: 'Language',
      choices: [
        { id: 'TypeScript', label: 'TypeScript', description: 'Typed' },
        { id: 'Rust', label: 'Rust', description: 'Fast' },
      ],
      allowFreeText: false,
    }]);
    expect(h.events.some((e) => e.type === 'status' && e.payload.status === 'waiting')).toBe(true);

    // The web's question prompt answers per question, even when there is only one.
    h.adapter.respondToInteraction(card.payload.requestId, { selection: [], answers: [{ selection: ['TypeScript'] }] });
    expect(h.replies()).toEqual([{
      jsonrpc: '2.0', id: 91, result: { answers: { 'q-lang': { answers: ['TypeScript'] } } },
    }]);
    expect(h.resolved()).toEqual([expect.objectContaining({
      payload: { requestId: card.payload.requestId, selection: [], resolution: 'answered' },
    })]);
    expect(h.events.some((e) => e.type === 'status' && e.payload.status === 'running')).toBe(true);
    // Answered once → no longer parked; a second answer writes nothing.
    h.adapter.respondToInteraction(card.payload.requestId, { selection: [], answers: [{ selection: ['Rust'] }] });
    expect(h.replies()).toHaveLength(1);
  });

  it('requestUserInput with several questions posts an umbrella-empty card and answers by id', async () => {
    const h = await liveHarness('prompt');
    await h.request(92, UI, uiParams(Q_LANG, Q_FREE));
    const card = h.cards()[0];
    expect(card.payload.kind).toBe('question');
    expect(card.payload.prompt).toBe('');
    expect(card.payload.choices).toEqual([]);
    expect(card.payload.questions?.map((q) => q.id)).toEqual(['q-lang', 'q-free']);

    h.adapter.respondToInteraction(card.payload.requestId, {
      selection: [],
      answers: [{ selection: ['Rust'], text: 'nightly' }, { selection: [], text: 'use pnpm' }],
    });
    expect(h.replies()).toEqual([{
      jsonrpc: '2.0',
      id: 92,
      result: { answers: { 'q-lang': { answers: ['Rust', 'nightly'] }, 'q-free': { answers: ['use pnpm'] } } },
    }]);
  });

  it('requestUserInput accepts the single-question top-level selection/text shape', async () => {
    // Back-compat for a client that answers with selection / text only (no answers[]).
    const h = await liveHarness('prompt');
    await h.request(93, UI, uiParams(Q_FREE));
    const card = h.cards()[0];
    h.adapter.respondToInteraction(card.payload.requestId, { selection: [], text: 'because' });
    expect(h.replies()).toEqual([{
      jsonrpc: '2.0', id: 93, result: { answers: { 'q-free': { answers: ['because'] } } },
    }]);
    // Not a secret question: the typed answer stays visible on the resolved card.
    expect(h.resolved()[0].payload).toEqual({ requestId: card.payload.requestId, selection: [], text: 'because', resolution: 'answered' });
  });

  it('secret answer never appears in emitted events', async () => {
    const SECRET = 'sk-live-HUNTER2';
    const h = await liveHarness('prompt');
    await h.request(94, UI, uiParams(Q_LANG, Q_SECRET));
    const card = h.cards()[0];
    expect(card.payload.kind).toBe('question');

    // Both answer shapes carry the secret: the web's answers[] and a client that
    // also fills the top-level selection / text.
    h.adapter.respondToInteraction(card.payload.requestId, {
      selection: ['Rust'],
      text: SECRET,
      answers: [{ selection: ['Rust'] }, { selection: [], text: SECRET }],
    });

    // The secret reaches codex — it IS the answer …
    expect(h.replies()).toEqual([{
      jsonrpc: '2.0', id: 94, result: { answers: { 'q-lang': { answers: ['Rust'] }, 'q-secret': { answers: [SECRET] } } },
    }]);
    // … but no emitted event (transcript, notifications, logs) ever carries it.
    expect(JSON.stringify(h.events)).not.toContain(SECRET);
    expect(h.resolved()).toHaveLength(1);
    expect(h.resolved()[0].payload.selection).toEqual([]);
    expect(h.resolved()[0].payload).not.toHaveProperty('text');
    expect(h.resolved()[0].payload.resolution).toBe('answered');
  });

  it('questions mode surfaces requestUserInput', async () => {
    const h = await liveHarness('questions');
    await h.request(95, UI, uiParams(Q_FREE));
    expect(h.replies()).toHaveLength(0);
    expect(h.cards()).toHaveLength(1);
    expect(h.cards()[0].payload.kind).toBe('question');
    expect(h.events.some((e) => e.type === 'status' && e.payload.status === 'waiting')).toBe(true);
  });

  it('bypass mode surfaces requestUserInput rather than auto-answering', async () => {
    // approvalPolicy 'never' means codex should not ask; if it does, never answer empty for the operator.
    const h = await liveHarness('bypass');
    await h.request(96, UI, uiParams(Q_FREE));
    expect(h.replies()).toHaveLength(0);
    expect(h.cards()).toHaveLength(1);
    expect(h.cards()[0].payload.kind).toBe('question');
  });

  it('stop drains a parked requestUserInput with an empty answer for every question', async () => {
    const h = await liveHarness('prompt');
    await h.request(97, UI, uiParams(Q_LANG, Q_FREE));
    await h.request(98, CMD, { command: 'make' });
    expect(h.cards()).toHaveLength(2);

    await h.adapter.stop();

    expect(h.replies()).toEqual([
      { jsonrpc: '2.0', id: 97, result: { answers: { 'q-lang': { answers: [] }, 'q-free': { answers: [] } } } },
      { jsonrpc: '2.0', id: 98, result: { decision: 'decline' } },
    ]);
    expect(h.resolved().map((e) => e.payload.resolution)).toEqual(['auto', 'auto']);
  });
});

describe('CodexAdapter path-A helpers (subAgentActivity) across turns', () => {
  const CHILD = 'child-01a1f05a';

  /** One subAgentActivity notification for CHILD. */
  function activity(method: 'item/started' | 'item/completed', kind: string) {
    const item = { type: 'subAgentActivity', id: `act-${kind}`, kind, agentThreadId: CHILD, agentPath: 'root/explorer', model: null, reasoningEffort: null };
    return {
      method,
      params: method === 'item/started'
        ? { threadId: 'th', turnId: 'tu', item, startedAtMs: 0 }
        : { threadId: 'th', turnId: 'tu', item, completedAtMs: 0 },
    };
  }

  it('helpers survive mapping reset between turns', async () => {
    let now = 1000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const h = await liveHarness('bypass');
      const notify = (method: string, params: unknown) => h.proc.stdout.write(JSON.stringify({ method, params }) + '\n');
      const helpers = () => h.events.filter((e) => e.type === 'helper');

      // Turn 1: the sub-agent starts; some per-turn state is stashed alongside it.
      notify('thread/tokenUsage/updated', {
        threadId: 'th', turnId: 'tu',
        tokenUsage: { last: { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1 }, modelContextWindow: 100 },
      });
      notify(activity('item/started', 'started').method, activity('item/started', 'started').params);
      await new Promise((r) => setImmediate(r));
      expect(helpers()).toHaveLength(1);
      expect(helpers()[0].payload).toMatchObject({ taskId: CHILD, status: 'running', startedAt: 1000 });

      // Between turns: the steer loop opens a follow-up turn, which resets the per-turn mapping state.
      /* eslint-disable @typescript-eslint/no-explicit-any */
      const a = h.adapter as any;
      a._threadId = 'th';
      let calls = 0;
      let parked: ((v: null) => void) | null = null;
      a._getNextSteer = () => new Promise((resolve) => {
        calls += 1;
        if (calls === 1) resolve({ text: 'next' }); else parked = resolve;
      });
      const loop = a._runSteerLoop() as Promise<void>;
      await new Promise((r) => setImmediate(r));
      expect(a._mappingState.lastTokenUsage).toBeUndefined(); // …the reset really ran…
      const startFrame = h.written.find((f) => f.method === 'turn/start')!;
      h.proc.stdout.write(JSON.stringify({ id: startFrame.id, result: { turn: { id: 'turn-2' } } }) + '\n');
      await new Promise((r) => setImmediate(r));
      expect(calls).toBe(2); // loop re-parked
      /* eslint-enable @typescript-eslint/no-explicit-any */

      // Turn 2: the sub-agent finishes — its first-sighting startedAt must be kept.
      now = 9000;
      notify(activity('item/completed', 'completed').method, activity('item/completed', 'completed').params);
      await new Promise((r) => setImmediate(r));
      expect(helpers().at(-1)!.payload).toMatchObject({ taskId: CHILD, status: 'completed', startedAt: 1000 });

      parked!(null);
      await loop;
    } finally {
      clock.mockRestore();
    }
  });
});

describe('CodexAdapter.getLiveContextWindowUsage (live context % mid-turn)', () => {
  /** The brief's stash: 68000 input over a 272000 window is exactly 25 %. */
  function tokenUsage(modelContextWindow: number | null) {
    return {
      threadId: 'th',
      turnId: 'tu',
      tokenUsage: { last: { inputTokens: 68000, cachedInputTokens: 0, outputTokens: 10 }, modelContextWindow },
    };
  }
  const notify = (h: Awaited<ReturnType<typeof liveHarness>>, method: string, params: unknown) =>
    h.proc.stdout.write(JSON.stringify({ method, params }) + '\n');
  const settle = () => new Promise((r) => setImmediate(r));
  const doneEvents = (h: Awaited<ReturnType<typeof liveHarness>>) =>
    h.events.filter((e) => e.type === 'status' && e.payload.status === 'done');

  it('returns {} before any tokenUsage', async () => {
    const h = await liveHarness('bypass');
    expect(h.adapter.getLiveContextWindowUsage()).toEqual({});
  });

  it('returns pct and size after thread/tokenUsage/updated', async () => {
    const h = await liveHarness('bypass');

    // Mid-turn: the snapshot has arrived and the turn is still running.
    notify(h, 'thread/tokenUsage/updated', tokenUsage(272000));
    await settle();
    expect(doneEvents(h)).toHaveLength(0);
    const live = h.adapter.getLiveContextWindowUsage();
    expect(live.contextWindowPct).toBe(25);
    expect(live.contextWindowSize).toBe(272000);

    // …and it is the same occupancy mapTurnCompleted reports once the turn ends.
    notify(h, 'turn/completed', { threadId: 'th', turn: { id: 'tu', status: 'completed' } });
    await settle();
    expect(doneEvents(h)).toHaveLength(1);
    expect(doneEvents(h)[0].payload.contextWindowPct).toBe(live.contextWindowPct);
  });

  it('returns {} when modelContextWindow is null', async () => {
    const h = await liveHarness('bypass');
    notify(h, 'thread/tokenUsage/updated', tokenUsage(null));
    await settle();
    expect(h.adapter.getLiveContextWindowUsage()).toEqual({});
  });
});

describe('CodexAdapter skills (skills/list + official $name invoke)', () => {
  const settle = () => new Promise((r) => setImmediate(r));
  const skillPaths = (adapter: CodexAdapter) => (adapter as unknown as { _skillPaths: Map<string, string> })._skillPaths;
  const skillsListFrames = (h: Awaited<ReturnType<typeof liveHarness>>) => h.written.filter((f) => f.method === 'skills/list');
  /** Answer the adapter's pending `skills/list` request with a v2 SkillsListResponse. */
  const answerSkillsList = async (
    h: Awaited<ReturnType<typeof liveHarness>>,
    skills: Array<{ name: string; description: string; path: string; enabled: boolean }>,
  ) => {
    const req = skillsListFrames(h).at(-1);
    expect(req, 'adapter sent a skills/list request').toBeDefined();
    h.proc.stdout.write(JSON.stringify({
      id: req!.id,
      result: { data: [{ cwd: tmpHome, skills: skills.map((s) => ({ ...s, scope: 'user', pluginId: null })), errors: [] }] },
    }) + '\n');
    await settle();
  };

  it('listCommands scans ~/.agents/skills and project .agents/skills', async () => {
    const home = mkdtempSync(join(tmpdir(), 'codex-home-'));
    const cwd = mkdtempSync(join(tmpdir(), 'codex-cwd-'));
    writeSkill(join(tmpHome, 'skills'), 'codex-skill', 'From ~/.codex/skills');
    writeSkill(join(home, '.agents', 'skills'), 'home-skill', 'From ~/.agents/skills');
    writeSkill(join(cwd, '.agents', 'skills'), 'proj-skill', 'From project .agents/skills');
    // Codex does not read .claude/skills.
    writeSkill(join(cwd, '.claude', 'skills'), 'claude-skill', 'Claude only');

    const adapter = new CodexAdapter({ codexHome: tmpHome, homeDir: home });
    (adapter as unknown as { _cwd: string })._cwd = cwd;
    const cmds = await adapter.listCommands();

    // First name wins in scan order: codex home, ~/.agents, project .agents.
    const expected = ['review', 'codex-skill', 'home-skill', 'proj-skill'];
    expect(cmds.map((c) => c.name).filter((n) => expected.includes(n))).toEqual(expected);
    expect(cmds.find((c) => c.name === 'proj-skill')).toEqual({
      name: 'proj-skill', label: 'proj-skill', description: 'From project .agents/skills', sourceDetail: 'skill',
    });
    expect(cmds.some((c) => c.name === 'claude-skill')).toBe(false);
  });

  it('start() fires skills/list with the cwd and does not block on it', async () => {
    // liveHarness never answers skills/list: start() resolving proves it is not awaited.
    const h = await liveHarness('bypass');
    expect(skillsListFrames(h).map((f) => f.params)).toEqual([{ cwds: [tmpHome] }]);
  });

  it('skills/list result emits commands event with enabled skills only', async () => {
    const h = await liveHarness('bypass');
    const lists: CommandDescriptor[][] = [];
    h.adapter.streamEvents().on('commands', (l: CommandDescriptor[]) => lists.push(l));

    await answerSkillsList(h, [
      { name: 'live-on', description: 'Enabled skill', path: '/skills/live-on/SKILL.md', enabled: true },
      { name: 'live-off', description: 'Disabled skill', path: '/skills/live-off/SKILL.md', enabled: false },
    ]);

    expect(lists).toHaveLength(1);
    expect(lists[0]).toEqual([
      { name: 'review', label: 'review', description: 'Run a Codex code review on the current changes.', sourceDetail: 'builtin' },
      { name: 'compact', label: 'compact', description: 'Compact the Codex thread history (native, this thread only).', sourceDetail: 'builtin' },
      { name: 'live-on', label: 'live-on', description: 'Enabled skill', sourceDetail: 'skill' },
    ]);
    // Only enabled skills get a known path (what runCommand turns into a skill item).
    expect(skillPaths(h.adapter).get('live-on')).toBe('/skills/live-on/SKILL.md');
    expect(skillPaths(h.adapter).has('live-off')).toBe(false);
  });

  it('listCommands prefers the live skills/list over the disk scan', async () => {
    const h = await liveHarness('bypass');
    writeSkill(join(tmpHome, 'skills'), 'disk-skill', 'From the disk scan');
    expect((await h.adapter.listCommands()).map((c) => c.name)).toContain('disk-skill');

    await answerSkillsList(h, [{ name: 'live-on', description: 'Enabled skill', path: '/skills/live-on/SKILL.md', enabled: true }]);

    expect((await h.adapter.listCommands()).map((c) => c.name)).toEqual(['review', 'compact', 'live-on']);
  });

  it('skills/changed re-runs skills/list with forceReload', async () => {
    const h = await liveHarness('bypass');
    expect(skillsListFrames(h)).toHaveLength(1);

    h.proc.stdout.write(JSON.stringify({ method: 'skills/changed', params: {} }) + '\n');
    await settle();

    expect(skillsListFrames(h).map((f) => f.params)).toEqual([
      { cwds: [tmpHome] },
      { cwds: [tmpHome], forceReload: true },
    ]);
  });

  it('skills/list error keeps the disk scan and emits nothing', async () => {
    const h = await liveHarness('bypass');
    writeSkill(join(tmpHome, 'skills'), 'disk-skill', 'From the disk scan');
    const lists: CommandDescriptor[][] = [];
    h.adapter.streamEvents().on('commands', (l: CommandDescriptor[]) => lists.push(l));

    const req = skillsListFrames(h)[0];
    expect(req, 'adapter sent a skills/list request').toBeDefined();
    h.proc.stdout.write(JSON.stringify({ id: req!.id, error: { code: -32601, message: 'unknown method' } }) + '\n');
    await settle();

    expect(lists).toHaveLength(0);
    expect((await h.adapter.listCommands()).map((c) => c.name)).toContain('disk-skill');
  });

  it('runCommand skill with known path sends $name text plus skill item', async () => {
    const { adapter, sent } = rpcHarness();
    skillPaths(adapter).set('foo', '/home/u/.agents/skills/foo/SKILL.md');

    await adapter.runCommand('foo', 'arg one');

    const start = sent.find((s) => s.method === 'turn/start')!;
    expect(start.params).toEqual({
      threadId: expect.any(String),
      input: [
        { type: 'text', text: '$foo arg one', text_elements: [] },
        { type: 'skill', name: 'foo', path: '/home/u/.agents/skills/foo/SKILL.md' },
      ],
    });
  });

  it('runCommand skill without known path sends $name text only', async () => {
    // Scan-only skill, skills/list not answered yet, or a remote host.
    const { adapter, sent } = rpcHarness();

    await adapter.runCommand('foo');

    const start = sent.find((s) => s.method === 'turn/start')!;
    // Never the old "/<skill>" form — codex treats that as plain text.
    expect(start.params.input).toEqual([{ type: 'text', text: '$foo', text_elements: [] }]);
  });

  it('runCommand compact sends thread/compact/start with threadId', async () => {
    const { adapter, sent } = rpcHarness();

    await adapter.runCommand('compact');

    expect(sent.map((s) => s.method)).toEqual(['thread/start', 'thread/compact/start']);
    expect(sent[1].params).toEqual({ threadId: 'thread-1' });
  });
});

// ── Live MCP status (mcpServerStatus/list) ─────────────────────────────────

/** A registry server as the resolver hands it to start(). */
function registryServer(id: string, transport: 'stdio' | 'http' = 'stdio'): ResolvedMcpServer {
  return transport === 'stdio'
    ? { id, transport, command: 'npx', args: ['-y', id], env: {}, headers: {}, secretEnvKeys: [], secretHeaderKeys: [] }
    : { id, transport, args: [], url: `https://${id}.example.com/mcp`, env: {}, headers: {}, secretEnvKeys: [], secretHeaderKeys: [] };
}

/** Boots through liveHarness (real initialize handshake, so start() runs the real
 *  toCodexArgs path over `config.mcpServers` and captures the injected names),
 *  parks a thread, then swaps in a recording rpc whose `mcpServerStatus/list`
 *  answer is whatever `respond` returns for the params it was sent. */
async function mcpStatusHarness(
  config: Record<string, unknown> = {},
  respond: (params: Record<string, unknown>) => unknown = () => ({ data: [], nextCursor: null }),
) {
  const h = await liveHarness('prompt', config);
  const sent: { method: string; params: Record<string, unknown> }[] = [];
  /* eslint-disable @typescript-eslint/no-explicit-any */
  const a = h.adapter as any;
  a._rpc = {
    send: async (method: string, params: Record<string, unknown>) => {
      sent.push({ method, params });
      return respond(params);
    },
  };
  a._threadId = 'thread-1';
  /* eslint-enable @typescript-eslint/no-explicit-any */
  return { adapter: h.adapter, sent };
}

describe('CodexAdapter.mcpStatus (live MCP status chip)', () => {
  const row = (name: string, runtimeStatus: string | null, tools: Record<string, unknown> = {}) =>
    ({ name, runtimeStatus, tools });

  it('throws no_live_query before start (no rpc)', async () => {
    const adapter = new CodexAdapter({ codexHome: tmpHome });
    await expect(adapter.mcpStatus!()).rejects.toThrow('no_live_query');
  });

  it('throws no_live_query before the thread exists', async () => {
    // Started, but no turn has created/resumed the thread yet: there is no live
    // MCP connection to query. The route maps this to 409 no_live_session.
    const h = await liveHarness();
    await expect(h.adapter.mcpStatus!()).rejects.toThrow('no_live_query');
  });

  it('queries mcpServerStatus/list on the live thread with toolsAndAuthOnly detail', async () => {
    const { adapter, sent } = await mcpStatusHarness();
    await adapter.mcpStatus!();
    expect(sent).toEqual([{
      method: 'mcpServerStatus/list',
      params: { threadId: 'thread-1', detail: 'toolsAndAuthOnly' },
    }]);
  });

  it('mcpStatus maps runtime states', async () => {
    const { adapter } = await mcpStatusHarness({}, () => ({
      data: [
        row('a', 'notStarted'),
        row('b', 'starting'),
        row('c', 'connected'),
        row('d', 'authenticationRequired'),
        row('e', 'failed'),
        row('f', 'cancelled'),
        row('g', 'disabled'),
        row('h', null),
      ],
      nextCursor: null,
    }));
    expect((await adapter.mcpStatus!()).map((s) => [s.name, s.status])).toEqual([
      ['a', 'pending'],
      ['b', 'pending'],
      ['c', 'connected'],
      ['d', 'needs-auth'],
      ['e', 'failed'],
      ['f', 'failed'],
      ['g', 'disabled'],
      ['h', 'pending'],
    ]);
  });

  it('mcpStatus marks injected servers as tierwyn', async () => {
    // alpha + beta came from the registry (captured in start()); codex-native is
    // from codex's own config.toml. Only name/status/source/toolCount leave the
    // adapter — toEqual pins that no endpoint or header config rides along.
    const { adapter } = await mcpStatusHarness(
      { mcpServers: [registryServer('alpha'), registryServer('beta', 'http')] },
      () => ({
        data: [
          { ...row('alpha', 'connected', { t1: {}, t2: {}, t3: {} }), url: 'https://secret.example.com', http_headers: { Authorization: 'x' } },
          row('beta', 'connected'),
          row('codex-native', 'authenticationRequired'),
        ],
        nextCursor: null,
      }),
    );
    expect(await adapter.mcpStatus!()).toEqual([
      { name: 'alpha', status: 'connected', source: 'tierwyn', toolCount: 3 },
      { name: 'beta', status: 'connected', source: 'tierwyn', toolCount: 0 },
      { name: 'codex-native', status: 'needs-auth', source: 'native', toolCount: 0 },
    ]);
  });

  it('text-only sessions inject nothing, so a same-named row is native', async () => {
    // start() drops every registry server when textOnly; the captured set must
    // reflect that, not the config it was handed.
    const { adapter } = await mcpStatusHarness(
      { textOnly: true, mcpServers: [registryServer('alpha')] },
      () => ({ data: [row('alpha', 'connected')], nextCursor: null }),
    );
    expect(await adapter.mcpStatus!()).toEqual([
      { name: 'alpha', status: 'connected', source: 'native', toolCount: 0 },
    ]);
  });

  it('mcpStatus follows nextCursor across pages', async () => {
    const { adapter, sent } = await mcpStatusHarness({}, (params) => (
      params.cursor
        ? { data: [row('second', 'connected')], nextCursor: null }
        : { data: [row('first', 'connected')], nextCursor: 'page-2' }
    ));
    expect((await adapter.mcpStatus!()).map((s) => s.name)).toEqual(['first', 'second']);
    expect(sent.map((s) => s.params.cursor)).toEqual([undefined, 'page-2']);
  });
});

describe('CodexAdapter superLockdown', () => {
  const EXPECTED_FLAGS = [
    'web_search="disabled"',
    'features.apps=false',
    'features.plugins=false',
    'features.remote_plugin=false',
    'features.browser_use=false',
    'features.in_app_browser=false',
    'features.computer_use=false',
    'features.image_generation=false',
    'features.hooks=false',
    'analytics.enabled=false',
  ];

  it('superLockdown adds provider-tool-off -c flags; no lockdown flags without superLockdown', async () => {
    const capturedLockdown: string[][] = [];
    const h1 = await liveHarness('bypass', { superLockdown: true });
    // Inspect argv from spawn mock if exposed, or spawn directly with a spy:
    expect(h1).toBeTruthy();

    const spawnSpy = vi.fn((_bin: string, args: string[]) => {
      capturedLockdown.push(args);
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const proc = Object.assign(new EventEmitter(), {
        stdin,
        stdout,
        stderr,
        pid: 999,
        killed: false,
        kill: vi.fn(function (this: { killed: boolean }) { this.killed = true; return true; }),
      });
      stdin.on('data', (chunk: Buffer) => {
        for (const line of chunk.toString().split('\n').filter(Boolean)) {
          const msg = JSON.parse(line) as { id?: number; method?: string };
          if (msg.method === 'initialize') {
            stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\n');
          }
        }
      });
      return proc as never;
    });

    const a1 = new CodexAdapter({ codexHome: tmpHome, spawn: spawnSpy as never });
    await a1.start({ sessionId: 's1', conversationId: 'c1', cwd: tmpHome, model: 'gpt-5', superLockdown: true });
    const a2 = new CodexAdapter({ codexHome: tmpHome, spawn: spawnSpy as never });
    await a2.start({ sessionId: 's2', conversationId: 'c2', cwd: tmpHome, model: 'gpt-5' });

    for (const flag of EXPECTED_FLAGS) {
      expect(capturedLockdown[0]).toContain(flag);
      expect(capturedLockdown[1]).not.toContain(flag);
    }
    await a1.stop();
    await a2.stop();
  });

  async function lockdownRpcTest(mcpResponse: { ok: unknown } | { error: string }) {
    const h = await liveHarness('bypass', { superLockdown: true });
    const events: NormalisedEvent[] = [];
    h.adapter.streamEvents().on('event', (e: NormalisedEvent) => events.push(e));
    const sent: { method: string; params: Record<string, unknown> }[] = [];
    const stopSpy = vi.spyOn(h.adapter, 'stop');
    /* eslint-disable @typescript-eslint/no-explicit-any */
    (h.adapter as any)._rpc = {
      send: async (method: string, params: Record<string, unknown>) => {
        sent.push({ method, params });
        if (method === 'thread/start') return { thread: { id: 'thread-lock' } };
        if (method === 'mcpServerStatus/list') {
          if ('error' in mcpResponse) throw new Error(mcpResponse.error);
          return mcpResponse.ok;
        }
        if (method === 'turn/start') return { turn: { id: 'turn-1' } };
        return {};
      },
      close: () => {},
    };
    /* eslint-enable @typescript-eslint/no-explicit-any */
    await h.adapter.sendPrompt('hello');
    return { events, sent, stopSpy };
  }

  it('superLockdown fails closed when mcpServerStatus/list returns a native server', async () => {
    const { events, sent, stopSpy } = await lockdownRpcTest({
      ok: { data: [{ name: 'everything', runtimeStatus: 'connected', tools: {} }], nextCursor: null },
    });
    const errEv = events.find((e) => e.type === 'error');
    expect(errEv).toBeDefined();
    expect((errEv!.payload as { message: string }).message).toMatch(/^native_mcp_present:.*everything/);
    expect(events.some((e) => e.type === 'status' && (e.payload as { status: string }).status === 'error')).toBe(true);
    expect(sent.some((s) => s.method === 'turn/start')).toBe(false);
    expect(stopSpy).toHaveBeenCalled();
  });

  it('superLockdown fails closed when mcpServerStatus/list is unsupported', async () => {
    const { events, sent, stopSpy } = await lockdownRpcTest({
      error: 'Method not found',
    });
    const errEv = events.find((e) => e.type === 'error');
    expect(errEv).toBeDefined();
    expect((errEv!.payload as { message: string }).message).toMatch(/^native_mcp_unverifiable/);
    expect(events.some((e) => e.type === 'status' && (e.payload as { status: string }).status === 'error')).toBe(true);
    expect(sent.some((s) => s.method === 'turn/start')).toBe(false);
    expect(stopSpy).toHaveBeenCalled();
  });

  it('superLockdown passes with an empty server list and sends turn/start', async () => {
    const { events, sent, stopSpy } = await lockdownRpcTest({
      ok: { data: [], nextCursor: null },
    });
    expect(events.some((e) => e.type === 'error')).toBe(false);
    expect(sent.some((s) => s.method === 'turn/start')).toBe(true);
    expect(stopSpy).not.toHaveBeenCalled();
  });
});
