import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { EventEmitter } from 'events';
import { runMigrations } from './db/migrate.js';
import { migrations } from './db/migrations/index.js';
import { seedDefaultSettings, seedCatalogue, enableAllAgents } from './db/seed.js';
import { catalogue } from './catalogue.js';
import { registry } from './registry.js';
import { setDb } from './db/index.js';
import { createProject } from './repositories/projects.js';
import { createConversation } from './repositories/conversations.js';
import { ensureDefaultSuper, superWorkspaceDir, updateSuper } from './repositories/super.js';
import { SessionManager } from './sessionManager.js';
import type { SuperBridge } from './super/bridge.js';
import type { SuperSandboxLaunch } from './sandbox/bwrap.js';
import type { AgentAdapter, SessionConfig } from '@tierwyn/shared';

function mockLaunch() {
  const close = vi.fn(async () => {});
  const launch: SuperSandboxLaunch = {
    spec: { workspace: '/ws', agentType: 'claude-code', dummyHome: '/dummy-home', roProjects: [], proxySock: '/p', hubSock: '/h' },
    hubPort: 8788,
    forwarderPath: '/fwd.mjs',
  };
  const bridge: SuperBridge = { proxySock: '/p', hubSock: '/h', runDir: '/r', close, turnDenied: vi.fn(() => []), turnBlocked: vi.fn(() => []), resetTurnDenied: vi.fn() };
  return {
    close,
    launch,
    prepare: vi.fn(async () => ({ launch, bridge })),
  };
}

