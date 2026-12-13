import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { EventEmitter } from 'events';
import { runMigrations } from './db/migrate.js';
import { migrations } from './db/migrations/index.js';
import { seedDefaultSettings, seedCatalogue, enableAllAgents } from './db/seed.js';
import { catalogue } from './catalogue.js';
import { registry, type AdapterFactoryOpts } from './registry.js';
import { setDb } from './db/index.js';
import { createConversation, deleteConversation, getConversation, setConversationCapabilityProfile, setConversationMcpServers } from './repositories/conversations.js';
import * as compactionRunner from './compaction/runner.js';
import { createProject } from './repositories/projects.js';
import { createIsolatedProject, isolatedSpaceDir, setGrants, setIsolatedArchived } from './repositories/isolated.js';
import { saveTemplate, updateCompactionSettings, updateGlobalTasksSettings, updateGeneralSettings, updatePrivateAssistantsGlobal } from './repositories/settings.js';
import { upsertMcpServer } from './mcp/registry.js';
import { validateMcpServerInput } from '@tierwyn/shared';
import { SessionManager } from './sessionManager.js';
import { getLiveTokenForConversation, peekSpawnToken } from './spawn/tokens.js';
import { IsolatedError } from './sandbox/isolatedLaunch.js';
import { listEventsForConversation } from './repositories/events.js';
import type { IsolatedSandboxLaunch } from './sandbox/bwrap.js';
import type { NetBridge } from './sandbox/netBridge.js';
import type { AgentAdapter, SessionConfig } from '@tierwyn/shared';

