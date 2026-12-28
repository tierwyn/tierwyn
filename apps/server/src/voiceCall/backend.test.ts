import { describe, it, expect } from 'vitest';
import { EventEmitter } from 'events';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { AgentAdapter, SessionConfig } from '@tierwyn/shared';
import { DirectBackend, SessionBackend, agentStatusFromLive } from './backend.js';
import { FRONT_SYSTEM_PROMPT } from './prompt.js';

function holdOpenAdapter(): {
  adapter: AgentAdapter;
  prompts: string[];
  box: { config: SessionConfig | undefined };
} {
  const emitter = new EventEmitter();
  const prompts: string[] = [];
  const box: { config: SessionConfig | undefined } = { config: undefined };
  const adapter: AgentAdapter = {
    streamEvents: () => emitter,
    start: async (cfg) => { box.config = cfg; },
    sendPrompt: async (text: string) => {
      prompts.push(text);
      emitter.emit('event', {
        type: 'message', sessionId: 's', seq: 1, ts: 1, sender: 'agent',
        payload: { chunk: 'N\nI am here and ready.', final: true },
      });
      emitter.emit('event', {
        type: 'status', sessionId: 's', seq: 2, ts: 2, sender: 'agent',
        payload: { status: 'done' },
      });
      while (box.config?.getNextSteer) {
        const next = await box.config.getNextSteer();
        if (!next) break;
        prompts.push(next.text);
        emitter.emit('event', {
          type: 'message', sessionId: 's', seq: 3, ts: 3, sender: 'agent',
          payload: { chunk: 'N\nGot it, forwarding that now.', final: true },
        });
        emitter.emit('event', {
          type: 'status', sessionId: 's', seq: 4, ts: 4, sender: 'agent',
          payload: { status: 'done' },
        });
      }
    },
    stop: async () => { emitter.emit('end'); },
    listSessions: async () => [],
    loadSession: async () => {},
    listModels: async () => [],
  };
  return { adapter, prompts, box };
}

describe('agentStatusFromLive', () => {
  it('maps done to idle and unknown to none', () => {
    expect(agentStatusFromLive('done')).toBe('idle');
    expect(agentStatusFromLive('running')).toBe('running');
    expect(agentStatusFromLive(undefined)).toBe('none');
  });
});

