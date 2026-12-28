import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { EventEmitter } from 'events';
import { runMigrations } from './db/migrate.js';
import { migrations } from './db/migrations/index.js';
import { seedDefaultSettings, seedCatalogue, enableAllAgents } from './db/seed.js';
import { catalogue } from './catalogue.js';
import { registry } from './registry.js';
import { setDb } from './db/index.js';
import { createProject, updateProject } from './repositories/projects.js';
import { createConversation } from './repositories/conversations.js';
import { listEventsForSession, lastAssistantText } from './repositories/events.js';
import { digestEvents } from './voiceCall/digest.js';
import type { ProjectNetInput } from './sandbox/projectLaunch.js';
import * as bwrap from './sandbox/bwrap.js';
import { SessionManager } from './sessionManager.js';
import type { AgentAdapter, NormalisedEvent } from '@tierwyn/shared';

const err = (message: string) =>
  ({ type: 'error', payload: { message }, sessionId: 's', seq: 1, ts: 1 }) as unknown as NormalisedEvent;

function decorate(record: unknown, ev: NormalisedEvent): NormalisedEvent | null {
  const mgr = new SessionManager({ broadcast: () => {} });
  return (mgr as unknown as { decorateStreamEvent(r: unknown, e: NormalisedEvent): NormalisedEvent | null })
    .decorateStreamEvent(record, ev);
}

const rec = (bridge?: { turnDenied(): string[] }) => ({
  abortController: new AbortController(),
  ...(bridge ? { superBridge: bridge } : {}),
});

describe('blocked-host error suffix', () => {
  it('appends turn-denied hosts for bridged sessions, capped at 10', () => {
    const hosts = Array.from({ length: 12 }, (_, i) => `h${i}.example.com`);
    const out = decorate(rec({ turnDenied: () => hosts }), err('boom')) as { payload: { message: string } };
    expect(out.payload.message).toContain('boom\n(network: blocked h0.example.com');
    expect(out.payload.message).toContain('h9.example.com');
    expect(out.payload.message).not.toContain('h10.example.com');
    expect(out.payload.message).toContain('sandbox allowlist');
  });

  it('leaves non-bridged and no-denial errors unchanged', () => {
    const e = err('boom');
    expect(decorate(rec(), e)).toBe(e);
    expect(decorate(rec({ turnDenied: () => [] }), e)).toBe(e);
  });
});

describe('turn-denied reset on steered/adopted turns', () => {
  it('drainAndCombine on a queued follow-up resets the bridge', async () => {
    const mgr = new SessionManager({ broadcast: () => {} });
    const m = mgr as unknown as {
      sessions: Map<string, unknown>;
      persistAndBroadcast(): void;
      mintTokenStub(): null;
      pullNextSteer(id: string): Promise<unknown>;
    };
    let resets = 0;
    m.persistAndBroadcast = () => {};
    m.mintTokenStub = () => null;
    m.sessions.set('s1', {
      id: 's1', conversationId: 'c1', agentType: 'x', steerQueue: [
        { id: 'q1', type: 'queue', text: 'next', ts: 1 },
      ],
      attachmentTempFiles: [],
      superBridge: { turnDenied: () => ['a.example.com'], resetTurnDenied: () => { resets++; } },
    });
    await m.pullNextSteer('s1');
    expect(resets).toBe(1);
  });

  it('mid-turn steer does not reset', async () => {
    const mgr = new SessionManager({ broadcast: () => {} });
    const m = mgr as unknown as {
      sessions: Map<string, unknown>;
      persistAndBroadcast(): void;
      mintTokenStub(): null;
      pullNextSteer(id: string): Promise<unknown>;
    };
    let resets = 0;
    m.persistAndBroadcast = () => {};
    m.mintTokenStub = () => null;
    m.sessions.set('s1', {
      id: 's1', conversationId: 'c1', agentType: 'x', steerQueue: [
        { id: 'q1', type: 'steer', text: 'nudge', ts: 1 },
      ],
      attachmentTempFiles: [],
      superBridge: { turnDenied: () => [], resetTurnDenied: () => { resets++; } },
    });
    await m.pullNextSteer('s1');
    expect(resets).toBe(0);
  });
});

