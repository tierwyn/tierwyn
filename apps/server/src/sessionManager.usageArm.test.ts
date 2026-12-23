import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'events';
import Database from 'better-sqlite3';
import { runMigrations } from './db/migrate.js';
import { migrations } from './db/migrations/index.js';
import { seedCatalogue, seedDefaultSettings, enableAllAgents } from './db/seed.js';
import { setDb } from './db/index.js';
import { catalogue } from './catalogue.js';
import { registry } from './registry.js';
import { createProject } from './repositories/projects.js';
import { createConversation } from './repositories/conversations.js';
import { SessionManager } from './sessionManager.js';
import type { AgentAdapter, SessionConfig } from '@tierwyn/shared';

type Emitted = { type: string; payload: Record<string, unknown> };

/** Emits a scripted sequence of NormalisedEvents from sendPrompt, then 'end'. */
class ScriptedAdapter implements AgentAdapter {
  private emitter = new EventEmitter();
  constructor(private readonly script: Emitted[]) {}
  streamEvents() { return this.emitter; }
  async start(_cfg: SessionConfig) {}
  async sendPrompt() {
    let seq = 1;
    for (const e of this.script) {
      this.emitter.emit('event', { ...e, sessionId: '', seq: seq++, ts: Date.now() } as unknown);
    }
    this.emitter.emit('end');
  }
  async stop() {}
  async listSessions() { return []; }
  async loadSession() {}
  async listModels() { return []; }
  get nativeSessionId() { return 'native-scripted'; }
}

function boot() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db, migrations);
  seedCatalogue(db);
  enableAllAgents(db);
  seedDefaultSettings(db);
  setDb(db);
  catalogue.load(db);
  const p = createProject(db, { name: 'P', rootPath: '/tmp/proj' });
  const c = createConversation(db, { projectId: p.id, title: 'C' });
  return { db, projectId: p.id, conversationId: c.id };
}

function runTurn(adapter: AgentAdapter, arm: ReturnType<typeof vi.fn>) {
  const { projectId, conversationId } = boot();
  registry.register('claude-code', () => adapter);
  const mgr = new SessionManager({ broadcast: () => {}, usageWatcher: { arm } });
  return mgr.handlePrompt({
    projectId, conversationId, agent: 'claude-code',
    model: 'claude-opus-4-8', profileId: 'claude-code:opus-4.8', text: 'go',
  }).then(async (sid) => {
    await new Promise((r) => setTimeout(r, 20));
    return sid;
  });
}

describe('SessionManager usage-watcher arming', () => {
  it('arms error_text on a quota-shaped error event', async () => {
    const arm = vi.fn();
    const adapter = new ScriptedAdapter([
      { type: 'status', payload: { status: 'running' } },
      { type: 'error', payload: { message: "You've hit your usage limit" } },
      { type: 'status', payload: { status: 'error' } },
    ]);
    await runTurn(adapter, arm);

    expect(arm).toHaveBeenCalledTimes(1);
    expect(arm.mock.calls[0][0]).toMatchObject({ reason: 'error_text' });
  });

  it('arms final_prose when the last message chunk carries quota language', async () => {
    const arm = vi.fn();
    const adapter = new ScriptedAdapter([
      { type: 'status', payload: { status: 'running' } },
      { type: 'message', payload: { chunk: 'hit your session limit', final: true } },
      { type: 'status', payload: { status: 'done' } },
    ]);
    await runTurn(adapter, arm);

    expect(arm).toHaveBeenCalledTimes(1);
    expect(arm.mock.calls[0][0]).toMatchObject({ reason: 'final_prose' });
  });

  it('arms degenerate on a done turn with no output at all', async () => {
    const arm = vi.fn();
    const adapter = new ScriptedAdapter([
      { type: 'status', payload: { status: 'running' } },
      { type: 'status', payload: { status: 'done' } },
    ]);
    await runTurn(adapter, arm);

    expect(arm).toHaveBeenCalledTimes(1);
    expect(arm.mock.calls[0][0]).toMatchObject({ reason: 'degenerate' });
  });

  it('does not arm on a benign interrupt error', async () => {
    const arm = vi.fn();
    const adapter = new ScriptedAdapter([
      { type: 'status', payload: { status: 'running' } },
      { type: 'status', payload: { status: 'error', message: 'Request interrupted by user' } },
    ]);
    await runTurn(adapter, arm);

    expect(arm).not.toHaveBeenCalled();
  });

  // [S2-8] The arming scan must run over ACCUMULATED turn prose. On a plain
  // (non-bridge) first turn there is no bridge target, so the scan used to
  // fall back to the last message chunk only — quota language split across
  // chunks, or followed by an innocuous tail, was silently missed.
  it('[S2-8] limit prose split across chunks with an innocuous tail still arms', async () => {
    const arm = vi.fn();
    const adapter = new ScriptedAdapter([
      { type: 'status', payload: { status: 'running' } },
      { type: 'message', payload: { chunk: 'You have hit your usage limit.' } },
      { type: 'message', payload: { chunk: ' Meanwhile, the weather today was quite pleasant.' } },
      { type: 'status', payload: { status: 'done' } },
    ]);
    await runTurn(adapter, arm);

    expect(arm).toHaveBeenCalledTimes(1);
    expect(arm.mock.calls[0][0]).toMatchObject({ reason: 'final_prose' });
  });

  it('[S2-8] benign split prose on a first turn does not arm', async () => {
    const arm = vi.fn();
    const adapter = new ScriptedAdapter([
      { type: 'status', payload: { status: 'running' } },
      { type: 'message', payload: { chunk: 'Refactored the parser and' } },
      { type: 'message', payload: { chunk: ' added tests. All done.' } },
      { type: 'status', payload: { status: 'done' } },
    ]);
    await runTurn(adapter, arm);

    expect(arm).not.toHaveBeenCalled();
  });
});