describe('SessionBackend', () => {
  it.each([['claude-haiku-4-5', undefined], ['claude-opus-5-6', 'low']])('%s starts with effort %s', async (model, effort) => {
    const cwd = mkdtempSync(join(tmpdir(), 'voice-call-be-'));
    const fake = holdOpenAdapter();
    const backend = new SessionBackend({ agentType: 'claude-code', createAdapter: () => fake.adapter, model, cwd });
    try {
      await backend.prepare();
      expect(fake.box.config?.effort).toBe(effort);
    } finally {
      await backend.close();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('starts textOnly with the front system prompt and streams two turns', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'voice-call-be-'));
    const fake = holdOpenAdapter();
    const backend = new SessionBackend({ agentType: 'claude-code',
      createAdapter: () => fake.adapter,
      model: 'claude-haiku-4-5',
      cwd,
    });
    try {
      await backend.prepare();
      expect(fake.box.config?.textOnly).toBe(true);
      expect(fake.box.config?.textOnlySystemPrompt).toBe(FRONT_SYSTEM_PROMPT);

      const ac = new AbortController();
      const first: string[] = [];
      for await (const c of backend.streamReply({
        utterance: '',
        kind: 'hello',
        digest: '(none)',
        agentStatus: 'none',
      }, ac.signal)) first.push(c);
      expect(first.join('')).toContain('I am here');
      expect(fake.prompts[0]).toContain('KIND: HELLO');

      const second: string[] = [];
      for await (const c of backend.streamReply({
        utterance: 'run the tests',
        kind: 'utterance',
        digest: 'status: idle',
        agentStatus: 'idle',
      }, ac.signal)) second.push(c);
      expect(second.join('')).toContain('Got it');
      expect(fake.prompts[1]).toContain('OPERATOR SAID: "run the tests"');
    } finally {
      await backend.close();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('does not wedge the next turn after a front-model error + end', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'voice-call-wedge-'));
    const emitter = new EventEmitter();
    const adapter: AgentAdapter = {
      streamEvents: () => emitter,
      start: async () => {},
      sendPrompt: async () => {
        setTimeout(() => {
          emitter.emit('event', {
            type: 'error', sessionId: 's', seq: 1, ts: 1, sender: 'agent',
            payload: { message: 'overloaded' },
          });
          emitter.emit('event', {
            type: 'status', sessionId: 's', seq: 2, ts: 2, sender: 'agent',
            payload: { status: 'error' },
          });
          emitter.emit('end');
        }, 10);
      },
      stop: async () => { emitter.emit('end'); },
      listSessions: async () => [],
      loadSession: async () => {},
      listModels: async () => [],
    };
    const backend = new SessionBackend({ agentType: 'claude-code',
      createAdapter: () => adapter,
      model: 'claude-haiku-4-5',
      cwd,
    });
    const run = async (label: string): Promise<string[]> => {
      const ac = new AbortController();
      const out: string[] = [];
      const timeout = new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error(`${label} still pending after 2s`)), 2000);
      });
      const body = (async () => {
        for await (const c of backend.streamReply({
          utterance: 'hi',
          kind: 'utterance',
          digest: '',
          agentStatus: 'none',
        }, ac.signal)) out.push(c);
        return out;
      })();
      return Promise.race([body, timeout]);
    };
    try {
      const turn1 = await run('turn1');
      expect(Array.isArray(turn1)).toBe(true);
      const turn2 = await run('turn2');
      expect(Array.isArray(turn2)).toBe(true);
    } finally {
      await backend.close();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('stops yielding on abort and drains the rest', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'voice-call-ab-'));
    const emitter = new EventEmitter();
    let continued = false;
    const adapter: AgentAdapter = {
      streamEvents: () => emitter,
      start: async () => {},
      sendPrompt: async () => {
        emitter.emit('event', {
          type: 'message', sessionId: 's', seq: 1, ts: 1, sender: 'agent',
          payload: { chunk: 'N\nFirst sentence here.', final: false },
        });
        await new Promise((r) => setTimeout(r, 20));
        continued = true;
        emitter.emit('event', {
          type: 'message', sessionId: 's', seq: 2, ts: 2, sender: 'agent',
          payload: { chunk: ' leftover', final: true },
        });
        emitter.emit('event', {
          type: 'status', sessionId: 's', seq: 3, ts: 3, sender: 'agent',
          payload: { status: 'done' },
        });
      },
      stop: async () => { emitter.emit('end'); },
      listSessions: async () => [],
      loadSession: async () => {},
      listModels: async () => [],
    };
    const backend = new SessionBackend({ agentType: 'claude-code',
      createAdapter: () => adapter,
      model: 'claude-haiku-4-5',
      cwd,
    });
    try {
      const ac = new AbortController();
      const got: string[] = [];
      const iter = backend.streamReply({
        utterance: 'hi',
        kind: 'utterance',
        digest: '',
        agentStatus: 'none',
      }, ac.signal);
      const first = await iter.next();
      expect(first.value).toContain('First sentence');
      ac.abort();
      const rest: string[] = [];
      for await (const c of iter) rest.push(c);
      expect(rest.join('')).not.toContain('leftover');
      expect(got.join('')).not.toContain('leftover');
      await new Promise((r) => setTimeout(r, 40));
      expect(continued).toBe(true);
    } finally {
      await backend.close();
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe('DirectBackend', () => {
  const transport = { provider: 'openai' as const, baseUrl: 'http://x/v1', apiKey: 'k', model: 'm', timeoutSecs: 10 };
  const turn = (utterance: string) => ({ utterance, kind: 'utterance' as const, digest: '', agentStatus: 'idle' as const });

  it('sends the front system prompt, replays capped history, absorbs priming', async () => {
    const calls: Array<{ system: string; text: string }> = [];
    const backend = new DirectBackend({
      transport,
      complete: async (cfg, text) => { calls.push({ system: cfg.systemPrompt, text }); return `N\nreply ${calls.length}`; },
    });
    const ac = new AbortController();
    for await (const _ of backend.streamReply({ ...turn(''), kind: 'priming', digest: 'You: old\nVoice: older' }, ac.signal)) { /* */ }
    expect(calls).toHaveLength(0);

    const out: string[] = [];
    for await (const c of backend.streamReply(turn('first'), ac.signal)) out.push(c);
    expect(out).toEqual(['N\nreply 1']);
    expect(calls[0]!.system).toBe(FRONT_SYSTEM_PROMPT);
    expect(calls[0]!.text).toContain('<call_history>\nYou: old\nVoice: older\n</call_history>');
    expect(calls[0]!.text).toContain('OPERATOR SAID: "first"');

    // Append-only: each request extends the previous one's history verbatim.
    for (let i = 0; i < 11; i++) for await (const _ of backend.streamReply(turn(`u${i}`), ac.signal)) { /* */ }
    const hist = (t: string) => t.slice(0, t.indexOf('</call_history>'));
    for (let i = 1; i < calls.length; i++) expect(hist(calls[i]!.text).startsWith(hist(calls[i - 1]!.text))).toBe(true);
    expect(calls.at(-1)!.text).toContain('You: old');
    expect((calls.at(-1)!.text.match(/^You: /gm) ?? []).length).toBe(12); // seed + first + u0..u9

    // 13th exchange crosses SESSION_ROTATE_AFTER → batch trim to the last 6, seed dropped.
    for await (const _ of backend.streamReply(turn('u11'), ac.signal)) { /* */ }
    for await (const _ of backend.streamReply(turn('u12'), ac.signal)) { /* */ }
    const last = calls.at(-1)!.text;
    expect(last).not.toContain('You: old');
    expect(last).not.toContain('You: first');
    expect((last.match(/^You: /gm) ?? []).length).toBe(6);
    expect(last).toContain('You: u11\nVoice: N\nreply 13');
  });

  it('yields nothing once aborted or closed', async () => {
    const backend = new DirectBackend({ transport, complete: async () => 'N\nhi' });
    const ac = new AbortController();
    ac.abort();
    const out: string[] = [];
    for await (const c of backend.streamReply(turn('x'), ac.signal)) out.push(c);
    await backend.close();
    for await (const c of backend.streamReply(turn('x'), new AbortController().signal)) out.push(c);
    expect(out).toEqual([]);
  });

  it('retag replaces the last history entry instead of replaying the untagged reply', async () => {
    const calls: string[] = [];
    let n = 0;
    const backend = new DirectBackend({
      transport,
      complete: async (_cfg, text) => {
        calls.push(text);
        n += 1;
        if (n === 1) return 'Let me check.';
        if (n === 2) return 'B\nLet me check.';
        return 'N\ndone';
      },
    });
    const ac = new AbortController();
    for await (const _ of backend.streamReply(turn('check docs'), ac.signal)) { /* */ }
    for await (const _ of backend.streamReply({ ...turn('check docs'), retag: true }, ac.signal)) { /* */ }
    for await (const _ of backend.streamReply(turn('next'), ac.signal)) { /* */ }
    expect(calls[1]).not.toContain('You: check docs\nVoice: Let me check.');
    expect(calls[2]).toContain('You: check docs\nVoice: B\nLet me check.');
    expect((calls[2]!.match(/You: check docs/g) ?? []).length).toBe(1);
  });
});

describe('SessionBackend prompt mode (pi)', () => {
  type Emit = {
    msg: (chunk: string) => void;
    status: (status: string) => void;
    error: (message: string) => void;
    end: () => void;
  };
  type Script = (text: string, emit: Emit, fake: { interrupted: Promise<void> }) => Promise<void>;

  const reply = (text: string): Script => async (_t, e) => { e.msg(text); e.status('done'); e.end(); };

  /** One script per sendPrompt across every adapter created. Mirrors PiAdapter: 'end' fires after each turn. */
  function harness(scripts: Script[], opts: { turnTimeoutMs?: number; abortDrainMs?: number; agentType?: string } = {}) {
    const created: string[] = [];
    const configs: SessionConfig[] = [];
    const prompts: string[] = [];
    let interrupts = 0;
    const createAdapter = (agentType: string): AgentAdapter => {
      created.push(agentType);
      const emitter = new EventEmitter();
      let release = () => {};
      const interrupted = new Promise<void>((r) => { release = r; });
      const ev = (type: string, payload: unknown) => emitter.emit('event', { type, sessionId: 's', seq: 1, ts: 1, payload });
      const emit: Emit = {
        msg: (chunk) => ev('message', { chunk, final: false }),
        status: (status) => ev('status', { status }),
        error: (message) => ev('error', { message }),
        end: () => emitter.emit('end'),
      };
      return {
        streamEvents: () => emitter,
        start: async (cfg) => { configs.push(cfg); },
        sendPrompt: async (text: string) => { prompts.push(text); await scripts.shift()!(text, emit, { interrupted }); },
        interruptTurn: () => { interrupts += 1; release(); },
        stop: async () => { emitter.emit('end'); },
        listSessions: async () => [],
        loadSession: async () => {},
        listModels: async () => [],
      };
    };
    const cwd = mkdtempSync(join(tmpdir(), 'voice-pi-'));
    const backend = new SessionBackend({
      createAdapter, agentType: opts.agentType ?? 'pi', model: 'openai-codex/gpt-6-luna', cwd,
      turnTimeoutMs: opts.turnTimeoutMs, abortDrainMs: opts.abortDrainMs,
    });
    return { backend, created, configs, prompts, interrupts: () => interrupts, cleanup: () => rmSync(cwd, { recursive: true, force: true }) };
  }

  const input = (utterance: string) => ({ utterance, kind: 'utterance' as const, digest: '', agentStatus: 'idle' as const });
  async function say(b: SessionBackend, utterance: string, signal = new AbortController().signal): Promise<string> {
    let out = '';
    for await (const c of b.streamReply(input(utterance), signal)) out += c;
    return out;
  }

  it.each([['deepseek', 'low'], ['pi', undefined]])('%s starts with effort %s', async (agentType, effort) => {
    const h = harness([reply('N hi')], { agentType });
    try {
      await say(h.backend, 'a');
      expect(h.configs[0]?.effort).toBe(effort);
    } finally { await h.backend.close(); h.cleanup(); }
  });

  it('runs two turns on one adapter even though end fires after each', async () => {
    const h = harness([reply('N one'), reply('N two')]);
    try {
      expect(await say(h.backend, 'a')).toBe('N one');
      expect(await say(h.backend, 'b')).toBe('N two');
      expect(h.created).toEqual(['pi']);
      expect(h.prompts).toHaveLength(2);
      expect(h.configs[0]).toMatchObject({ textOnly: true, textOnlySystemPrompt: FRONT_SYSTEM_PROMPT });
      expect(h.configs[0]!.getNextSteer).toBeUndefined();
    } finally { await h.backend.close(); h.cleanup(); }
  });

  it('throws the first line of the adapter error when nothing was said, then recovers', async () => {
    const h = harness([
      async (_t, e) => { e.status('error'); e.error('429 quota\nsee /some/path'); e.end(); },
      reply('N back'),
    ]);
    try {
      await expect(say(h.backend, 'a')).rejects.toThrow(/^429 quota$/);
      expect(await say(h.backend, 'b')).toBe('N back');
      expect(h.created).toHaveLength(2);
    } finally { await h.backend.close(); h.cleanup(); }
  });

  it('throws when sendPrompt rejects (signed out)', async () => {
    const h = harness([async () => { throw new Error('No API key found for groq.\n\nUse /login'); }]);
    try {
      await expect(say(h.backend, 'a')).rejects.toThrow(/^No API key found for groq\.$/);
    } finally { await h.backend.close(); h.cleanup(); }
  });

  it('throws on an empty reply, but not while priming', async () => {
    const h = harness([reply(''), reply('')]);
    try {
      for await (const _ of h.backend.streamReply({ ...input(''), kind: 'priming' }, new AbortController().signal)) { /* */ }
      expect(h.created).toHaveLength(1);
      await expect(say(h.backend, 'a')).rejects.toThrow('The voice model returned no reply.');
    } finally { await h.backend.close(); h.cleanup(); }
  });

  it('times out a hung model, then recovers', async () => {
    const h = harness([() => new Promise(() => {}), reply('N back')], { turnTimeoutMs: 20 });
    try {
      await expect(say(h.backend, 'a')).rejects.toThrow('The voice model did not reply in time.');
      expect(await say(h.backend, 'b')).toBe('N back');
      expect(h.created).toHaveLength(2);
    } finally { await h.backend.close(); h.cleanup(); }
  });

  it('an interrupt keeps the session, although pi reports it as an error', async () => {
    const h = harness([
      async (_t, e, f) => { e.msg('N long'); await f.interrupted; e.status('error'); e.error('Request was aborted'); e.end(); },
      reply('N next'),
    ]);
    try {
      const ac = new AbortController();
      for await (const _ of h.backend.streamReply(input('a'), ac.signal)) { ac.abort(); break; }
      expect(h.interrupts()).toBe(1);
      expect(await say(h.backend, 'b')).toBe('N next');
      expect(h.created).toHaveLength(1);
    } finally { await h.backend.close(); h.cleanup(); }
  });

  it('an interrupt wakes a turn that has not said anything yet', async () => {
    const h = harness([async (_t, e, f) => { await f.interrupted; e.end(); }, reply('N next')]);
    try {
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 10);
      expect(await say(h.backend, 'a', ac.signal)).toBe('');
      expect(await say(h.backend, 'b')).toBe('N next');
      expect(h.created).toHaveLength(1);
    } finally { await h.backend.close(); h.cleanup(); }
  });

  it('an ignored interrupt does not block the next turn', async () => {
    const h = harness([() => new Promise(() => {}), reply('N next')], { abortDrainMs: 20 });
    try {
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 5);
      expect(await say(h.backend, 'a', ac.signal)).toBe('');
      expect(await say(h.backend, 'b')).toBe('N next');
      expect(h.created).toHaveLength(2);
    } finally { await h.backend.close(); h.cleanup(); }
  });

  it('a session replaced after a provider error still knows the call', async () => {
    const h = harness([
      reply('N The port is 4000.'),
      async (_t, e) => { e.error('500 upstream'); },
      reply('N back'), reply('N again'),
    ]);
    try {
      await say(h.backend, 'which port?');
      await expect(say(h.backend, 'b')).rejects.toThrow('500 upstream');
      await say(h.backend, 'c');
      await say(h.backend, 'd');
      expect(h.prompts[2]).toContain('<call_history>\nYou: which port?\nVoice: N The port is 4000.\n</call_history>');
      expect(h.prompts[3]).not.toContain('<call_history>');
    } finally { await h.backend.close(); h.cleanup(); }
  });

  it('a session replaced right after priming still knows what it was primed with', async () => {
    const h = harness([reply(''), async (_t, e) => { e.error('500 upstream'); }, reply('N back')]);
    try {
      const prime = { ...input(''), kind: 'priming' as const, digest: 'You: old\nVoice: older' };
      for await (const _ of h.backend.streamReply(prime, new AbortController().signal)) { /* */ }
      await expect(say(h.backend, 'a')).rejects.toThrow('500 upstream');
      await say(h.backend, 'b');
      expect(h.prompts[2]).toContain('<call_history>\nYou: old\nVoice: older\n</call_history>');
    } finally { await h.backend.close(); h.cleanup(); }
  });

  it('a replacement session is not left running when the call ends while it starts', async () => {
    let releaseStart = () => {};
    const live = new Set<number>();
    let n = 0;
    const cwd = mkdtempSync(join(tmpdir(), 'voice-close-'));
    const backend = new SessionBackend({
      agentType: 'deepseek', model: 'm', cwd,
      createAdapter: () => {
        const id = n++;
        const emitter = new EventEmitter();
        return {
          streamEvents: () => emitter,
          start: async () => { if (id === 1) await new Promise<void>((r) => { releaseStart = r; }); live.add(id); },
          sendPrompt: async () => { throw new Error('gone'); },
          stop: async () => { live.delete(id); },
          listSessions: async () => [], loadSession: async () => {}, listModels: async () => [],
        };
      },
    });
    try {
      await expect(say(backend, 'a')).rejects.toThrow('gone');
      const second = say(backend, 'b');
      await new Promise((r) => setTimeout(r, 10));
      expect(n).toBe(2);
      await backend.close();
      releaseStart();
      expect(await second).toBe('');
      expect([...live]).toEqual([]);
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  });

  it('reports a failure after the voice has started speaking', async () => {
    const h = harness([async (_t, e) => { e.msg('N half a'); e.error('500 upstream'); }]);
    try {
      await expect(say(h.backend, 'a')).rejects.toThrow('500 upstream');
    } finally { await h.backend.close(); h.cleanup(); }
  });

  it('the time limit counts silence, not the whole reply', async () => {
    const h = harness([async (_t, e) => {
      for (const c of ['N a', 'b', 'c', 'd']) { await new Promise((r) => setTimeout(r, 40)); e.msg(c); }
    }], { turnTimeoutMs: 100 });
    try {
      expect(await say(h.backend, 'a')).toBe('N abcd');
    } finally { await h.backend.close(); h.cleanup(); }
  });

  it('retag drops the untagged reply from prompt-mode history before replay', async () => {
    const h = harness([
      reply('Let me check.'),
      reply('B\nLet me check.'),
      async (_t, e) => { e.error('500 upstream'); },
      reply('N recovered'),
    ]);
    try {
      await say(h.backend, 'check docs');
      for await (const _ of h.backend.streamReply({ ...input('check docs'), retag: true }, new AbortController().signal)) { /* */ }
      await expect(say(h.backend, 'boom')).rejects.toThrow('500 upstream');
      await say(h.backend, 'after');
      expect(h.prompts[3]).toContain('You: check docs\nVoice: B\nLet me check.');
      expect(h.prompts[3]).not.toContain('Voice: Let me check.\n');
      expect((h.prompts[3]!.match(/You: check docs/g) ?? []).length).toBe(1);
    } finally { await h.backend.close(); h.cleanup(); }
  });
});
