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
import { createProject } from './repositories/projects.js';
import { createConversation } from './repositories/conversations.js';
import { ensureDefaultSuper, updateSuper } from './repositories/super.js';
import { updateCompactionSettings, updateGlobalTasksSettings, updateGeneralSettings, updateSuperGlobalSettings } from './repositories/settings.js';
import { SessionManager } from './sessionManager.js';
import { getLiveTokenForConversation, peekSpawnToken, validateSpawnToken } from './spawn/tokens.js';
import { listEventsForConversation } from './repositories/events.js';
import { SuperError } from './super/errors.js';
import type { SuperBridge } from './super/bridge.js';
import type { SuperSandboxLaunch } from './sandbox/bwrap.js';
import type { AgentAdapter, SessionConfig } from '@tierwyn/shared';

describe('sessionManager super entitlement', () => {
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
    dataDir = mkdtempSync(join(tmpdir(), 'tierwyn-super-sess-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  function fakeAdapter(captured: string[], started: SessionConfig[] = []): AgentAdapter {
    const emitter = new EventEmitter();
    return {
      streamEvents() { return emitter; },
      async start(cfg: SessionConfig) { started.push(cfg); },
      async sendPrompt(text: string) {
        captured.push(text);
      },
      async stop() { emitter.emit('end'); },
      async listSessions() { return []; },
      async loadSession() {},
      async listModels() { return []; },
    };
  }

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

  it('mints {super, plugin} on the Super project and schedule on a regular project', async () => {
    updateCompactionSettings(db, { meshMessaging: 'tree' });
    updateGlobalTasksSettings(db, { enabled: true, scope: 'all' });
    updateGeneralSettings(db, { memories: true });

    const superAgent = ensureDefaultSuper(db, dataDir)!;
    updateSuper(db, superAgent.id, { profileId: 'claude-code:sonnet-4.6', enabled: true });
    const superConv = { id: superAgent.conversationId! };
    const regular = createProject(db, { name: 'App', rootPath: '/tmp/app' });
    const regularConv = createConversation(db, { projectId: regular.id, title: 'plain' });

    const captured: string[] = [];
    const ml = mockLaunch();
    registry.register('claude-code', () => fakeAdapter(captured));
    const sm = new SessionManager({
      broadcast: () => {},
      getDb: () => db,
      dataDir,
      prepareSuperLaunch: ml.prepare,
    } as never);

    await sm.handlePrompt({
      projectId: superAgent.projectId,
      conversationId: superConv.id,
      agent: 'claude-code',
      model: 'claude-sonnet',
      profileId: 'claude-code:sonnet-4.6',
      text: 'status?',
    });

    await vi.waitFor(() => expect(captured.length).toBeGreaterThan(0));
    await vi.waitFor(() => expect(getLiveTokenForConversation(superConv.id)).toBeTruthy());
    const superTok = getLiveTokenForConversation(superConv.id)!;
    const peeked = peekSpawnToken(superTok.token)!;
    expect([...peeked.scope].sort()).toEqual(['plugin', 'super']);
    expect(peeked.capProfile.plugins).toEqual([]);
    expect(peeked.capProfile.usage).toBe(true);
    expect(peeked.capProfile.memory).toBe(false);
    expect(validateSpawnToken(superTok.token, superConv.id)).toBe(false);
    expect(captured.some((t) => t.includes('You are the Coordinator'))).toBe(true);
    expect(captured.some((t) => t.includes('/spawn'))).toBe(false);

    await sm.handlePrompt({
      projectId: regular.id,
      conversationId: regularConv.id,
      agent: 'claude-code',
      model: 'claude-sonnet',
      profileId: 'claude-code:sonnet-4.6',
      text: 'hi',
    });
    await vi.waitFor(() => expect(getLiveTokenForConversation(regularConv.id)).toBeTruthy());
    const regularTok = getLiveTokenForConversation(regularConv.id)!;
    expect(peekSpawnToken(regularTok.token)!.scope.has('schedule')).toBe(true);
    expect(peekSpawnToken(regularTok.token)!.scope.has('super')).toBe(false);
  });

  it('passes superSandbox with sandbox:true and disables native MCP', async () => {
    const superAgent = ensureDefaultSuper(db, dataDir)!;
    updateSuper(db, superAgent.id, { profileId: 'claude-code:sonnet-4.6', enabled: true });
    const superConv = { id: superAgent.conversationId! };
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
      prepareSuperLaunch: ml.prepare,
    } as never);

    await sm.handlePrompt({
      projectId: superAgent.projectId,
      conversationId: superConv.id,
      agent: 'claude-code',
      model: 'claude-sonnet',
      profileId: 'claude-code:sonnet-4.6',
      text: 'hi',
    });

    await vi.waitFor(() => expect(started.length).toBeGreaterThan(0));
    expect(capturedOpts[0]?.sandbox).toBe(true);
    expect(capturedOpts[0]?.superSandbox).toEqual(ml.launch);
    expect(started[0]?.disableNativeMcp).toBe(true);
    expect(started[0]?.mcpServers).toBeUndefined();
  });

  it('closes the Super bridge on session end', async () => {
    const superAgent = ensureDefaultSuper(db, dataDir)!;
    updateSuper(db, superAgent.id, { profileId: 'claude-code:sonnet-4.6', enabled: true });
    const superConv = { id: superAgent.conversationId! };
    const ml = mockLaunch();
    registry.register('claude-code', () => fakeAdapter([]));
    const sm = new SessionManager({
      broadcast: () => {},
      getDb: () => db,
      dataDir,
      prepareSuperLaunch: ml.prepare,
    } as never);

    const sessionId = await sm.handlePrompt({
      projectId: superAgent.projectId,
      conversationId: superConv.id,
      agent: 'claude-code',
      model: 'claude-sonnet',
      profileId: 'claude-code:sonnet-4.6',
      text: 'hi',
    });
    await sm.stopSession(sessionId);
    await vi.waitFor(() => expect(ml.close).toHaveBeenCalled());
  });

  it('emits an error and creates no adapter when Super launch fails', async () => {
    const superAgent = ensureDefaultSuper(db, dataDir)!;
    updateSuper(db, superAgent.id, { profileId: 'claude-code:sonnet-4.6', enabled: true });
    const superConv = { id: superAgent.conversationId! };
    const factory = vi.fn(() => fakeAdapter([]));
    registry.register('claude-code', factory);
    const sm = new SessionManager({
      broadcast: () => {},
      getDb: () => db,
      dataDir,
      prepareSuperLaunch: async () => { throw new SuperError('super_sandbox_unavailable'); },
    } as never);

    const sessionId = await sm.handlePrompt({
      projectId: superAgent.projectId,
      conversationId: superConv.id,
      agent: 'claude-code',
      model: 'claude-sonnet',
      profileId: 'claude-code:sonnet-4.6',
      text: 'hi',
    });

    expect(factory).not.toHaveBeenCalled();
    await vi.waitFor(() => {
      const events = listEventsForConversation(db, superConv.id);
      return events.some((e) => e.type === 'error'
        && (e.payload as { message?: string }).message === 'super_sandbox_unavailable');
    });
    expect(sessionId).toBeTruthy();
  });

  it('rejects a Super turn whose profileId is not the Settings Super profile', async () => {
    const superAgent = ensureDefaultSuper(db, dataDir)!;
    updateSuper(db, superAgent.id, { profileId: 'claude-code:sonnet-4.6', enabled: true });
    const superConv = { id: superAgent.conversationId! };
    registry.register('claude-code', () => fakeAdapter([]));
    const sm = new SessionManager({
      broadcast: () => {},
      getDb: () => db,
      dataDir,
      prepareSuperLaunch: mockLaunch().prepare,
    } as never);

    await expect(sm.handlePrompt({
      projectId: superAgent.projectId,
      conversationId: superConv.id,
      agent: 'claude-code',
      model: 'claude-opus',
      profileId: 'claude-code:opus-4.8',
      text: 'hi',
    })).rejects.toMatchObject({ code: 'super_profile_mismatch' });
  });

  it('rejects a Super conversation when the WS frame projectId belongs to another project', async () => {
    const superAgent = ensureDefaultSuper(db, dataDir)!;
    updateSuper(db, superAgent.id, { profileId: 'claude-code:sonnet-4.6', enabled: true });
    const superConv = { id: superAgent.conversationId! };
    const other = createProject(db, { name: 'App', rootPath: '/tmp/app' });
    const factory = vi.fn(() => fakeAdapter([]));
    registry.register('claude-code', factory);
    const ml = mockLaunch();
    const sm = new SessionManager({
      broadcast: () => {},
      getDb: () => db,
      dataDir,
      prepareSuperLaunch: ml.prepare,
    } as never);

    await expect(sm.handlePrompt({
      projectId: other.id,
      conversationId: superConv.id,
      agent: 'claude-code',
      model: 'claude-haiku-4-5',
      profileId: 'claude-code:opus-4.8',
      text: 'hi',
    })).rejects.toThrow('conversation_project_mismatch');

    expect(factory).not.toHaveBeenCalled();
    expect(ml.prepare).not.toHaveBeenCalled();
    expect(getLiveTokenForConversation(superConv.id)).toBeUndefined();
  });

  it.each(['model', 'advisor'] as const)('rejects Super /%s so the pinned profile cannot change', async (name) => {
    const superAgent = ensureDefaultSuper(db, dataDir)!;
    updateSuper(db, superAgent.id, { profileId: 'claude-code:sonnet-4.6', enabled: true });
    const superConv = { id: superAgent.conversationId! };
    const factory = vi.fn(() => fakeAdapter([]));
    registry.register('claude-code', factory);
    const sm = new SessionManager({
      broadcast: () => {},
      getDb: () => db,
      dataDir,
      prepareSuperLaunch: mockLaunch().prepare,
    } as never);

    await expect(sm.handleCommand({
      projectId: superAgent.projectId,
      conversationId: superConv.id,
      agent: 'claude-code',
      model: 'claude-sonnet-4-6',
      profileId: 'claude-code:sonnet-4.6',
      name,
    })).rejects.toMatchObject({ code: 'super_command_blocked' });
    expect(factory).not.toHaveBeenCalled();
  });

  it('rejects a Super slash command when the WS frame projectId belongs to another project', async () => {
    const superAgent = ensureDefaultSuper(db, dataDir)!;
    updateSuper(db, superAgent.id, { profileId: 'claude-code:sonnet-4.6', enabled: true });
    const superConv = { id: superAgent.conversationId! };
    const other = createProject(db, { name: 'App', rootPath: '/tmp/app' });
    const factory = vi.fn(() => fakeAdapter([]));
    registry.register('claude-code', factory);
    const ml = mockLaunch();
    const sm = new SessionManager({
      broadcast: () => {},
      getDb: () => db,
      dataDir,
      prepareSuperLaunch: ml.prepare,
    } as never);

    await expect(sm.handleCommand({
      projectId: other.id,
      conversationId: superConv.id,
      agent: 'claude-code',
      model: 'claude-haiku-4-5',
      profileId: 'claude-code:opus-4.8',
      name: 'help',
    })).rejects.toThrow('conversation_project_mismatch');

    expect(factory).not.toHaveBeenCalled();
    expect(ml.prepare).not.toHaveBeenCalled();
    expect(getLiveTokenForConversation(superConv.id)).toBeUndefined();
  });

  it('pins Super adapter model to the catalogue profile, not the WS frame model', async () => {
    const superAgent = ensureDefaultSuper(db, dataDir)!;
    updateSuper(db, superAgent.id, { profileId: 'claude-code:sonnet-4.6', enabled: true });
    const superConv = { id: superAgent.conversationId! };
    const started: SessionConfig[] = [];
    registry.register('claude-code', () => fakeAdapter([], started));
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
      model: 'claude-haiku-4-5',
      profileId: 'claude-code:sonnet-4.6',
      text: 'hi',
    });

    await vi.waitFor(() => expect(started.length).toBeGreaterThan(0));
    expect(started[0]?.model).toBe('claude-sonnet-4-6');
  });

  it('rejects a Super turn when Settings has no Super profile', async () => {
    const superAgent = ensureDefaultSuper(db, dataDir)!;
    updateSuper(db, superAgent.id, { enabled: true, profileId: null });
    const superConv = { id: superAgent.conversationId! };
    registry.register('claude-code', () => fakeAdapter([]));
    const sm = new SessionManager({
      broadcast: () => {},
      getDb: () => db,
      dataDir,
      prepareSuperLaunch: mockLaunch().prepare,
    } as never);

    await expect(sm.handlePrompt({
      projectId: superAgent.projectId,
      conversationId: superConv.id,
      agent: 'claude-code',
      model: 'claude-sonnet',
      profileId: 'claude-code:sonnet-4.6',
      text: 'hi',
    })).rejects.toMatchObject({ code: 'super_profile_required' });
  });

  it('applyConversationMcpServers does not inject MCP into a live Super session', async () => {
    const superAgent = ensureDefaultSuper(db, dataDir)!;
    updateSuper(db, superAgent.id, { profileId: 'claude-code:sonnet-4.6', enabled: true });
    const superConv = { id: superAgent.conversationId! };
    const setMcpLive = vi.fn().mockResolvedValue(true);
    const adapter = {
      ...fakeAdapter([]),
      setMcpServersLive: setMcpLive,
    };
    const sm = new SessionManager({
      broadcast: () => {},
      getDb: () => db,
      dataDir,
    } as never);
    (sm as unknown as { sessions: Map<string, unknown> }).sessions.set('sess-super-mcp', {
      id: 'sess-super-mcp',
      conversationId: superConv.id,
      agentType: 'claude-code',
      model: 'claude-sonnet',
      profileId: 'claude-code:sonnet-4.6',
      adapter,
      startedAt: Date.now(),
      interactionMode: 'bypass',
      abortController: new AbortController(),
      started: true,
      turnActive: true,
      lastStatus: 'running',
      steerQueue: [],
      pendingEvents: [],
    });

    const res = await sm.applyConversationMcpServers(superConv.id);
    expect(res).toBe('none');
    expect(setMcpLive).not.toHaveBeenCalled();
  });

  it('rejects handlePrompt and handleCommand on a non-inbox side thread in a Super project (M1)', async () => {
    const superAgent = ensureDefaultSuper(db, dataDir)!;
    updateSuper(db, superAgent.id, { profileId: 'claude-code:sonnet-4.6', enabled: true });
    const sideThread = createConversation(db, { projectId: superAgent.projectId, title: 'side thread' });
    expect(sideThread.id).not.toBe(superAgent.conversationId);

    const factory = vi.fn(() => fakeAdapter([]));
    registry.register('claude-code', factory);
    const ml = mockLaunch();
    const sm = new SessionManager({
      broadcast: () => {},
      getDb: () => db,
      dataDir,
      prepareSuperLaunch: ml.prepare,
    } as never);

    await expect(sm.handlePrompt({
      projectId: superAgent.projectId,
      conversationId: sideThread.id,
      agent: 'claude-code',
      model: 'claude-sonnet',
      profileId: 'claude-code:sonnet-4.6',
      text: 'hi',
    })).rejects.toMatchObject({ code: 'not_super_conversation' });

    await expect(sm.handleCommand({
      projectId: superAgent.projectId,
      conversationId: sideThread.id,
      agent: 'claude-code',
      model: 'claude-sonnet',
      profileId: 'claude-code:sonnet-4.6',
      name: 'help',
    })).rejects.toMatchObject({ code: 'not_super_conversation' });

    expect(factory).not.toHaveBeenCalled();
    expect(ml.prepare).not.toHaveBeenCalled();
    expect(getLiveTokenForConversation(sideThread.id)).toBeUndefined();
  });

  it('rejects codex Super turn with super_agent_type when allowOtherAgents is off, allows when on', async () => {
    const codexProfile = catalogue.listAllProfiles().find((p) => p.agentType === 'codex')!;
    expect(codexProfile).toBeTruthy();
    const superAgent = ensureDefaultSuper(db, dataDir)!;
    updateSuper(db, superAgent.id, { profileId: codexProfile.id, enabled: true });
    const superConv = { id: superAgent.conversationId! };

    const started: SessionConfig[] = [];
    registry.register('codex', () => fakeAdapter([], started));
    const ml = mockLaunch();
    const sm = new SessionManager({
      broadcast: () => {},
      getDb: () => db,
      dataDir,
      prepareSuperLaunch: ml.prepare,
    } as never);

    await expect(sm.handlePrompt({
      projectId: superAgent.projectId,
      conversationId: superConv.id,
      agent: 'codex',
      model: codexProfile.model,
      profileId: codexProfile.id,
      text: 'hi',
    })).rejects.toMatchObject({ code: 'super_agent_type' });

    updateSuperGlobalSettings(db, { allowOtherAgents: true, ackAt: Date.now() });

    await sm.handlePrompt({
      projectId: superAgent.projectId,
      conversationId: superConv.id,
      agent: 'codex',
      model: codexProfile.model,
      profileId: codexProfile.id,
      text: 'hi',
    });
    await vi.waitFor(() => expect(started.length).toBeGreaterThan(0));
    expect(started[0]?.superLockdown).toBe(true);
  });

  it('passes superLockdown: true on the command path for a Super session', async () => {
    const superAgent = ensureDefaultSuper(db, dataDir)!;
    updateSuper(db, superAgent.id, { profileId: 'claude-code:sonnet-4.6', enabled: true });
    const superConv = { id: superAgent.conversationId! };

    const started: SessionConfig[] = [];
    const runCommand = vi.fn(async () => {});
    registry.register('claude-code', () => ({
      ...fakeAdapter([], started),
      runCommand,
    }));
    const ml = mockLaunch();
    const sm = new SessionManager({
      broadcast: () => {},
      getDb: () => db,
      dataDir,
      prepareSuperLaunch: ml.prepare,
    } as never);

    await sm.handleCommand({
      projectId: superAgent.projectId,
      conversationId: superConv.id,
      agent: 'claude-code',
      model: 'claude-sonnet',
      profileId: 'claude-code:sonnet-4.6',
      name: 'help',
    });
    await vi.waitFor(() => expect(started.length).toBeGreaterThan(0));
    expect(started[0]?.superLockdown).toBe(true);
  });
});