describe('SessionManager per-turn arming and success signal', () => {
  const running = { type: 'status', payload: { status: 'running' } };
  const done = { type: 'status', payload: { status: 'done' } };
  const failed = { type: 'status', payload: { status: 'error' } };
  const quota = { type: 'error', payload: { message: "You've hit your usage limit" } };
  const text = (chunk: string) => ({ type: 'message', payload: { chunk } });

  async function turn(adapter: AgentAdapter, extra: Record<string, unknown> = {}) {
    const { projectId, conversationId } = boot();
    registry.register('claude-code', () => adapter);
    const arm = vi.fn();
    const succeeded = vi.fn();
    const mgr = new SessionManager({ broadcast: () => {}, usageWatcher: { arm, succeeded } });
    await mgr.handlePrompt({
      projectId, conversationId, agent: 'claude-code',
      model: 'claude-opus-4-8', profileId: 'claude-code:opus-4.8', text: 'go', ...extra,
    });
    await new Promise((r) => setTimeout(r, 20));
    return { arm, succeeded, mgr, conversationId };
  }

  it('arms once, after the terminal status, with effort and options', async () => {
    const { projectId, conversationId } = boot();
    const arm = vi.fn();
    let armedBeforeTerminal = 0;
    const a = new ScriptedAdapter([]);
    a.sendPrompt = async () => {
      const emit = (e: Emitted) => a.streamEvents().emit('event', { ...e, sessionId: '', seq: 1, ts: Date.now() });
      emit(running);
      emit(quota);
      armedBeforeTerminal = arm.mock.calls.length;
      emit(failed);
      a.streamEvents().emit('end');
    };
    registry.register('claude-code', () => a);
    const mgr = new SessionManager({ broadcast: () => {}, usageWatcher: { arm } });
    await mgr.handlePrompt({
      projectId, conversationId, agent: 'claude-code', model: 'claude-opus-4-8',
      profileId: 'claude-code:opus-4.8', text: 'go', effort: 'high', options: { restricted: true },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(armedBeforeTerminal).toBe(0);
    expect(arm).toHaveBeenCalledTimes(1);
    expect(arm.mock.calls[0]![0]).toMatchObject({
      reason: 'error_text', effort: 'high', options: { restricted: true },
    });
  });

  it('arms on end when no terminal status came', async () => {
    const { arm } = await turn(new ScriptedAdapter([running, quota]));
    expect(arm).toHaveBeenCalledTimes(1);
  });

  it('arms from the adapter error emitter only for quota text', async () => {
    const emitting = (message: string) => {
      const a = new ScriptedAdapter([running]);
      a.sendPrompt = async () => { a.streamEvents().emit('error', new Error(message)); };
      return a;
    };
    expect((await turn(emitting('rate limit exceeded'))).arm).toHaveBeenCalledTimes(1);
    expect((await turn(emitting('spawn ENOENT'))).arm).not.toHaveBeenCalled();
  });

  it('arms when start() throws quota text', async () => {
    const a = new ScriptedAdapter([]);
    a.start = async () => { throw new Error('usage limit reached'); };
    const { arm } = await turn(a);
    expect(arm).toHaveBeenCalledTimes(1);
  });

  it('arms each limited turn of one session', async () => {
    const { arm, succeeded } = await turn(new ScriptedAdapter([running, quota, failed, running, quota, failed]));
    expect(arm).toHaveBeenCalledTimes(2);
    expect(succeeded).not.toHaveBeenCalled();
  });

  it('arms the limited turn and reports success for the next', async () => {
    const { arm, succeeded } = await turn(new ScriptedAdapter([running, quota, failed, running, text('ok'), done]));
    expect(arm).toHaveBeenCalledTimes(1);
    expect(succeeded).toHaveBeenCalledTimes(1);
  });

  it('two done statuses after normal prose do not arm', async () => {
    const { arm, succeeded } = await turn(new ScriptedAdapter([running, text('all fine'), done, done]));
    expect(arm).not.toHaveBeenCalled();
    expect(succeeded).toHaveBeenCalledTimes(1);
  });

  it('never reports success for quota prose, an error status or an operator stop', async () => {
    expect((await turn(new ScriptedAdapter([running, text("you've hit your usage limit"), done]))).succeeded)
      .not.toHaveBeenCalled();
    expect((await turn(new ScriptedAdapter([running, text('x'), failed]))).succeeded).not.toHaveBeenCalled();
    const interrupted = { type: 'status', payload: { status: 'done', cause: 'operator_interrupt' } };
    expect((await turn(new ScriptedAdapter([running, text('x'), interrupted]))).succeeded).not.toHaveBeenCalled();
  });
});

describe('SessionManager abandonIf', () => {
  it('starts nothing when the check inside the conversation gate says so', async () => {
    const { db, projectId, conversationId } = boot();
    const adapter = new ScriptedAdapter([]);
    const send = vi.spyOn(adapter, 'sendPrompt');
    registry.register('claude-code', () => adapter);
    const mgr = new SessionManager({ broadcast: () => {} });
    const sid = await mgr.handlePrompt({
      projectId, conversationId, agent: 'claude-code', model: 'claude-opus-4-8',
      profileId: 'claude-code:opus-4.8', text: 'go', abandonIf: () => true,
    });
    expect(sid).toBe('');
    expect(send).not.toHaveBeenCalled();
    expect(db.prepare('SELECT COUNT(*) AS n FROM sessions').get()).toEqual({ n: 0 });
  });
});