describe('Custom project blocked-host transcript notice', () => {
  beforeEach(() => {
    bwrap._resetBwrapProbeForTests();
    vi.spyOn(bwrap, 'bwrapAvailable').mockReturnValue(true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    bwrap._resetBwrapProbeForTests();
  });

  function setupDb() {
    const db = new Database(':memory:');
    runMigrations(db, migrations);
    seedDefaultSettings(db);
    seedCatalogue(db);
    enableAllAgents(db);
    setDb(db);
    catalogue.load(db);
    return db;
  }

  it('emits one notice on done (no error event), caps at 10, does not repeat on duplicate done or next turn, and skips Assistants/Coordinator', () => {
    const mgr = new SessionManager({ broadcast: () => {} });
    const notices: string[] = [];
    const m = mgr as unknown as {
      persistAndBroadcast(cid: string, ev: NormalisedEvent): unknown;
      decorateStreamEvent(r: unknown, e: NormalisedEvent): NormalisedEvent | null;
      noteBlockedHosts(r: unknown, cid: string, sid: string, pid: string): void;
    };
    m.persistAndBroadcast = (_cid, ev) => {
      if (ev.type === 'message' && ev.sender === 'system') {
        notices.push((ev.payload as { chunk: string }).chunk);
      }
      return ev;
    };

    const blocked = Array.from({ length: 13 }, (_, i) => `b${i}.example.com`);
    const record = {
      abortController: new AbortController(),
      projectSandboxFp: '{"networkMode":"controlled"}',
      superBridge: {
        turnDenied: () => blocked,
        turnBlocked: () => blocked,
        resetTurnDenied: () => {},
      },
    };

    m.noteBlockedHosts(record, 'c1', 's1', 'claude-code:sonnet-4.6');
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain('Sandbox: blocked `b0.example.com`');
    expect(notices[0]).toContain('`b9.example.com` (and 3 more)');
    expect(notices[0]).not.toContain('b10.example.com');
    expect(notices[0]).toContain('Edit Project → Agent sandbox. Applies from the next session.');

    // Second terminal status or next turn with same hosts: no repeat.
    m.noteBlockedHosts(record, 'c1', 's1', 'claude-code:sonnet-4.6');
    expect(notices).toHaveLength(1);

    // Assistants / Coordinator have empty projectSandboxFp: no notice.
    const nonCustom = { ...record, projectSandboxFp: '', blockedNoticed: undefined };
    m.noteBlockedHosts(nonCustom, 'c2', 's2', 'claude-code:sonnet-4.6');
    expect(notices).toHaveLength(1);

    // Error suffix already reported a host: do not report it again in the notice.
    const errRec = {
      abortController: new AbortController(),
      projectSandboxFp: '{"networkMode":"controlled"}',
      superBridge: {
        turnDenied: () => ['already.example.com'],
        turnBlocked: () => ['already.example.com'],
        resetTurnDenied: () => {},
      },
    };
    m.decorateStreamEvent(errRec, err('failed'));
    m.noteBlockedHosts(errRec, 'c3', 's3', 'claude-code:sonnet-4.6');
    expect(notices).toHaveLength(1);
  });

  it('emits blocked-host notice on both prompt and command paths on status: done', async () => {
    const db = setupDb();
    const project = createProject(db, { name: 'CustomApp', rootPath: '/tmp/custom-app', sandbox: 'custom' });
    updateProject(db, project.id, {
      sandboxCustom: {
        networkMode: 'controlled',
        network: { public: false, private: false, localRules: [] },
        masks: [],
      },
    });
    const conv = createConversation(db, { projectId: project.id, title: 'c' });

    let blockedList = ['curl.example.com'];
    const emitters: EventEmitter[] = [];
    class FakeAdapter implements AgentAdapter {
      private emitter = new EventEmitter();
      constructor() { emitters.push(this.emitter); }
      streamEvents() { return this.emitter; }
      async start() {}
      async sendPrompt() {
        queueMicrotask(() => {
          this.emitter.emit('event', { type: 'status', sessionId: '', seq: 0, ts: Date.now(), payload: { status: 'done' } });
          this.emitter.emit('event', { type: 'status', sessionId: '', seq: 0, ts: Date.now(), payload: { status: 'done' } });
        });
      }
      async runCommand() {
        queueMicrotask(() => {
          this.emitter.emit('event', { type: 'status', sessionId: '', seq: 0, ts: Date.now(), payload: { status: 'done' } });
        });
      }
      async stop() {}
      async listSessions() { return []; }
      async loadSession() {}
      async listModels() { return []; }
    }
    registry.register('claude-code', () => new FakeAdapter());

    const sm = new SessionManager({
      broadcast: () => {},
      prepareProjectNet: async () => ({
        net: { proxySock: '/p', hubSock: '/h', hubPort: 8787, forwarderPath: '/fwd.mjs' },
        bridge: {
          proxySock: '/p',
          hubSock: '/h',
          runDir: '/r',
          turnDenied: () => blockedList,
          turnBlocked: () => blockedList,
          resetTurnDenied: () => {},
          close: async () => {},
        },
      }),
    });

    const sid1 = await sm.handlePrompt({
      projectId: project.id,
      conversationId: conv.id,
      agent: 'claude-code',
      model: 'claude-sonnet',
      profileId: 'claude-code:sonnet-4.6',
      text: 'hi',
    });

    await vi.waitFor(() => {
      const evs = listEventsForSession(db, sid1);
      expect(evs.some((e) => e.type === 'status' && (e.payload as { status?: string }).status === 'done')).toBe(true);
    });
    const promptNotices = listEventsForSession(db, sid1)
      .filter((e) => e.type === 'message' && e.sender === 'system' && ((e.payload as { chunk?: string }).chunk ?? '').startsWith('Sandbox: blocked'));
    expect(promptNotices).toHaveLength(1);
    expect((promptNotices[0]!.payload as { chunk: string }).chunk).toContain('`curl.example.com`');

    await sm.stopSession(conv.id, sid1);

    blockedList = ['www.cmd.example.com'];
    const sid2 = await sm.handleCommand({
      projectId: project.id,
      conversationId: conv.id,
      agent: 'claude-code',
      model: 'claude-sonnet',
      profileId: 'claude-code:sonnet-4.6',
      command: '/help',
    });

    await vi.waitFor(() => {
      const evs = listEventsForSession(db, sid2);
      expect(evs.some((e) => e.type === 'status' && (e.payload as { status?: string }).status === 'done')).toBe(true);
    });
    const cmdNotices = listEventsForSession(db, sid2)
      .filter((e) => e.type === 'message' && e.sender === 'system' && ((e.payload as { chunk?: string }).chunk ?? '').startsWith('Sandbox: blocked'));
    expect(cmdNotices).toHaveLength(1);
    expect((cmdNotices[0]!.payload as { chunk: string }).chunk).toContain('`www.cmd.example.com`');
  });

  it('blocked-host system notice does not replace the agent answer in lastAssistantText or voiceCall digestEvents (M1)', async () => {
    const db = setupDb();
    const project = createProject(db, { name: 'CustomApp', rootPath: '/tmp/custom-app', sandbox: 'custom' });
    updateProject(db, project.id, {
      sandboxCustom: {
        networkMode: 'controlled',
        network: { public: false, private: false, localRules: [] },
        masks: [],
      },
    });
    const conv = createConversation(db, { projectId: project.id, title: 'c' });

    class FakeAdapter implements AgentAdapter {
      private emitter = new EventEmitter();
      streamEvents() { return this.emitter; }
      async start() {}
      async sendPrompt() {
        queueMicrotask(() => {
          this.emitter.emit('event', {
            type: 'message', sessionId: '', seq: 0, ts: Date.now(),
            payload: { chunk: 'REAL AGENT ANSWER', final: true },
          });
          this.emitter.emit('event', {
            type: 'status', sessionId: '', seq: 0, ts: Date.now() + 10,
            payload: { status: 'done' },
          });
        });
      }
      async stop() {}
      async listSessions() { return []; }
      async loadSession() {}
      async listModels() { return []; }
    }
    registry.register('claude-code', () => new FakeAdapter());

    const sm = new SessionManager({
      broadcast: () => {},
      prepareProjectNet: async () => ({
        net: { proxySock: '/p', hubSock: '/h', hubPort: 8787, forwarderPath: '/fwd.mjs' },
        bridge: {
          proxySock: '/p',
          hubSock: '/h',
          runDir: '/r',
          turnDenied: () => ['curl.example.com'],
          turnBlocked: () => ['curl.example.com'],
          resetTurnDenied: () => {},
          close: async () => {},
        },
      }),
    });

    const sid = await sm.handlePrompt({
      projectId: project.id,
      conversationId: conv.id,
      agent: 'claude-code',
      model: 'claude-sonnet',
      profileId: 'claude-code:sonnet-4.6',
      text: 'hi',
    });

    await vi.waitFor(() => {
      const evs = listEventsForSession(db, sid);
      expect(evs.some((e) => e.type === 'status' && (e.payload as { status?: string }).status === 'done')).toBe(true);
    });

    const events = listEventsForSession(db, sid);
    expect(events.some((e) => e.type === 'message' && e.sender === 'system'
      && ((e.payload as { chunk?: string }).chunk ?? '').includes('`curl.example.com`'))).toBe(true);
    expect(lastAssistantText(db, conv.id)).toBe('REAL AGENT ANSWER');
    const digest = digestEvents(events, 'report');
    expect(digest).toContain('REAL AGENT ANSWER');
    expect(digest).not.toContain('Sandbox: blocked');
  });

  it('propagates hubPlugins from project config to prepareProjectNet on both prompt and command paths (L3)', async () => {
    const db = setupDb();
    const project = createProject(db, { name: 'CustomPlugins', rootPath: '/tmp/custom-plugins', sandbox: 'custom' });
    const conv = createConversation(db, { projectId: project.id, title: 'c' });

    class FakeAdapter implements AgentAdapter {
      private emitter = new EventEmitter();
      streamEvents() { return this.emitter; }
      async start() {}
      async sendPrompt() {
        queueMicrotask(() => {
          this.emitter.emit('event', { type: 'status', sessionId: '', seq: 0, ts: Date.now(), payload: { status: 'done' } });
        });
      }
      async runCommand() {
        queueMicrotask(() => {
          this.emitter.emit('event', { type: 'status', sessionId: '', seq: 0, ts: Date.now(), payload: { status: 'done' } });
        });
      }
      async stop() {}
      async listSessions() { return []; }
      async loadSession() {}
      async listModels() { return []; }
    }
    registry.register('claude-code', () => new FakeAdapter());

    const netInputs: ProjectNetInput[] = [];
    const sm = new SessionManager({
      broadcast: () => {},
      prepareProjectNet: async (i) => {
        netInputs.push(i);
        return {
          net: { proxySock: '/p', hubSock: '/h', hubPort: 8787, forwarderPath: '/fwd.mjs' },
          bridge: {
            proxySock: '/p',
            hubSock: '/h',
            runDir: '/r',
            turnDenied: () => [],
            turnBlocked: () => [],
            resetTurnDenied: () => {},
            close: async () => {},
          },
        };
      },
    });

    // 1. hubPlugins off: key omitted on both prompt and command paths.
    updateProject(db, project.id, {
      sandboxCustom: {
        networkMode: 'controlled',
        network: { public: false, private: false, localRules: [] },
        masks: [],
      },
    });
    const s1 = await sm.handlePrompt({
      projectId: project.id,
      conversationId: conv.id,
      agent: 'claude-code',
      model: 'claude-sonnet',
      profileId: 'claude-code:sonnet-4.6',
      text: 'off prompt',
    });
    await vi.waitFor(() => expect(netInputs).toHaveLength(1));
    expect('hubPlugins' in netInputs[0]!).toBe(false);
    await sm.stopSession(conv.id, s1);

    const s2 = await sm.handleCommand({
      projectId: project.id,
      conversationId: conv.id,
      agent: 'claude-code',
      model: 'claude-sonnet',
      profileId: 'claude-code:sonnet-4.6',
      command: '/help',
    });
    await vi.waitFor(() => expect(netInputs).toHaveLength(2));
    expect('hubPlugins' in netInputs[1]!).toBe(false);
    await sm.stopSession(conv.id, s2);

    // 2. hubPlugins on: true passed on both prompt and command paths.
    updateProject(db, project.id, {
      sandboxCustom: {
        networkMode: 'controlled',
        network: { public: false, private: false, localRules: [] },
        masks: [],
        hubPlugins: true,
      },
    });
    const s3 = await sm.handlePrompt({
      projectId: project.id,
      conversationId: conv.id,
      agent: 'claude-code',
      model: 'claude-sonnet',
      profileId: 'claude-code:sonnet-4.6',
      text: 'on prompt',
    });
    await vi.waitFor(() => expect(netInputs).toHaveLength(3));
    expect(netInputs[2]!.hubPlugins).toBe(true);
    await sm.stopSession(conv.id, s3);

    const s4 = await sm.handleCommand({
      projectId: project.id,
      conversationId: conv.id,
      agent: 'claude-code',
      model: 'claude-sonnet',
      profileId: 'claude-code:sonnet-4.6',
      command: '/help',
    });
    await vi.waitFor(() => expect(netInputs).toHaveLength(4));
    expect(netInputs[3]!.hubPlugins).toBe(true);
    await sm.stopSession(conv.id, s4);
  });
});