describe('SessionManager Super Phase 2 fresh wakeups', () => {
  let db: Database.Database;
  let dataDir: string;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db, migrations);
    seedDefaultSettings(db);
    seedCatalogue(db);
    enableAllAgents(db);
    setDb(db);
    catalogue.load(db);
    dataDir = mkdtempSync(join(tmpdir(), 'tierwyn-super-fresh-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('7. starts a Super conversation fresh (no nativeSessionId) with full preamble + STATE.md when idleResetMinutes is 0 even with a prior native session', async () => {
    const superAgent = ensureDefaultSuper(db, dataDir)!;
    updateSuper(db, superAgent.id, {
      profileId: 'claude-code:sonnet-4.6',
      enabled: true,
      settings: { idleResetMinutes: 0 },
    });
    const superConv = { id: superAgent.conversationId! };
    writeFileSync(join(superWorkspaceDir(dataDir, superAgent.id), 'STATE.md'), 'Remember alpha', 'utf8');

    // Insert a prior session with an available native session id and preamble_fp
    const now = Date.now() - 60_000;
    db.prepare(
      `INSERT INTO sessions (id, conversation_id, agent_id, agent_model_id, native_session_id, created_at, updated_at, preamble_fp)
       VALUES (?, ?, 'claude-code', 'claude-code:sonnet-4.6', 'native-super-1', ?, ?, ?)`,
    ).run('prior-super-sess', superConv.id, now, now, `super:deadbeef1234:${now}:0`);

    const started: SessionConfig[] = [];
    const prompts: string[] = [];
    registry.register('claude-code', () => {
      const emitter = new EventEmitter();
      const adapter: AgentAdapter = {
        streamEvents() { return emitter; },
        async start(cfg: SessionConfig) { started.push(cfg); },
        async sendPrompt(text: string) {
          prompts.push(text);
          emitter.emit('event', { type: 'status', payload: { status: 'running' }, sessionId: '', seq: 1, ts: Date.now() });
          emitter.emit('event', { type: 'status', payload: { status: 'done' }, sessionId: '', seq: 2, ts: Date.now() });
          emitter.emit('end');
        },
        async stop() { emitter.emit('end'); },
        async isNativeSessionAvailable(id: string) { return id === 'native-super-1'; },
        async listSessions() {
          return [{ nativeSessionId: 'native-super-1', cwd: superWorkspaceDir(dataDir, superAgent.id), updatedAt: now }];
        },
        async loadSession() {},
        async listModels() { return []; },
      };
      return adapter;
    });

    const sm = new SessionManager({
      broadcast: () => {},
      getDb: () => db,
      dataDir,
      prepareSuperLaunch: mockLaunch().prepare,
    } as never);

    await sm.handlePrompt({
      projectId: superAgent.projectId,
      conversationId: superConv.id,
      agent: 'claude-code',
      model: 'claude-sonnet',
      profileId: 'claude-code:sonnet-4.6',
      text: 'check status',
    });

    await vi.waitFor(() => expect(prompts.length).toBeGreaterThan(0));
    expect(started[0]?.nativeSessionId).toBeUndefined();
    expect(prompts[0]).toContain('You are the Coordinator');
    expect(prompts[0]).toContain('Durable state: your workspace is your memory');
    expect(prompts[0]).toContain('Remember alpha');
    expect(prompts[0]).not.toContain('Coordinator session continues.');
  });

  it('8. stops a parked Super session instead of adopting it when idleResetMinutes is 0, even with matching grant fp', async () => {
    const superAgent = ensureDefaultSuper(db, dataDir)!;
    updateSuper(db, superAgent.id, {
      profileId: 'claude-code:sonnet-4.6',
      enabled: true,
      settings: { idleResetMinutes: 0 },
    });
    const superConv = { id: superAgent.conversationId! };

    const startedAdapters: { stopCalled: boolean; startCount: number; promptCount: number }[] = [];
    registry.register('claude-code', () => {
      const emitter = new EventEmitter();
      const state = { stopCalled: false, startCount: 0, promptCount: 0 };
      const adapter: AgentAdapter = {
        streamEvents() { return emitter; },
        async start() {
          state.startCount++;
          startedAdapters.push(state);
        },
        async sendPrompt() {
          state.promptCount++;
          // Emit done WITHOUT emitting 'end' so the session remains parked (hold-open)
          emitter.emit('event', { type: 'status', payload: { status: 'running' }, sessionId: '', seq: 1, ts: Date.now() });
          emitter.emit('event', { type: 'message', payload: { chunk: 'ok', final: true }, sessionId: '', seq: 2, ts: Date.now() });
          emitter.emit('event', { type: 'status', payload: { status: 'done' }, sessionId: '', seq: 3, ts: Date.now() });
        },
        async stop() {
          state.stopCalled = true;
          emitter.emit('end');
        },
        async listSessions() { return []; },
        async loadSession() {},
        async listModels() { return []; },
      };
      return adapter;
    });

    const sm = new SessionManager({
      broadcast: () => {},
      getDb: () => db,
      dataDir,
      prepareSuperLaunch: mockLaunch().prepare,
    } as never);

    const firstId = await sm.handlePrompt({
      projectId: superAgent.projectId,
      conversationId: superConv.id,
      agent: 'claude-code',
      model: 'claude-sonnet',
      profileId: 'claude-code:sonnet-4.6',
      text: 'wake 1',
    });
    await vi.waitFor(() => expect(startedAdapters[0]?.promptCount).toBe(1));

    const secondId = await sm.handlePrompt({
      projectId: superAgent.projectId,
      conversationId: superConv.id,
      agent: 'claude-code',
      model: 'claude-sonnet',
      profileId: 'claude-code:sonnet-4.6',
      text: 'wake 2',
    });
    await vi.waitFor(() => expect(startedAdapters.length).toBe(2));
    await vi.waitFor(() => expect(startedAdapters[1]?.promptCount).toBe(1));

    expect(secondId).not.toBe(firstId);
    expect(startedAdapters[0]?.stopCalled).toBe(true);
  });

  it('9. steers a live in-flight Super turn instead of stopping it', async () => {
    const superAgent = ensureDefaultSuper(db, dataDir)!;
    updateSuper(db, superAgent.id, { profileId: 'claude-code:sonnet-4.6', enabled: true });
    const superConv = { id: superAgent.conversationId! };

    let stopCalled = false;
    let startCount = 0;
    registry.register('claude-code', () => {
      const emitter = new EventEmitter();
      const adapter: AgentAdapter = {
        streamEvents() { return emitter; },
        async start() { startCount++; },
        async sendPrompt() {
          // Stay running (live in-flight turn)
          emitter.emit('event', { type: 'status', payload: { status: 'running' }, sessionId: '', seq: 1, ts: Date.now() });
        },
        async stop() {
          stopCalled = true;
          emitter.emit('end');
        },
        async listSessions() { return []; },
        async loadSession() {},
        async listModels() { return []; },
      };
      return adapter;
    });

    const sm = new SessionManager({
      broadcast: () => {},
      getDb: () => db,
      dataDir,
      prepareSuperLaunch: mockLaunch().prepare,
    } as never);
    const steerSpy = vi.spyOn(sm, 'steerSession');

    const firstId = await sm.handlePrompt({
      projectId: superAgent.projectId,
      conversationId: superConv.id,
      agent: 'claude-code',
      model: 'claude-sonnet',
      profileId: 'claude-code:sonnet-4.6',
      text: 'initial request',
    });
    await vi.waitFor(() => expect(sm.inFlightSessionForConversation(superConv.id)?.id).toBe(firstId));

    const secondId = await sm.handlePrompt({
      projectId: superAgent.projectId,
      conversationId: superConv.id,
      agent: 'claude-code',
      model: 'claude-sonnet',
      profileId: 'claude-code:sonnet-4.6',
      text: 'mid-turn clarification',
    });

    expect(secondId).toBe(firstId);
    expect(stopCalled).toBe(false);
    expect(startCount).toBe(1);
    expect(steerSpy).toHaveBeenCalledWith(
      firstId,
      'mid-turn clarification',
      undefined,
      expect.any(Object),
    );
  });

  it('10. leaves non-Super conversations unchanged (native resume still chosen)', async () => {
    const regularProj = createProject(db, { name: 'RegularApp', rootPath: dataDir });
    const regularConv = createConversation(db, { projectId: regularProj.id, title: 'Normal thread' });

    const now = Date.now() - 60_000;
    db.prepare(
      `INSERT INTO sessions (id, conversation_id, agent_id, agent_model_id, native_session_id, created_at, updated_at)
       VALUES (?, ?, 'claude-code', 'claude-code:sonnet-4.6', 'native-regular-1', ?, ?)`,
    ).run('prior-regular-sess', regularConv.id, now, now);

    const started: SessionConfig[] = [];
    registry.register('claude-code', () => {
      const emitter = new EventEmitter();
      const adapter: AgentAdapter = {
        streamEvents() { return emitter; },
        async start(cfg: SessionConfig) { started.push(cfg); },
        async sendPrompt() {
          emitter.emit('event', { type: 'status', payload: { status: 'running' }, sessionId: '', seq: 1, ts: Date.now() });
          emitter.emit('event', { type: 'status', payload: { status: 'done' }, sessionId: '', seq: 2, ts: Date.now() });
          emitter.emit('end');
        },
        async stop() { emitter.emit('end'); },
        async isNativeSessionAvailable(id: string) { return id === 'native-regular-1'; },
        async listSessions() {
          return [{ nativeSessionId: 'native-regular-1', cwd: dataDir, updatedAt: now }];
        },
        async loadSession() {},
        async listModels() { return []; },
      };
      return adapter;
    });

    const sm = new SessionManager({
      broadcast: () => {},
      getDb: () => db,
      dataDir,
    } as never);

    await sm.handlePrompt({
      projectId: regularProj.id,
      conversationId: regularConv.id,
      agent: 'claude-code',
      model: 'claude-sonnet',
      profileId: 'claude-code:sonnet-4.6',
      text: 'continue please',
    });

    await vi.waitFor(() => expect(started.length).toBe(1));
    expect(started[0]?.nativeSessionId).toBe('native-regular-1');
  });
});