describe('sessionManager isolated entitlement', () => {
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
    const now = Date.now();
    db.prepare(`INSERT OR IGNORE INTO agents (id, type, label, created_at) VALUES ('pi', 'pi', 'Pi', ?)`).run(now);
    db.prepare(
      `INSERT OR IGNORE INTO agent_models (id, agent_id, model_name, label, enabled_flag, created_at)
       VALUES ('pi:test', 'pi', 'test', 'Pi test', 1, ?)`,
    ).run(now);
    catalogue.load(db);
    dataDir = mkdtempSync(join(tmpdir(), 'tierwyn-iso-sess-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  function fakeAdapter(captured: string[] = [], started: SessionConfig[] = []): AgentAdapter {
    const emitter = new EventEmitter();
    return {
      streamEvents() { return emitter; },
      async start(cfg: SessionConfig) { started.push(cfg); },
      async sendPrompt(text: string) { captured.push(text); },
      async stop() { emitter.emit('end'); },
      async listSessions() { return []; },
      async loadSession() {},
      async listModels() { return []; },
    };
  }

  function mockLaunch() {
    const close = vi.fn(async () => {});
    const launch: IsolatedSandboxLaunch = {
      spec: { space: '/ws', workspace: '/ws', agentType: 'claude-code', dummyHome: '/dummy-home', roProjects: [], proxySock: '/p', hubSock: '/h' },
      hubPort: 8788,
      forwarderPath: '/fwd.mjs',
    };
    const bridge: NetBridge = { proxySock: '/p', hubSock: '/h', runDir: '/r', close };
    return {
      close,
      launch,
      prepare: vi.fn(async () => ({ launch, bridge })),
    };
  }

  it('mints {plugin, memory} without a template and never schedule/mesh/tasks', async () => {
    updateCompactionSettings(db, { meshMessaging: 'tree' });
    updateGlobalTasksSettings(db, { enabled: true, scope: 'all' });
    updateGeneralSettings(db, { memories: true });
    const asst = createIsolatedProject(db, dataDir, { name: 'Research' });
    const conv = createConversation(db, { projectId: asst.id, title: 'chat' });
    const captured: string[] = [];
    const ml = mockLaunch();
    registry.register('claude-code', () => fakeAdapter(captured));
    const sm = new SessionManager({
      broadcast: () => {},
      getDb: () => db,
      dataDir,
      prepareAssistantLaunch: ml.prepare,
    } as never);

    await sm.handlePrompt({
      projectId: asst.id,
      conversationId: conv.id,
      agent: 'claude-code',
      model: 'claude-sonnet',
      profileId: 'claude-code:sonnet-4.6',
      text: 'hello',
    });

    await vi.waitFor(() => expect(getLiveTokenForConversation(conv.id)).toBeTruthy());
    const tok = getLiveTokenForConversation(conv.id)!;
    const peeked = peekSpawnToken(tok.token)!;
    expect([...peeked.scope].sort()).toEqual(['memory', 'plugin']);
    expect(peeked.scope.has('schedule')).toBe(false);
    expect(peeked.scope.has('mesh')).toBe(false);
    expect(peeked.scope.has('tasks')).toBe(false);
    expect(captured.some((t) => t.includes('Your sandbox') || t.includes('Private Assistant'))).toBe(true);
    expect(captured.some((t) => t.includes('schedules/agent'))).toBe(false);
  });

  it('mints {plugin, memory, spawn} with an isolatable template', async () => {
    const asst = createIsolatedProject(db, dataDir, { name: 'Research' });
    saveTemplate(db, { name: 'iso-team', roles: [{ role: 'impl', profileId: 'claude-code:sonnet-4.6', when: 'x' }] });
    const conv = createConversation(db, { projectId: asst.id, title: 'chat', templateName: 'iso-team' });
    const ml = mockLaunch();
    registry.register('claude-code', () => fakeAdapter([]));
    const sm = new SessionManager({
      broadcast: () => {},
      getDb: () => db,
      dataDir,
      prepareAssistantLaunch: ml.prepare,
    } as never);

    await sm.handlePrompt({
      projectId: asst.id,
      conversationId: conv.id,
      agent: 'claude-code',
      model: 'claude-sonnet',
      profileId: 'claude-code:sonnet-4.6',
      text: 'hello',
    });

    await vi.waitFor(() => expect(getLiveTokenForConversation(conv.id)).toBeTruthy());
    const peeked = peekSpawnToken(getLiveTokenForConversation(conv.id)!.token)!;
    expect([...peeked.scope].sort()).toEqual(['memory', 'plugin', 'spawn']);
  });

  it('passes isolated launch to the factory, lockdown when public off, MCP off', async () => {
    const asst = createIsolatedProject(db, dataDir, { name: 'Research' });
    const conv = createConversation(db, { projectId: asst.id, title: 'chat' });
    const ml = mockLaunch();
    const capturedOpts: AdapterFactoryOpts[] = [];
    const started: SessionConfig[] = [];
    registry.register('claude-code', (opts) => {
      capturedOpts.push(opts ?? {});
      return fakeAdapter([], started);
    });
    const sm = new SessionManager({
      broadcast: () => {},
      getDb: () => db,
      dataDir,
      prepareAssistantLaunch: ml.prepare,
    } as never);

    await sm.handlePrompt({
      projectId: asst.id,
      conversationId: conv.id,
      agent: 'claude-code',
      model: 'claude-sonnet',
      profileId: 'claude-code:sonnet-4.6',
      text: 'hello',
    });

    await vi.waitFor(() => expect(started.length).toBeGreaterThan(0));
    expect(capturedOpts[0]?.sandbox).toBe(true);
    expect(capturedOpts[0]?.isolated).toEqual(ml.launch);
    expect(started[0]?.disableNativeMcp).toBe(true);
    expect(started[0]?.mcpServers).toBeUndefined();
    expect(started[0]?.superLockdown).toBe(true);
  });

  it('lockdown is false when public internet is on', async () => {
    const asst = createIsolatedProject(db, dataDir, {
      name: 'Research',
      isolation: { network: { public: true, private: false, localRules: [] }, masks: [] },
    });
    const conv = createConversation(db, { projectId: asst.id, title: 'chat' });
    const ml = mockLaunch();
    const started: SessionConfig[] = [];
    registry.register('claude-code', () => fakeAdapter([], started));
    const sm = new SessionManager({
      broadcast: () => {},
      getDb: () => db,
      dataDir,
      prepareAssistantLaunch: ml.prepare,
    } as never);

    await sm.handlePrompt({
      projectId: asst.id,
      conversationId: conv.id,
      agent: 'claude-code',
      model: 'claude-sonnet',
      profileId: 'claude-code:sonnet-4.6',
      text: 'hello',
    });

    await vi.waitFor(() => expect(started.length).toBeGreaterThan(0));
    expect(started[0]?.superLockdown).toBeFalsy();
  });

  it('allows pi under prompt mode when allowBypassOnly is true', async () => {
    updateCompactionSettings(db, { interactionMode: 'prompt' });
    const asst = createIsolatedProject(db, dataDir, { name: 'Research' });
    const conv = createConversation(db, { projectId: asst.id, title: 'chat' });
    const ml = mockLaunch();
    const piProfile = catalogue.getProfile('pi:test');
    expect(piProfile).toBeTruthy();
    registry.register('pi', () => fakeAdapter([]));
    const sm = new SessionManager({
      broadcast: () => {},
      getDb: () => db,
      dataDir,
      prepareAssistantLaunch: ml.prepare,
    } as never);

    await expect(sm.handlePrompt({
      projectId: asst.id,
      conversationId: conv.id,
      agent: 'pi',
      model: piProfile!.model,
      profileId: piProfile!.id,
      text: 'hello',
      interactionMode: 'prompt',
    })).resolves.toBeTruthy();
  });

  it('rejects pi under prompt mode when allowBypassOnly is false', async () => {
    updatePrivateAssistantsGlobal(db, { allowBypassOnly: false });
    const asst = createIsolatedProject(db, dataDir, { name: 'Research' });
    const conv = createConversation(db, { projectId: asst.id, title: 'chat' });
    const piProfile = catalogue.getProfile('pi:test')!;
    registry.register('pi', () => fakeAdapter([]));
    const sm = new SessionManager({
      broadcast: () => {},
      getDb: () => db,
      dataDir,
      prepareAssistantLaunch: mockLaunch().prepare,
    } as never);

    await expect(sm.handlePrompt({
      projectId: asst.id,
      conversationId: conv.id,
      agent: 'pi',
      model: piProfile!.model,
      profileId: piProfile!.id,
      text: 'hello',
      interactionMode: 'prompt',
    })).rejects.toThrow(/does not support permission mode/);
  });

  it('emits an error event when launch fails instead of throwing', async () => {
    const asst = createIsolatedProject(db, dataDir, { name: 'Research' });
    const conv = createConversation(db, { projectId: asst.id, title: 'chat' });
    const factory = vi.fn(() => fakeAdapter([]));
    registry.register('claude-code', factory);
    const sm = new SessionManager({
      broadcast: () => {},
      getDb: () => db,
      dataDir,
      prepareAssistantLaunch: async () => { throw new IsolatedError('isolated_sandbox_unavailable', 'bwrap missing'); },
    } as never);

    const sessionId = await sm.handlePrompt({
      projectId: asst.id,
      conversationId: conv.id,
      agent: 'claude-code',
      model: 'claude-sonnet',
      profileId: 'claude-code:sonnet-4.6',
      text: 'hello',
    });

    expect(factory).not.toHaveBeenCalled();
    expect(sessionId).toBeTruthy();
    await vi.waitFor(() => {
      const events = listEventsForConversation(db, conv.id);
      return events.some((e) => e.type === 'error'
        && String((e.payload as { message?: string }).message).includes('Private Assistant sandbox unavailable'));
    });
  });

  it('second sequential handlePrompt preserves native session (preserveSession: true)', async () => {
    const asst = createIsolatedProject(db, dataDir, { name: 'Research' });
    const conv = createConversation(db, { projectId: asst.id, title: 'chat' });
    const ml = mockLaunch();
    const emitter = new EventEmitter();
    const adapter: AgentAdapter = {
      streamEvents() { return emitter; },
      get nativeSessionId() { return 'native-iso-1'; },
      async start() {},
      async sendPrompt() {
        emitter.emit('event', { type: 'status', payload: { status: 'running' }, sessionId: '', seq: 1, ts: Date.now() });
        emitter.emit('event', { type: 'status', payload: { status: 'done' }, sessionId: '', seq: 2, ts: Date.now() });
        emitter.emit('end');
      },
      async stop() { emitter.emit('end'); },
      async listSessions() { return []; },
      async loadSession() {},
      async listModels() { return []; },
    };
    registry.register('claude-code', () => adapter);
    const sm = new SessionManager({
      broadcast: () => {},
      getDb: () => db,
      dataDir,
      prepareAssistantLaunch: ml.prepare,
    } as never);

    const prompt = {
      projectId: asst.id,
      conversationId: conv.id,
      agent: 'claude-code' as const,
      model: 'claude-sonnet',
      profileId: 'claude-code:sonnet-4.6',
    };
    await sm.handlePrompt({ ...prompt, text: 'first' });
    await vi.waitFor(() => expect(ml.prepare).toHaveBeenCalledTimes(1));
    expect(ml.prepare.mock.calls[0]![1]).toEqual(expect.objectContaining({ preserveSession: false }));
    await vi.waitFor(() => {
      const events = listEventsForConversation(db, conv.id);
      return events.some((e) => e.type === 'status' && (e.payload as { status?: string }).status === 'done');
    });
    await vi.waitFor(() => expect(sm.inFlightSessionForConversation(conv.id)).toBeUndefined());

    await sm.handlePrompt({ ...prompt, text: 'second' });
    await vi.waitFor(() => expect(ml.prepare).toHaveBeenCalledTimes(2));
    expect(ml.prepare.mock.calls[1]![1]).toEqual(expect.objectContaining({ preserveSession: true }));
  });

  it('failed launch (no native id) between two good ones still preserves the prior native session dir', async () => {
    const asst = createIsolatedProject(db, dataDir, { name: 'Research' });
    const conv = createConversation(db, { projectId: asst.id, title: 'chat' });
    const ml = mockLaunch();
    const emitter = new EventEmitter();
    const adapter: AgentAdapter = {
      streamEvents() { return emitter; },
      get nativeSessionId() { return 'native-iso-1'; },
      async start() {},
      async sendPrompt() {
        emitter.emit('event', { type: 'status', payload: { status: 'running' }, sessionId: '', seq: 1, ts: Date.now() });
        emitter.emit('event', { type: 'status', payload: { status: 'done' }, sessionId: '', seq: 2, ts: Date.now() });
        emitter.emit('end');
      },
      async stop() { emitter.emit('end'); },
      async listSessions() { return []; },
      async loadSession() {},
      async listModels() { return []; },
    };
    registry.register('claude-code', () => adapter);
    let launches = 0;
    const sm = new SessionManager({
      broadcast: () => {},
      getDb: () => db,
      dataDir,
      prepareAssistantLaunch: async (...args: unknown[]) => {
        launches += 1;
        if (launches === 2) throw new IsolatedError('isolated_sandbox_unavailable', 'bwrap missing');
        return ml.prepare(...(args as Parameters<typeof ml.prepare>));
      },
    } as never);

    const prompt = {
      projectId: asst.id,
      conversationId: conv.id,
      agent: 'claude-code' as const,
      model: 'claude-sonnet',
      profileId: 'claude-code:sonnet-4.6',
    };
    await sm.handlePrompt({ ...prompt, text: 'first' });
    await vi.waitFor(() => {
      const events = listEventsForConversation(db, conv.id);
      return events.some((e) => e.type === 'status' && (e.payload as { status?: string }).status === 'done');
    });
    await vi.waitFor(() => expect(sm.inFlightSessionForConversation(conv.id)).toBeUndefined());

    await sm.handlePrompt({ ...prompt, text: 'failed' });
    await vi.waitFor(() => {
      const events = listEventsForConversation(db, conv.id);
      return events.some((e) => e.type === 'error'
        && String((e.payload as { message?: string }).message).includes('Private Assistant sandbox unavailable'));
    });

    await sm.handlePrompt({ ...prompt, text: 'third' });
    await vi.waitFor(() => expect(launches).toBe(3));
    expect(ml.prepare.mock.calls[1]![1]).toEqual(expect.objectContaining({ preserveSession: true }));
  });

  it('isolated handlePrompt builds a tool-free summariser with no cwd', async () => {
    const asst = createIsolatedProject(db, dataDir, { name: 'Research' });
    const conv = createConversation(db, { projectId: asst.id, title: 'chat' });
    const ml = mockLaunch();
    const spy = vi.spyOn(compactionRunner, 'makeAdapterRunner');
    registry.register('claude-code', () => fakeAdapter([]));
    const sm = new SessionManager({
      broadcast: () => {},
      getDb: () => db,
      dataDir,
      prepareAssistantLaunch: ml.prepare,
    } as never);

    await sm.handlePrompt({
      projectId: asst.id,
      conversationId: conv.id,
      agent: 'claude-code',
      model: 'claude-sonnet',
      profileId: 'claude-code:sonnet-4.6',
      text: 'hello',
    });

    await vi.waitFor(() => expect(spy).toHaveBeenCalled());
    expect(spy).toHaveBeenCalledWith(expect.objectContaining({ toolFreeOnly: true, cwd: undefined }));
  });

  it('isolated handleCommand builds a tool-free summariser with no cwd', async () => {
    const asst = createIsolatedProject(db, dataDir, { name: 'Research' });
    const conv = createConversation(db, { projectId: asst.id, title: 'chat' });
    const ml = mockLaunch();
    const spy = vi.spyOn(compactionRunner, 'makeAdapterRunner');
    registry.register('claude-code', () => fakeAdapter([]));
    const sm = new SessionManager({
      broadcast: () => {},
      getDb: () => db,
      dataDir,
      prepareAssistantLaunch: ml.prepare,
    } as never);

    await sm.handleCommand({
      projectId: asst.id,
      conversationId: conv.id,
      agent: 'claude-code',
      model: 'claude-sonnet',
      profileId: 'claude-code:sonnet-4.6',
      name: 'status',
      args: 'check',
    });

    await vi.waitFor(() => expect(spy).toHaveBeenCalled());
    expect(spy).toHaveBeenCalledWith(expect.objectContaining({ toolFreeOnly: true, cwd: undefined }));
  });

  it('refuses launch when capabilityProfile flips during prepareAssistantLaunch await (N-2)', async () => {
    const asst = createIsolatedProject(db, dataDir, { name: 'Research' });
    const conv = createConversation(db, { projectId: asst.id, title: 'chat' });
    const close = vi.fn(async () => {});
    const launch: IsolatedSandboxLaunch = {
      spec: { space: '/ws', workspace: '/ws', agentType: 'claude-code', dummyHome: '/dummy-home', roProjects: [], proxySock: '/p', hubSock: '/h' },
      hubPort: 8788,
      forwarderPath: '/fwd.mjs',
    };
    const bridge: NetBridge = { proxySock: '/p', hubSock: '/h', runDir: '/r', close };
    const factory = vi.fn(() => fakeAdapter([]));
    registry.register('claude-code', factory);
    const sm = new SessionManager({
      broadcast: () => {},
      getDb: () => db,
      dataDir,
      prepareAssistantLaunch: async () => {
        setConversationCapabilityProfile(db, conv.id, 'all');
        return { launch, bridge };
      },
    } as never);

    await sm.handlePrompt({
      projectId: asst.id,
      conversationId: conv.id,
      agent: 'claude-code',
      model: 'claude-sonnet',
      profileId: 'claude-code:sonnet-4.6',
      text: 'hello',
    });

    expect(factory).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalled();
    await vi.waitFor(() => {
      const events = listEventsForConversation(db, conv.id);
      return events.some((e) => e.type === 'error'
        && String((e.payload as { message?: string }).message).toLowerCase().includes('changed'));
    });
  });

  it('refuses launch when the conversation is deleted during prepareAssistantLaunch await (N-10)', async () => {
    const asst = createIsolatedProject(db, dataDir, { name: 'Research' });
    const conv = createConversation(db, { projectId: asst.id, title: 'chat' });
    const close = vi.fn(async () => {});
    const launch: IsolatedSandboxLaunch = {
      spec: { space: '/ws', workspace: '/ws', agentType: 'claude-code', dummyHome: '/dummy-home', roProjects: [], proxySock: '/p', hubSock: '/h' },
      hubPort: 8788,
      forwarderPath: '/fwd.mjs',
    };
    const bridge: NetBridge = { proxySock: '/p', hubSock: '/h', runDir: '/r', close };
    const factory = vi.fn(() => fakeAdapter([]));
    registry.register('claude-code', factory);
    const sm = new SessionManager({
      broadcast: () => {},
      getDb: () => db,
      dataDir,
      prepareAssistantLaunch: async () => {
        deleteConversation(db, conv.id);
        return { launch, bridge };
      },
    } as never);

    await sm.handlePrompt({
      projectId: asst.id,
      conversationId: conv.id,
      agent: 'claude-code',
      model: 'claude-sonnet',
      profileId: 'claude-code:sonnet-4.6',
      text: 'hello',
    });

    expect(factory).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalled();
    expect(getConversation(db, conv.id)).toBeUndefined();
  });

  it('refuses launch when archived flips during prepareAssistantLaunch await (I-4)', async () => {
    const asst = createIsolatedProject(db, dataDir, { name: 'Research' });
    const conv = createConversation(db, { projectId: asst.id, title: 'chat' });
    const close = vi.fn(async () => {});
    const launch: IsolatedSandboxLaunch = {
      spec: { space: '/ws', workspace: '/ws', agentType: 'claude-code', dummyHome: '/dummy-home', roProjects: [], proxySock: '/p', hubSock: '/h' },
      hubPort: 8788,
      forwarderPath: '/fwd.mjs',
    };
    const bridge: NetBridge = { proxySock: '/p', hubSock: '/h', runDir: '/r', close };
    const factory = vi.fn(() => fakeAdapter([]));
    registry.register('claude-code', factory);
    const sm = new SessionManager({
      broadcast: () => {},
      getDb: () => db,
      dataDir,
      prepareAssistantLaunch: async () => {
        setIsolatedArchived(db, asst.id, true);
        return { launch, bridge };
      },
    } as never);

    await sm.handlePrompt({
      projectId: asst.id,
      conversationId: conv.id,
      agent: 'claude-code',
      model: 'claude-sonnet',
      profileId: 'claude-code:sonnet-4.6',
      text: 'hello',
    });

    expect(factory).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalled();
    await vi.waitFor(() => {
      const events = listEventsForConversation(db, conv.id);
      return events.some((e) => e.type === 'error'
        && String((e.payload as { message?: string }).message).toLowerCase().includes('archived'));
    });
  });

  it('handleCommand on an isolated project takes the isolated launch path', async () => {
    const asst = createIsolatedProject(db, dataDir, { name: 'Research' });
    const conv = createConversation(db, { projectId: asst.id, title: 'chat' });
    const ml = mockLaunch();
    const capturedOpts: AdapterFactoryOpts[] = [];
    const started: SessionConfig[] = [];
    registry.register('claude-code', (opts) => {
      capturedOpts.push(opts ?? {});
      return fakeAdapter([], started);
    });
    const sm = new SessionManager({
      broadcast: () => {},
      getDb: () => db,
      dataDir,
      prepareAssistantLaunch: ml.prepare,
    } as never);

    await sm.handleCommand({
      projectId: asst.id,
      conversationId: conv.id,
      agent: 'claude-code',
      model: 'claude-sonnet',
      profileId: 'claude-code:sonnet-4.6',
      name: 'status',
      args: 'check',
    });

    await vi.waitFor(() => expect(ml.prepare).toHaveBeenCalled());
    expect(capturedOpts[0]?.isolated).toEqual(ml.launch);
    expect(started[0]?.disableNativeMcp).toBe(true);
  });

  it('wake/reissue mints an isolated stub (not schedule)', async () => {
    const asst = createIsolatedProject(db, dataDir, { name: 'Research' });
    const conv = createConversation(db, { projectId: asst.id, title: 'chat' });
    const ml = mockLaunch();
    const captured: string[] = [];
    registry.register('claude-code', () => fakeAdapter(captured));
    const sm = new SessionManager({
      broadcast: () => {},
      getDb: () => db,
      dataDir,
      prepareAssistantLaunch: ml.prepare,
    } as never);

    await sm.handlePrompt({
      projectId: asst.id,
      conversationId: conv.id,
      agent: 'claude-code',
      model: 'claude-sonnet',
      profileId: 'claude-code:sonnet-4.6',
      text: 'hello',
    });
    await vi.waitFor(() => expect(getLiveTokenForConversation(conv.id)).toBeTruthy());
    const result = await sm.reissueSpawnToken(conv.id);
    expect(result).toBeTruthy();
    expect(result!.injected).toBe(true);
    const peeked = peekSpawnToken(result!.token)!;
    expect([...peeked.scope].sort()).toEqual(['memory', 'plugin']);
    expect(peeked.scope.has('schedule')).toBe(false);
    await vi.waitFor(() => expect(captured.some((t) => t.includes('Private Assistant'))).toBe(true));
  });

  it('parked adoption with a running helper refuses when isolation fingerprint changes', async () => {
    const asst = createIsolatedProject(db, dataDir, { name: 'Research' });
    const conv = createConversation(db, { projectId: asst.id, title: 'chat' });
    const ml = mockLaunch();
    const emitter = new EventEmitter();
    const adapter: AgentAdapter = {
      streamEvents() { return emitter; },
      async start() {},
      async sendPrompt() {
        emitter.emit('event', { type: 'status', payload: { status: 'running' }, sessionId: '', seq: 1, ts: Date.now() });
        emitter.emit('event', { type: 'status', payload: { status: 'done' }, sessionId: '', seq: 2, ts: Date.now() });
        emitter.emit('event', {
          type: 'helper',
          payload: { taskId: 'sub-1', label: 'h', description: 'sub', status: 'running', startedAt: Date.now() },
          sessionId: '', seq: 3, ts: Date.now(),
        });
      },
      async stop() { emitter.emit('end'); },
      async listSessions() { return []; },
      async loadSession() {},
      async listModels() { return []; },
    };
    registry.register('claude-code', () => adapter);
    const sm = new SessionManager({
      broadcast: () => {},
      getDb: () => db,
      dataDir,
      prepareAssistantLaunch: ml.prepare,
    } as never);

    await sm.handlePrompt({
      projectId: asst.id,
      conversationId: conv.id,
      agent: 'claude-code',
      model: 'claude-sonnet',
      profileId: 'claude-code:sonnet-4.6',
      text: 'first',
    });
    await vi.waitFor(() => expect(ml.prepare).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => {
      const events = listEventsForConversation(db, conv.id);
      return events.some((e) => e.type === 'helper');
    });

    const grantRoot = mkdtempSync(join(tmpdir(), 'tierwyn-iso-grant-'));
    const granted = createProject(db, { name: 'App', rootPath: grantRoot });
    setGrants(db, asst.id, [granted.id]);

    await sm.handlePrompt({
      projectId: asst.id,
      conversationId: conv.id,
      agent: 'claude-code',
      model: 'claude-sonnet',
      profileId: 'claude-code:sonnet-4.6',
      text: 'second',
    });
    await vi.waitFor(() => expect(ml.prepare).toHaveBeenCalledTimes(2));
    rmSync(grantRoot, { recursive: true, force: true });
  });

  it('MCP stays off even when a registry MCP server row is present', async () => {
    const mcp = validateMcpServerInput({ id: 'planted-mcp', transport: 'stdio', command: 'npx', args: ['-y', 'srv'] });
    if (!mcp.ok) throw new Error(mcp.error);
    upsertMcpServer(db, mcp.value);
    const asst = createIsolatedProject(db, dataDir, { name: 'Research' });
    const conv = createConversation(db, { projectId: asst.id, title: 'chat' });
    setConversationMcpServers(db, conv.id, ['planted-mcp']);
    const ml = mockLaunch();
    const started: SessionConfig[] = [];
    registry.register('claude-code', () => fakeAdapter([], started));
    const sm = new SessionManager({
      broadcast: () => {},
      getDb: () => db,
      dataDir,
      prepareAssistantLaunch: ml.prepare,
    } as never);

    await sm.handlePrompt({
      projectId: asst.id,
      conversationId: conv.id,
      agent: 'claude-code',
      model: 'claude-sonnet',
      profileId: 'claude-code:sonnet-4.6',
      text: 'hello',
    });

    await vi.waitFor(() => expect(started.length).toBeGreaterThan(0));
    expect(started[0]?.mcpServers).toBeUndefined();
    expect(started[0]?.disableNativeMcp).toBe(true);
  });

  it('forces isolated cwd to the space even when a sibling cwd is requested', async () => {
    const asst = createIsolatedProject(db, dataDir, { name: 'Research' });
    const conv = createConversation(db, { projectId: asst.id, title: 'chat' });
    const ml = mockLaunch();
    const started: SessionConfig[] = [];
    registry.register('claude-code', () => fakeAdapter([], started));
    const sm = new SessionManager({
      broadcast: () => {},
      getDb: () => db,
      dataDir,
      prepareAssistantLaunch: ml.prepare,
    } as never);

    await sm.handlePrompt({
      projectId: asst.id,
      conversationId: conv.id,
      agent: 'claude-code',
      model: 'claude-sonnet',
      profileId: 'claude-code:sonnet-4.6',
      text: 'hello',
      cwd: join(dataDir, 'isolated', `${asst.id}-spawn-xxxx`),
    });

    await vi.waitFor(() => expect(started.length).toBeGreaterThan(0));
    expect(started[0]?.cwd).toBe(isolatedSpaceDir(dataDir, asst.id));
  });

  it('rejects handlePrompt with assistant_disabled when assistant enabled is false', async () => {
    const asst = createIsolatedProject(db, dataDir, { name: 'OffBot', isolation: { enabled: false } });
    const inboxId = asst.assistantConversationId!;
    const ml = mockLaunch();
    registry.register('claude-code', () => fakeAdapter([]));
    const sm = new SessionManager({
      broadcast: () => {},
      getDb: () => db,
      dataDir,
      prepareAssistantLaunch: ml.prepare,
    } as never);

    await expect(sm.handlePrompt({
      projectId: asst.id,
      conversationId: inboxId,
      agent: 'claude-code',
      model: 'claude-sonnet',
      profileId: 'claude-code:sonnet-4.6',
      text: 'should fail',
    })).rejects.toMatchObject({ code: 'assistant_disabled' });
    expect(ml.prepare).not.toHaveBeenCalled();
  });

  it('cross-agent switch inside idle window triggers summary handoff; after idle reset starts fresh', async () => {
    const asst = createIsolatedProject(db, dataDir, {
      name: 'SwitchBot',
      isolation: { idleResetMinutes: 60 },
    });
    const inboxId = asst.assistantConversationId!;
    const ml = mockLaunch();

    // Seed a prior claude-code session with a recent event (inside 60m window)
    const now = Date.now();
    db.prepare(
      'INSERT INTO sessions (id, conversation_id, agent_id, agent_model_id, native_session_id, created_at, updated_at) VALUES (?,?,?,?,?,?,?)',
    ).run('s-claude-1', inboxId, 'claude-code', 'claude-code:sonnet-4.6', 'nat-c1', now - 60_000, now - 60_000);
    db.prepare(
      'INSERT INTO events (id, session_id, type, sender, seq, ts, payload) VALUES (?,?,?,?,?,?,?)',
    ).run('e-p1', 's-claude-1', 'prompt', 'user', 0, now - 60_000, JSON.stringify({ text: 'alpha topic discussion' }));
    db.prepare(
      'INSERT INTO events (id, session_id, type, sender, seq, ts, payload) VALUES (?,?,?,?,?,?,?)',
    ).run('e-m1', 's-claude-1', 'message', 'agent', 1, now - 55_000, JSON.stringify({ chunk: 'detailed alpha reply', final: true }));

    // Register codex profile and fake adapter
    db.prepare(`INSERT OR IGNORE INTO agents (id, type, label, created_at) VALUES ('codex', 'codex', 'Codex', ?)`).run(now);
    db.prepare(
      `INSERT OR REPLACE INTO agent_models (id, agent_id, model_name, label, enabled_flag, created_at)
       VALUES ('codex:gpt-5.4', 'codex', 'gpt-5.4', 'Codex', 1, ?)`,
    ).run(now);
    catalogue.load(db);

    const started: SessionConfig[] = [];
    const codexPrompts: string[] = [];
    const autoDoneAdapter = (cap: SessionConfig[], prompts: string[]): AgentAdapter => {
      const emitter = new EventEmitter();
      return {
        streamEvents() { return emitter; },
        async start(cfg: SessionConfig) { cap.push(cfg); },
        async sendPrompt(text: string) {
          prompts.push(text);
          emitter.emit('event', { type: 'status', payload: { status: 'done' }, sessionId: '', seq: 1, ts: Date.now() });
          emitter.emit('end');
        },
        async stop() { emitter.emit('end'); },
        async listSessions() { return []; },
        async loadSession() {},
        async listModels() { return []; },
      };
    };
    registry.register('claude-code', () => fakeAdapter([]));
    registry.register('codex', () => autoDoneAdapter(started, codexPrompts));

    // Mock makeAdapterRunner so summary compaction returns a deterministic summary
    const spy = vi.spyOn(compactionRunner, 'makeAdapterRunner').mockReturnValue(
      async () => 'SUMMARY: alpha topic was discussed',
    );
    try {
      const sm = new SessionManager({
        broadcast: () => {},
        getDb: () => db,
        dataDir,
        prepareAssistantLaunch: ml.prepare,
      } as never);

      // 1. Cross-agent switch inside idle window → automatic summary handoff
      await sm.handlePrompt({
        projectId: asst.id,
        conversationId: inboxId,
        agent: 'codex',
        model: 'gpt-5.4',
        profileId: 'codex:gpt-5.4',
        text: 'continue with codex',
      });
      await vi.waitFor(() => expect(codexPrompts.length).toBe(1));
      expect(codexPrompts[0]).toContain('SUMMARY: alpha topic was discussed');
      expect(started[0]?.resumeSessionId).toBeUndefined();

      // Wait for first codex session to settle
      await vi.waitFor(() => expect(sm.inFlightSessionForConversation(inboxId)).toBeUndefined());

      // 2. Age all events past the 60m idle window and switch back to claude-code → fresh (no priming)
      const oldTs = Date.now() - 120 * 60_000;
      db.prepare('UPDATE events SET ts = ?').run(oldTs);
      db.prepare('UPDATE sessions SET updated_at = ?').run(oldTs);

      const claudeStarted: SessionConfig[] = [];
      const claudePrompts: string[] = [];
      registry.register('claude-code', () => autoDoneAdapter(claudeStarted, claudePrompts));

      await sm.handlePrompt({
        projectId: asst.id,
        conversationId: inboxId,
        agent: 'claude-code',
        model: 'claude-sonnet',
        profileId: 'claude-code:sonnet-4.6',
        text: 'after idle reset',
      });
      await vi.waitFor(() => expect(claudePrompts.length).toBe(1));
      expect(claudePrompts[0]).not.toContain('SUMMARY: alpha topic was discussed');
      expect(claudePrompts[0]).not.toContain('Resuming a prior conversation');
      expect(claudeStarted[0]?.resumeSessionId).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });

  it('rewind fork older than idleResetMinutes is NOT forced fresh (I2)', async () => {
    const asst = createIsolatedProject(db, dataDir, {
      name: 'ForkBot',
      isolation: { idleResetMinutes: 60 },
    });
    const inboxId = asst.assistantConversationId!;
    const oldTs = Date.now() - 120 * 60_000;
    // Create an archived rewind fork with copied history older than idleResetMinutes and no native_session_id
    const fork = createConversation(db, {
      projectId: asst.id,
      title: 'Rewind branch',
      archived: true,
    });
    expect(fork.id).not.toBe(inboxId);
    db.prepare(
      'INSERT INTO sessions (id, conversation_id, agent_id, agent_model_id, native_session_id, created_at, updated_at) VALUES (?,?,?,?,?,?,?)',
    ).run('s-fork-copied', fork.id, 'claude-code', 'claude-code:sonnet-4.6', null, oldTs, oldTs);
    db.prepare(
      'INSERT INTO events (id, session_id, type, sender, seq, ts, payload) VALUES (?,?,?,?,?,?,?)',
    ).run('e-fork-p1', 's-fork-copied', 'prompt', 'user', 0, oldTs, JSON.stringify({ text: 'secret fork context' }));
    db.prepare(
      'INSERT INTO events (id, session_id, type, sender, seq, ts, payload) VALUES (?,?,?,?,?,?,?)',
    ).run('e-fork-m1', 's-fork-copied', 'message', 'agent', 1, oldTs + 1000, JSON.stringify({ chunk: 'fork reply details', final: true }));

    const ml = mockLaunch();
    const prompts: string[] = [];
    registry.register('claude-code', () => fakeAdapter(prompts));
    const sm = new SessionManager({
      broadcast: () => {},
      getDb: () => db,
      dataDir,
      prepareAssistantLaunch: ml.prepare,
    } as never);

    await sm.handlePrompt({
      projectId: asst.id,
      conversationId: fork.id,
      agent: 'claude-code',
      model: 'claude-sonnet',
      profileId: 'claude-code:sonnet-4.6',
      text: 'continue from fork',
    });

    await vi.waitFor(() => expect(prompts.length).toBe(1));
    // Must carry copied history (priming/summary), not start fresh with zero context
    expect(prompts[0]).toContain('secret fork context');
  });

  it('failed cross-agent launch (no native id) does not force summary on next same-agent inbox turn (N1)', async () => {
    const asst = createIsolatedProject(db, dataDir, {
      name: 'RetryBot',
      isolation: { idleResetMinutes: 60 },
    });
    const inboxId = asst.assistantConversationId!;
    const now = Date.now();
    db.prepare(`INSERT OR IGNORE INTO agents (id, type, label, created_at) VALUES ('codex', 'codex', 'Codex', ?)`).run(now);
    db.prepare(
      `INSERT OR REPLACE INTO agent_models (id, agent_id, model_name, label, enabled_flag, created_at)
       VALUES ('codex:gpt-5.4', 'codex', 'gpt-5.4', 'Codex', 1, ?)`,
    ).run(now);
    catalogue.load(db);
    // 1. Good claude-code session with native id
    db.prepare(
      'INSERT INTO sessions (id, conversation_id, agent_id, agent_model_id, native_session_id, created_at, updated_at) VALUES (?,?,?,?,?,?,?)',
    ).run('s-ok-claude', inboxId, 'claude-code', 'claude-code:sonnet-4.6', 'nat-claude-ok', now - 120_000, now - 120_000);
    db.prepare(
      'INSERT INTO events (id, session_id, type, sender, seq, ts, payload) VALUES (?,?,?,?,?,?,?)',
    ).run('e-ok-p1', 's-ok-claude', 'prompt', 'user', 0, now - 120_000, JSON.stringify({ text: 'original turn' }));
    // 2. Subsequent failed codex launch (no native_session_id)
    db.prepare(
      'INSERT INTO sessions (id, conversation_id, agent_id, agent_model_id, native_session_id, created_at, updated_at) VALUES (?,?,?,?,?,?,?)',
    ).run('s-fail-codex', inboxId, 'codex', 'codex:gpt-5.4', null, now - 60_000, now - 60_000);
    db.prepare(
      'INSERT INTO events (id, session_id, type, sender, seq, ts, payload) VALUES (?,?,?,?,?,?,?)',
    ).run('e-fail-err', 's-fail-codex', 'error', 'system', 0, now - 60_000, JSON.stringify({ message: 'sandbox failed' }));

    updateCompactionSettings(db, { handoffMode: 'transcript' });
    const ml = mockLaunch();
    const prompts: string[] = [];
    const runnerSpy = vi.spyOn(compactionRunner, 'makeAdapterRunner');
    const summariserCalled = vi.fn(async () => 'FORCED SUMMARY');
    runnerSpy.mockReturnValue(summariserCalled);
    registry.register('claude-code', () => fakeAdapter(prompts));
    try {
      const sm = new SessionManager({
        broadcast: () => {},
        getDb: () => db,
        dataDir,
        prepareAssistantLaunch: ml.prepare,
      } as never);

      await sm.handlePrompt({
        projectId: asst.id,
        conversationId: inboxId,
        agent: 'claude-code',
        model: 'claude-sonnet',
        profileId: 'claude-code:sonnet-4.6',
        text: 'back to claude',
      });

      await vi.waitFor(() => expect(prompts.length).toBe(1));
      expect(ml.prepare.mock.calls[0]![1]).toEqual(expect.objectContaining({ preserveSession: true }));
      expect(summariserCalled).not.toHaveBeenCalled();
    } finally {
      runnerSpy.mockRestore();
    }
  });
});
