import { updateGeneralSettings } from './repositories/settings.js';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { runMigrations } from './db/migrate.js';
import { migrations } from './db/migrations/index.js';
import { seedDefaultSettings, seedCatalogue, enableAllAgents } from './db/seed.js';
import { catalogue } from './catalogue.js';
import { registry, type AdapterFactoryOpts } from './registry.js';
import { setDb } from './db/index.js';
import { createProject, updateProject } from './repositories/projects.js';
import { createConversation, setConversationSandbox } from './repositories/conversations.js';
import { putSandboxSettings } from './repositories/sandboxSettings.js';
import { createPendingHost } from './repositories/remoteHosts.js';
import { getSession } from './repositories/sessions.js';
import { listEventsForSession } from './repositories/events.js';
import { SessionManager } from './sessionManager.js';
import * as bwrap from './sandbox/bwrap.js';
import type { AgentAdapter, RemoteHostView, SessionConfig } from '@tierwyn/shared';
import { EventEmitter } from 'events';

describe('sessionManager sandbox', () => {
  beforeEach(() => {
    bwrap._resetBwrapProbeForTests();
    vi.spyOn(bwrap, 'bwrapAvailable').mockReturnValue(false);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    bwrap._resetBwrapProbeForTests();
    registry.setRemoteFactory(undefined);
  });

  it('records session error via failTurn when bwrap is unavailable (does not throw to caller)', async () => {
    const db = new Database(':memory:');
    runMigrations(db, migrations);
    seedDefaultSettings(db);
    seedCatalogue(db);
    enableAllAgents(db);
    setDb(db);
    catalogue.load(db);

    const project = createProject(db, { name: 'p', rootPath: '/tmp/p' });
    const conv = createConversation(db, { projectId: project.id, title: 'c' });
    setConversationSandbox(db, conv.id, 'on');

    const startSpy = vi.fn(async (_cfg: SessionConfig) => {});
    class BareAdapter implements AgentAdapter {
      private emitter = new EventEmitter();
      streamEvents() { return this.emitter; }
      async start(cfg: SessionConfig) { await startSpy(cfg); }
      async sendPrompt() {}
      async stop() {}
      async listSessions() { return []; }
      async loadSession() {}
      async listModels() { return []; }
    }

    registry.register('claude-code', () => new BareAdapter());

    const sm = new SessionManager({ broadcast: () => {}, getDb: () => db } as never);

    const sessionId = await sm.handlePrompt({
      projectId: project.id,
      conversationId: conv.id,
      agent: 'claude-code',
      model: 'claude-sonnet',
      profileId: 'claude-code:sonnet-4.6',
      text: 'hi',
    });

    expect(sessionId).toBeTruthy();
    expect(getSession(db, sessionId)).toBeTruthy();

    await vi.waitFor(() => {
      const events = listEventsForSession(db, sessionId);
      return events.some((e) => e.type === 'error'
        && String((e.payload as { message?: string }).message).includes('Sandbox unavailable'));
    });

    expect(startSpy).not.toHaveBeenCalled();
  });

  it('inherited on + hub cannot sandbox → unsandboxed turn + system notice (Q2)', async () => {
    const db = new Database(':memory:');
    runMigrations(db, migrations);
    seedDefaultSettings(db);
    seedCatalogue(db);
    enableAllAgents(db);
    setDb(db);
    catalogue.load(db);
    putSandboxSettings(db, { global: true, defaults: [], hostPaths: {} });

    const project = createProject(db, { name: 'p', rootPath: '/tmp/p' });
    const conv = createConversation(db, { projectId: project.id, title: 'c' });

    const startSpy = vi.fn(async (_cfg: SessionConfig) => {});
    class BareAdapter implements AgentAdapter {
      private emitter = new EventEmitter();
      streamEvents() { return this.emitter; }
      async start(cfg: SessionConfig) { await startSpy(cfg); }
      async sendPrompt() {
        this.emitter.emit('event', { type: 'status', payload: { status: 'done' }, sessionId: '', seq: 1, ts: Date.now() });
        this.emitter.emit('end');
      }
      async stop() {}
      async listSessions() { return []; }
      async loadSession() {}
      async listModels() { return []; }
    }
    registry.register('claude-code', () => new BareAdapter());
    const sm = new SessionManager({ broadcast: () => {}, getDb: () => db } as never);
    const sessionId = await sm.handlePrompt({
      projectId: project.id,
      conversationId: conv.id,
      agent: 'claude-code',
      model: 'claude-sonnet',
      profileId: 'claude-code:sonnet-4.6',
      text: 'hi',
    });
    expect(startSpy).toHaveBeenCalled();
    await vi.waitFor(() => {
      const events = listEventsForSession(db, sessionId);
      return events.some((e) => e.type === 'message'
        && e.sender === 'system'
        && String((e.payload as { chunk?: string }).chunk).includes("host can't sandbox"));
    });
  });

  it('remote host without sandbox feature + inherited on → unsandboxed (Q2)', async () => {
    const db = new Database(':memory:');
    runMigrations(db, migrations);
    seedDefaultSettings(db);
    seedCatalogue(db);
    enableAllAgents(db);
    setDb(db);
    catalogue.load(db);
    putSandboxSettings(db, { global: true, defaults: [], hostPaths: {} });

    const host = createPendingHost(db, 'vm', 'hash', Date.now() + 60_000);
    db.prepare("UPDATE remote_hosts SET status = 'trusted' WHERE id = ?").run(host.id);
    const project = createProject(db, { name: 'p', rootPath: '/tmp/p', remoteHostId: host.id });
    const conv = createConversation(db, { projectId: project.id, title: 'c' });

    const captured: { sandbox?: boolean }[] = [];
    const startSpy = vi.fn(async () => {});
    class BareAdapter implements AgentAdapter {
      private emitter = new EventEmitter();
      streamEvents() { return this.emitter; }
      async start() { await startSpy(); }
      async sendPrompt() {
        this.emitter.emit('event', { type: 'status', payload: { status: 'done' }, sessionId: '', seq: 1, ts: Date.now() });
        this.emitter.emit('end');
      }
      async stop() {}
      async listSessions() { return []; }
      async loadSession() {}
      async listModels() { return []; }
    }
    registry.setRemoteFactory((_type, opts) => {
      captured.push({ sandbox: opts.sandbox });
      return new BareAdapter();
    });
    const views = new Map<string, RemoteHostView>();
    views.set(host.id, {
      id: host.id,
      name: 'vm',
      state: 'connected',
      hello: {
        agents: { 'claude-code': { installed: true, methods: [] } },
        models: { 'claude-code': [] },
        features: ['trust_repo_config'],
        sandbox: { policy: 'allow', available: true },
      },
      allowMcpSecrets: true,
      createdAt: Date.now(),
    } as RemoteHostView);

    const sm = new SessionManager({
      broadcast: () => {},
      getDb: () => db,
      remoteHosts: { view: (id) => views.get(id) },
    } as never);

    const sessionId = await sm.handlePrompt({
      projectId: project.id,
      conversationId: conv.id,
      agent: 'claude-code',
      model: 'claude-sonnet',
      profileId: 'claude-code:sonnet-4.6',
      text: 'hi',
    });
    expect(captured[0]?.sandbox).toBe(false);
    expect(startSpy).toHaveBeenCalled();
    await vi.waitFor(() => {
      const events = listEventsForSession(db, sessionId);
      return events.some((e) => e.type === 'message'
        && e.sender === 'system'
        && String((e.payload as { chunk?: string }).chunk).includes("host can't sandbox"));
    });
  });

  it('applyConversationSandbox reaps parked sessions', async () => {
    const db = new Database(':memory:');
    runMigrations(db, migrations);
    seedDefaultSettings(db);
    setDb(db);

    const project = createProject(db, { name: 'p', rootPath: '/tmp' });
    const conv = createConversation(db, { projectId: project.id, title: 'c' });
    const adapter = new (class implements AgentAdapter {
      private emitter = new EventEmitter();
      streamEvents() { return this.emitter; }
      async start() {}
      async sendPrompt() {}
      async stop() {}
      async listSessions() { return []; }
      async loadSession() {}
      async listModels() { return []; }
    })();
    const sm = new SessionManager({ getDb: () => db } as never);
    const sessionId = 'parked-sandbox';
    (sm as { sessions: Map<string, unknown> }).sessions.set(sessionId, {
      id: sessionId,
      conversationId: conv.id,
      adapter,
      interactionMode: 'bypass',
      sandbox: false,
      turnActive: false,
      lastStatus: 'done',
      started: true,
      abortController: new AbortController(),
      steerQueue: [],
    });

    setConversationSandbox(db, conv.id, 'on');
    const res = await sm.applyConversationSandbox(conv.id);
    expect(res).toBe('reaped');
    expect(sm.activeSessions().some((s) => s.id === sessionId)).toBe(false);
  });

  it('passes hub host ∪ project custom paths into factory opts', async () => {
    vi.spyOn(bwrap, 'bwrapAvailable').mockReturnValue(true);
    const db = new Database(':memory:');
    runMigrations(db, migrations);
    seedDefaultSettings(db);
    seedCatalogue(db);
    enableAllAgents(db);
    setDb(db);
    catalogue.load(db);
    putSandboxSettings(db, {
      global: false,
      defaults: [],
      hostPaths: { hub: [{ path: '/srv/models', mode: 'rw' }] },
    });

    const project = createProject(db, { name: 'p', rootPath: '/tmp/p' });
    updateProject(db, project.id, { sandboxPaths: [{ path: '/srv/models', mode: 'ro' }, { path: '/data/cache', mode: 'ro' }] });
    const conv = createConversation(db, { projectId: project.id, title: 'c' });
    setConversationSandbox(db, conv.id, 'on');

    const captured: AdapterFactoryOpts[] = [];
    class BareAdapter implements AgentAdapter {
      private emitter = new EventEmitter();
      streamEvents() { return this.emitter; }
      async start() {}
      async sendPrompt() {
        this.emitter.emit('event', { type: 'status', payload: { status: 'done' }, sessionId: '', seq: 1, ts: Date.now() });
        this.emitter.emit('end');
      }
      async stop() {}
      async listSessions() { return []; }
      async loadSession() {}
      async listModels() { return []; }
    }
    registry.register('claude-code', (opts) => {
      captured.push(opts ?? {});
      return new BareAdapter();
    });
    const sm = new SessionManager({ broadcast: () => {}, getDb: () => db } as never);
    await sm.handlePrompt({
      projectId: project.id,
      conversationId: conv.id,
      agent: 'claude-code',
      model: 'claude-sonnet',
      profileId: 'claude-code:sonnet-4.6',
      text: 'hi',
    });
    expect(captured[0]?.sandbox).toBe(true);
    expect(captured[0]?.sandboxPaths).toEqual([
      { path: '/srv/models', mode: 'ro' },
      { path: '/data/cache', mode: 'ro' },
    ]);
  });

  it('remote node with sandbox_paths forwards host ∪ project paths', async () => {
    vi.spyOn(bwrap, 'bwrapAvailable').mockReturnValue(true);
    const db = new Database(':memory:');
    runMigrations(db, migrations);
    seedDefaultSettings(db);
    seedCatalogue(db);
    enableAllAgents(db);
    setDb(db);
    catalogue.load(db);

    const host = createPendingHost(db, 'vm', 'hash', Date.now() + 60_000);
    db.prepare("UPDATE remote_hosts SET status = 'trusted' WHERE id = ?").run(host.id);
    putSandboxSettings(db, {
      global: false,
      defaults: [],
      hostPaths: { [host.id]: [{ path: '/work/models', mode: 'rw' }] },
    });
    const project = createProject(db, { name: 'p', rootPath: '/work/p', remoteHostId: host.id });
    updateProject(db, project.id, { sandboxPaths: [{ path: '/work/models', mode: 'ro' }, { path: '/work/cache', mode: 'ro' }] });
    const conv = createConversation(db, { projectId: project.id, title: 'c' });
    setConversationSandbox(db, conv.id, 'on');

    const captured: AdapterFactoryOpts[] = [];
    class BareAdapter implements AgentAdapter {
      private emitter = new EventEmitter();
      streamEvents() { return this.emitter; }
      async start() {}
      async sendPrompt() {
        this.emitter.emit('event', { type: 'status', payload: { status: 'done' }, sessionId: '', seq: 1, ts: Date.now() });
        this.emitter.emit('end');
      }
      async stop() {}
      async listSessions() { return []; }
      async loadSession() {}
      async listModels() { return []; }
    }
    registry.setRemoteFactory((_type, opts) => {
      captured.push(opts);
      return new BareAdapter();
    });
    const views = new Map<string, RemoteHostView>();
    views.set(host.id, {
      id: host.id,
      name: 'vm',
      state: 'connected',
      hello: {
        agents: { 'claude-code': { installed: true, methods: [] } },
        models: { 'claude-code': [] },
        features: ['sandbox', 'sandbox_paths', 'trust_repo_config'],
        sandbox: { policy: 'allow', available: true },
        sandboxPaths: { allow: 'rw' },
        roots: ['/work'],
        homedir: '/home/n',
      },
      allowMcpSecrets: true,
      createdAt: Date.now(),
    } as RemoteHostView);

    const sm = new SessionManager({
      broadcast: () => {},
      getDb: () => db,
      remoteHosts: { view: (id) => views.get(id) },
    } as never);
    await sm.handlePrompt({
      projectId: project.id,
      conversationId: conv.id,
      agent: 'claude-code',
      model: 'claude-sonnet',
      profileId: 'claude-code:sonnet-4.6',
      text: 'hi',
    });
    expect(captured[0]?.sandbox).toBe(true);
    expect(captured[0]?.sandboxPaths).toEqual([
      { path: '/work/models', mode: 'ro' },
      { path: '/work/cache', mode: 'ro' },
    ]);
  });

  it('old node + inherited sandbox + remote paths → sandboxed without extras + notice', async () => {
    vi.spyOn(bwrap, 'bwrapAvailable').mockReturnValue(true);
    const db = new Database(':memory:');
    runMigrations(db, migrations);
    seedDefaultSettings(db);
    seedCatalogue(db);
    enableAllAgents(db);
    setDb(db);
    catalogue.load(db);
    putSandboxSettings(db, { global: true, defaults: [], hostPaths: {} });

    const host = createPendingHost(db, 'vm', 'hash', Date.now() + 60_000);
    db.prepare("UPDATE remote_hosts SET status = 'trusted' WHERE id = ?").run(host.id);
    const project = createProject(db, { name: 'p', rootPath: '/work/p', remoteHostId: host.id });
    updateProject(db, project.id, { sandboxPaths: [{ path: '/work/models', mode: 'ro' }] });
    const conv = createConversation(db, { projectId: project.id, title: 'c' });

    const captured: AdapterFactoryOpts[] = [];
    class BareAdapter implements AgentAdapter {
      private emitter = new EventEmitter();
      streamEvents() { return this.emitter; }
      async start() {}
      async sendPrompt() {
        this.emitter.emit('event', { type: 'status', payload: { status: 'done' }, sessionId: '', seq: 1, ts: Date.now() });
        this.emitter.emit('end');
      }
      async stop() {}
      async listSessions() { return []; }
      async loadSession() {}
      async listModels() { return []; }
    }
    registry.setRemoteFactory((_type, opts) => {
      captured.push(opts);
      return new BareAdapter();
    });
    const views = new Map<string, RemoteHostView>();
    views.set(host.id, {
      id: host.id,
      name: 'vm',
      state: 'connected',
      hello: {
        agents: { 'claude-code': { installed: true, methods: [] } },
        models: { 'claude-code': [] },
        features: ['sandbox', 'trust_repo_config'],
        sandbox: { policy: 'allow', available: true },
        roots: ['/work'],
        homedir: '/home/n',
      },
      allowMcpSecrets: true,
      createdAt: Date.now(),
    } as RemoteHostView);

    const sm = new SessionManager({
      broadcast: () => {},
      getDb: () => db,
      remoteHosts: { view: (id) => views.get(id) },
    } as never);
    const sessionId = await sm.handlePrompt({
      projectId: project.id,
      conversationId: conv.id,
      agent: 'claude-code',
      model: 'claude-sonnet',
      profileId: 'claude-code:sonnet-4.6',
      text: 'hi',
    });
    expect(captured[0]?.sandbox).toBe(true);
    expect(captured[0]?.sandboxPaths).toBeUndefined();
    await vi.waitFor(() => {
      const events = listEventsForSession(db, sessionId);
      const hit = events.some((e) => e.type === 'message'
        && e.sender === 'system'
        && String((e.payload as { chunk?: string }).chunk).includes('remote custom paths require a node update'));
      expect(hit).toBe(true);
    });
  });

  it('old node + explicit sandbox on + remote paths keeps paths for the proxy 501', async () => {
    vi.spyOn(bwrap, 'bwrapAvailable').mockReturnValue(true);
    const db = new Database(':memory:');
    runMigrations(db, migrations);
    seedDefaultSettings(db);
    seedCatalogue(db);
    enableAllAgents(db);
    setDb(db);
    catalogue.load(db);

    const host = createPendingHost(db, 'vm', 'hash', Date.now() + 60_000);
    db.prepare("UPDATE remote_hosts SET status = 'trusted' WHERE id = ?").run(host.id);
    const project = createProject(db, { name: 'p', rootPath: '/work/p', remoteHostId: host.id });
    updateProject(db, project.id, { sandboxPaths: [{ path: '/work/models', mode: 'ro' }] });
    const conv = createConversation(db, { projectId: project.id, title: 'c' });
    setConversationSandbox(db, conv.id, 'on');

    const captured: AdapterFactoryOpts[] = [];
    class BareAdapter implements AgentAdapter {
      private emitter = new EventEmitter();
      streamEvents() { return this.emitter; }
      async start() {}
      async sendPrompt() {
        this.emitter.emit('event', { type: 'status', payload: { status: 'done' }, sessionId: '', seq: 1, ts: Date.now() });
        this.emitter.emit('end');
      }
      async stop() {}
      async listSessions() { return []; }
      async loadSession() {}
      async listModels() { return []; }
    }
    registry.setRemoteFactory((_type, opts) => {
      captured.push(opts);
      return new BareAdapter();
    });
    const views = new Map<string, RemoteHostView>();
    views.set(host.id, {
      id: host.id,
      name: 'vm',
      state: 'connected',
      hello: {
        agents: { 'claude-code': { installed: true, methods: [] } },
        models: { 'claude-code': [] },
        features: ['sandbox', 'trust_repo_config'],
        sandbox: { policy: 'allow', available: true },
        roots: ['/work'],
        homedir: '/home/n',
      },
      allowMcpSecrets: true,
      createdAt: Date.now(),
    } as RemoteHostView);

    const sm = new SessionManager({
      broadcast: () => {},
      getDb: () => db,
      remoteHosts: { view: (id) => views.get(id) },
    } as never);
    await sm.handlePrompt({
      projectId: project.id,
      conversationId: conv.id,
      agent: 'claude-code',
      model: 'claude-sonnet',
      profileId: 'claude-code:sonnet-4.6',
      text: 'hi',
    });
    expect(captured[0]?.sandbox).toBe(true);
    expect(captured[0]?.sandboxPaths).toEqual([{ path: '/work/models', mode: 'ro' }]);
  });

  describe('project custom sandbox (release 1a)', () => {
    function setup() {
      vi.spyOn(bwrap, 'bwrapAvailable').mockReturnValue(true);
      const db = new Database(':memory:');
      runMigrations(db, migrations);
      seedDefaultSettings(db);
      seedCatalogue(db);
      enableAllAgents(db);
      setDb(db);
      catalogue.load(db);
      return db;
    }

    it('passes sandboxMasks to the factory for both handlePrompt and handleCommand', async () => {
      const db = setup();
      const project = createProject(db, { name: 'SecApp', rootPath: '/tmp/secapp' });
      updateProject(db, project.id, {
        sandbox: 'custom',
        sandboxCustom: {
          networkMode: 'host',
          network: { public: false, private: false, localRules: [] },
          masks: ['.env', 'secrets/'],
        },
      });
      const conv = createConversation(db, { projectId: project.id, title: 'c' });

      const captured: AdapterFactoryOpts[] = [];
      class BareAdapter implements AgentAdapter {
        private emitter = new EventEmitter();
        streamEvents() { return this.emitter; }
        async start() {}
        async sendPrompt() {
          this.emitter.emit('event', { type: 'status', payload: { status: 'done' }, sessionId: '', seq: 1, ts: Date.now() });
          this.emitter.emit('end');
        }
        async runCommand() {
          this.emitter.emit('event', { type: 'status', payload: { status: 'done' }, sessionId: '', seq: 1, ts: Date.now() });
          this.emitter.emit('end');
        }
        async stop() {}
        async listSessions() { return []; }
        async loadSession() {}
        async listModels() { return []; }
      }
      registry.register('claude-code', (opts) => {
        if (opts) captured.push(opts);
        return new BareAdapter();
      });

      const sm = new SessionManager({ broadcast: () => {}, getDb: () => db } as never);
      await sm.handlePrompt({
        projectId: project.id,
        conversationId: conv.id,
        agent: 'claude-code',
        model: 'claude-sonnet',
        profileId: 'claude-code:sonnet-4.6',
        text: 'hello',
      });
      await sm.handleCommand({
        projectId: project.id,
        conversationId: conv.id,
        agent: 'claude-code',
        model: 'claude-sonnet',
        profileId: 'claude-code:sonnet-4.6',
        name: 'help',
      });

      expect(captured).toHaveLength(2);
      for (const opts of captured) {
        expect(opts.sandbox).toBe(true);
        expect(opts.sandboxMasks).toEqual(['.env', 'secrets/']);
        expect(opts.sandboxProjectName).toBe('SecApp');
      }
    });

    it('refuses before creating an adapter when custom config is missing/bad, remote host, or controlled (prompt + command)', async () => {
      const db = setup();
      const factorySpy = vi.fn(() => {
        throw new Error('factory should not be called');
      });
      registry.register('claude-code', factorySpy);
      registry.setRemoteFactory(factorySpy);

      const sm = new SessionManager({ broadcast: () => {}, getDb: () => db } as never);

      // Case 1: missing/corrupt sandbox_custom
      const pBad = createProject(db, { name: 'BadCfg', rootPath: '/tmp/bad' });
      db.prepare('UPDATE projects SET sandbox = ?, sandbox_custom = ? WHERE id = ?').run('custom', '{corrupt', pBad.id);
      const cBad = createConversation(db, { projectId: pBad.id, title: 'c' });

      const s1 = await sm.handlePrompt({
        projectId: pBad.id, conversationId: cBad.id, agent: 'claude-code',
        model: 'claude-sonnet', profileId: 'claude-code:sonnet-4.6', text: 'hi',
      });
      expect(listEventsForSession(db, s1).some((e) => e.type === 'error' && String((e.payload as { message?: string }).message).includes('missing or invalid'))).toBe(true);

      const s2 = await sm.handleCommand({
        projectId: pBad.id, conversationId: cBad.id, agent: 'claude-code',
        model: 'claude-sonnet', profileId: 'claude-code:sonnet-4.6', name: 'help',
      });
      expect(listEventsForSession(db, s2).some((e) => e.type === 'error' && String((e.payload as { message?: string }).message).includes('missing or invalid'))).toBe(true);

      // Case 2: controlled networkMode whose bridge cannot be prepared
      const pCtrl = createProject(db, { name: 'Ctrl', rootPath: '/tmp/ctrl' });
      db.prepare('UPDATE projects SET sandbox = ?, sandbox_custom = ? WHERE id = ?').run(
        'custom',
        JSON.stringify({ networkMode: 'controlled', network: { public: false, private: false, localRules: [] }, masks: [] }),
        pCtrl.id,
      );
      const cCtrl = createConversation(db, { projectId: pCtrl.id, title: 'c' });
      const smCtrl = new SessionManager({
        broadcast: () => {},
        getDb: () => db,
        prepareProjectNet: async () => { throw new Error('controlled network unavailable'); },
      } as never);
      const s3 = await smCtrl.handlePrompt({
        projectId: pCtrl.id, conversationId: cCtrl.id, agent: 'claude-code',
        model: 'claude-sonnet', profileId: 'claude-code:sonnet-4.6', text: 'hi',
      });
      expect(listEventsForSession(db, s3).some((e) => e.type === 'error' && String((e.payload as { message?: string }).message).includes('controlled network unavailable'))).toBe(true);

      // Case 3: remote-host project with custom sandbox
      const host = createPendingHost(db, 'vm', 'hash', Date.now() + 60_000);
      db.prepare("UPDATE remote_hosts SET status = 'trusted' WHERE id = ?").run(host.id);
      const pRem = createProject(db, { name: 'Rem', rootPath: '/work/rem', remoteHostId: host.id });
      db.prepare('UPDATE projects SET sandbox = ?, sandbox_custom = ? WHERE id = ?').run(
        'custom',
        JSON.stringify({ networkMode: 'host', network: { public: false, private: false, localRules: [] }, masks: ['.env'] }),
        pRem.id,
      );
      const cRem = createConversation(db, { projectId: pRem.id, title: 'c' });
      const views = new Map<string, RemoteHostView>();
      views.set(host.id, {
        id: host.id,
        name: 'vm',
        state: 'connected',
        hello: {
          agents: { 'claude-code': { installed: true, methods: [] } },
          models: { 'claude-code': [] },
          features: ['sandbox', 'trust_repo_config'],
          sandbox: { policy: 'allow', available: true },
          roots: ['/work'],
          homedir: '/home/n',
        },
        allowMcpSecrets: true,
        createdAt: Date.now(),
      } as RemoteHostView);
      const smRem = new SessionManager({
        broadcast: () => {},
        getDb: () => db,
        remoteHosts: { view: (id) => views.get(id) },
      } as never);
      const s4 = await smRem.handlePrompt({
        projectId: pRem.id, conversationId: cRem.id, agent: 'claude-code',
        model: 'claude-sonnet', profileId: 'claude-code:sonnet-4.6', text: 'hi',
      });
      expect(listEventsForSession(db, s4).some((e) => e.type === 'error' && String((e.payload as { message?: string }).message).includes('Update tierwyn node'))).toBe(true);

      expect(factorySpy).not.toHaveBeenCalled();
    });

    it('controlled network: net reaches the factory, providerWebOff reaches start, bridge closes (prompt + command)', async () => {
      const db = setup();
      const project = createProject(db, { name: 'Net', rootPath: '/tmp/net' });
      updateProject(db, project.id, {
        sandbox: 'custom',
        sandboxCustom: {
          networkMode: 'controlled',
          network: { public: false, private: false, localRules: [] },
          masks: [],
        },
      });
      const conv = createConversation(db, { projectId: project.id, title: 'c' });
      const captured: AdapterFactoryOpts[] = [];
      const configs: Array<{ providerWebOff?: boolean }> = [];
      let failStart = false;
      class NetAdapter implements AgentAdapter {
        private emitter = new EventEmitter();
        streamEvents() { return this.emitter; }
        async start(config: { providerWebOff?: boolean }) {
          configs.push(config);
          if (failStart) throw new Error('boom');
        }
        async sendPrompt() { this.finish(); }
        async runCommand() { this.finish(); }
        private finish() {
          this.emitter.emit('event', { type: 'status', payload: { status: 'done' }, sessionId: '', seq: 1, ts: Date.now() });
          this.emitter.emit('end');
        }
        async stop() {}
        async listSessions() { return []; }
        async loadSession() {}
        async listModels() { return []; }
      }
      registry.register('claude-code', (opts) => { if (opts) captured.push(opts); return new NetAdapter(); });
      const net = { proxySock: '/r/p.sock', hubSock: '/r/h.sock', hubPort: 8787, forwarderPath: '/f.mjs' };
      const close = vi.fn(async () => {});
      const sm = new SessionManager({
        broadcast: () => {},
        getDb: () => db,
        prepareProjectNet: async () => ({ net, bridge: { close } }),
      } as never);
      const base = {
        projectId: project.id, conversationId: conv.id, agent: 'claude-code',
        model: 'claude-sonnet', profileId: 'claude-code:sonnet-4.6',
      };
      await sm.handlePrompt({ ...base, text: 'hi' });
      await sm.handleCommand({ ...base, name: 'help' });
      await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(2));
      expect(captured.map((o) => o.net)).toEqual([net, net]);
      expect(configs.map((c) => c.providerWebOff)).toEqual([true, true]);

      failStart = true;
      await sm.handlePrompt({ ...base, text: 'again' });
      await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(3));
    });

    it('refuses Grok Bot under a controlled network', async () => {
      const db = setup();
      updateGeneralSettings(db, { grokBotInProjectChats: true });
      const project = createProject(db, { name: 'Grok', rootPath: '/tmp/grok' });
      updateProject(db, project.id, {
        sandbox: 'custom',
        sandboxCustom: { networkMode: 'controlled', network: { public: true, private: false, localRules: [] }, masks: [] },
      });
      const conv = createConversation(db, { projectId: project.id, title: 'c' });
      const factory = vi.fn(() => { throw new Error('factory should not be called'); });
      registry.register('grok-bot', factory);
      const sm = new SessionManager({ broadcast: () => {}, getDb: () => db } as never);
      const sid = await sm.handlePrompt({
        projectId: project.id, conversationId: conv.id, agent: 'grok-bot',
        model: 'default', profileId: 'grok-bot:default', text: 'hi',
      });
      expect(listEventsForSession(db, sid).some((e) => e.type === 'error'
        && String((e.payload as { message?: string }).message).includes('Grok Bot cannot run'))).toBe(true);
      expect(factory).not.toHaveBeenCalled();
    });

    it('does not adopt a parked session when project custom sandbox config changes', async () => {
      const db = setup();
      const project = createProject(db, { name: 'Park', rootPath: '/tmp/park' });
      updateProject(db, project.id, {
        sandbox: 'custom',
        sandboxCustom: {
          networkMode: 'host',
          network: { public: false, private: false, localRules: [] },
          masks: ['.env'],
        },
      });
      const conv = createConversation(db, { projectId: project.id, title: 'c' });

      const captured: AdapterFactoryOpts[] = [];
      const stopSpy = vi.fn(async () => {});
      class HoldOpenAdapter implements AgentAdapter {
        private emitter = new EventEmitter();
        streamEvents() { return this.emitter; }
        async start() {}
        async sendPrompt() {
          // Emit done without 'end' so the session parks open
          this.emitter.emit('event', { type: 'status', payload: { status: 'done' }, sessionId: '', seq: 1, ts: Date.now() });
        }
        async stop() { await stopSpy(); this.emitter.emit('end'); }
        async listSessions() { return []; }
        async loadSession() {}
        async listModels() { return []; }
      }
      registry.register('claude-code', (opts) => {
        if (opts) captured.push(opts);
        return new HoldOpenAdapter();
      });

      const sm = new SessionManager({ broadcast: () => {}, getDb: () => db } as never);
      await sm.handlePrompt({
        projectId: project.id, conversationId: conv.id, agent: 'claude-code',
        model: 'claude-sonnet', profileId: 'claude-code:sonnet-4.6', text: 'turn 1',
      });
      expect(captured).toHaveLength(1);
      expect(captured[0]?.sandboxMasks).toEqual(['.env']);

      // Change masks without manually calling reap — parked adoption must reject the stale fingerprint
      updateProject(db, project.id, {
        sandboxCustom: {
          networkMode: 'host',
          network: { public: false, private: false, localRules: [] },
          masks: ['.env', '*.pem'],
        },
      });

      await sm.handlePrompt({
        projectId: project.id, conversationId: conv.id, agent: 'claude-code',
        model: 'claude-sonnet', profileId: 'claude-code:sonnet-4.6', text: 'turn 2',
      });
      expect(stopSpy).toHaveBeenCalledTimes(1);
      expect(captured).toHaveLength(2);
      expect(captured[1]?.sandboxMasks).toEqual(['.env', '*.pem']);
    });

    it('remote Custom project with sandbox_masks forwards sandboxCustom on prompt and command paths', async () => {
      const db = setup();
      const host = createPendingHost(db, 'vm-masks', 'hash', Date.now() + 60_000);
      db.prepare("UPDATE remote_hosts SET status = 'trusted' WHERE id = ?").run(host.id);
      const project = createProject(db, { name: 'RemCustom', rootPath: '/srv/app', remoteHostId: host.id });
      updateProject(db, project.id, {
        sandbox: 'custom',
        sandboxCustom: {
          networkMode: 'host',
          network: { public: false, private: false, localRules: [] },
          masks: ['.env', 'secrets/'],
        },
      });
      const conv = createConversation(db, { projectId: project.id, title: 'c' });

      const captured: AdapterFactoryOpts[] = [];
      class DoneAdapter implements AgentAdapter {
        private emitter = new EventEmitter();
        streamEvents() { return this.emitter; }
        async start() {}
        async sendPrompt() {
          this.emitter.emit('event', { type: 'status', payload: { status: 'done' }, sessionId: '', seq: 1, ts: Date.now() });
          this.emitter.emit('end');
        }
        async runCommand() {
          this.emitter.emit('event', { type: 'status', payload: { status: 'done' }, sessionId: '', seq: 1, ts: Date.now() });
          this.emitter.emit('end');
        }
        async stop() {}
        async listSessions() { return []; }
        async loadSession() {}
        async listModels() { return []; }
      }
      registry.setRemoteFactory((_t, opts) => {
        captured.push(opts);
        return new DoneAdapter();
      });
      const hostView: RemoteHostView = {
        id: host.id,
        name: 'vm-masks',
        state: 'connected',
        allowMcpSecrets: true,
        allowAgentEnvSecrets: false,
        createdAt: Date.now(),
        hello: {
          agents: { 'claude-code': { installed: true, methods: [] } },
          models: { 'claude-code': [] },
          features: ['sandbox', 'sandbox_masks', 'trust_repo_config'],
          sandbox: { policy: 'allow', available: true },
        },
      };
      const sm = new SessionManager({
        broadcast: () => {},
        getDb: () => db,
        remoteHosts: { view: () => hostView },
      } as never);

      await sm.handlePrompt({
        projectId: project.id, conversationId: conv.id, agent: 'claude-code',
        model: 'claude-sonnet', profileId: 'claude-code:sonnet-4.6', text: 'hi',
      });
      await sm.handleCommand({
        projectId: project.id, conversationId: conv.id, agent: 'claude-code',
        model: 'claude-sonnet', profileId: 'claude-code:sonnet-4.6', name: 'status', args: '',
      });
      expect(captured).toHaveLength(2);
      expect(captured[0]?.sandboxCustom).toEqual({ projectName: 'RemCustom', masks: ['.env', 'secrets/'] });
      expect(captured[1]?.sandboxCustom).toEqual({ projectName: 'RemCustom', masks: ['.env', 'secrets/'] });
    });

    it('remote Custom project without sandbox_masks refuses before creating adapter', async () => {
      const db = setup();
      const host = createPendingHost(db, 'vm-old', 'hash', Date.now() + 60_000);
      db.prepare("UPDATE remote_hosts SET status = 'trusted' WHERE id = ?").run(host.id);
      const project = createProject(db, { name: 'RemOld', rootPath: '/srv/app', remoteHostId: host.id });
      updateProject(db, project.id, {
        sandbox: 'custom',
        sandboxCustom: {
          networkMode: 'host',
          network: { public: false, private: false, localRules: [] },
          masks: [],
        },
      });
      const conv = createConversation(db, { projectId: project.id, title: 'c' });

      const factorySpy = vi.fn(() => { throw new Error('should not be called'); });
      registry.setRemoteFactory(factorySpy);
      const hostView: RemoteHostView = {
        id: host.id,
        name: 'vm-old',
        state: 'connected',
        allowMcpSecrets: true,
        allowAgentEnvSecrets: false,
        createdAt: Date.now(),
        hello: {
          agents: { 'claude-code': { installed: true, methods: [] } },
          models: { 'claude-code': [] },
          features: ['sandbox', 'trust_repo_config'],
          sandbox: { policy: 'allow', available: true },
        },
      };
      const sm = new SessionManager({
        broadcast: () => {},
        getDb: () => db,
        remoteHosts: { view: () => hostView },
      } as never);

      const sid = await sm.handlePrompt({
        projectId: project.id, conversationId: conv.id, agent: 'claude-code',
        model: 'claude-sonnet', profileId: 'claude-code:sonnet-4.6', text: 'hi',
      });
      expect(factorySpy).not.toHaveBeenCalled();
      expect(listEventsForSession(db, sid).some((e) => e.type === 'error'
        && String((e.payload as { message?: string }).message).includes('Update tierwyn node'))).toBe(true);
    });

    it('Phase 3b: remote controlled network forwards custom.net, skips hub bridge, sets providerWebOff, and emits blocked-host notice', async () => {
      const db = setup();
      const host = createPendingHost(db, 'vm-net', 'hash', Date.now() + 60_000);
      db.prepare("UPDATE remote_hosts SET status = 'trusted' WHERE id = ?").run(host.id);
      const project = createProject(db, { name: 'RemNet', rootPath: '/srv/app', remoteHostId: host.id });
      updateProject(db, project.id, {
        sandbox: 'custom',
        sandboxCustom: {
          networkMode: 'controlled',
          network: { public: false, private: false, localRules: [] },
          masks: ['.env'],
        },
      });
      const conv = createConversation(db, { projectId: project.id, title: 'c' });
      const seenFactory: AdapterFactoryOpts[] = [];
      const seenStartConfigs: SessionConfig[] = [];
      const prepareNetSpy = vi.fn(() => { throw new Error('hub bridge must not run for remote projects'); });
      const emitter = new EventEmitter();
      const fakeRemoteAdapter = {
        start: async (cfg: SessionConfig) => { seenStartConfigs.push(cfg); },
        sendPrompt: async () => {
          emitter.emit('event', { type: 'status', sessionId: 's', seq: 1, ts: 1, payload: { status: 'done' } });
          emitter.emit('end');
        },
        streamEvents: () => emitter,
        stop: async () => {},
        listSessions: async () => [],
        loadSession: async () => {},
        listModels: async () => [],
        turnDenied: () => ['blocked.remote.example'],
        turnBlocked: () => ['blocked.remote.example'],
        resetTurnDenied: () => {},
        close: async () => {},
      };
      registry.setRemoteFactory((_t, opts) => {
        seenFactory.push(opts);
        return fakeRemoteAdapter;
      });
      const hostView: RemoteHostView = {
        id: host.id,
        name: 'vm-net',
        state: 'connected',
        allowMcpSecrets: true,
        allowAgentEnvSecrets: false,
        createdAt: Date.now(),
        hello: {
          agents: { 'claude-code': { installed: true, methods: [] } },
          models: { 'claude-code': [] },
          features: ['sandbox', 'sandbox_masks', 'sandbox_net', 'trust_repo_config'],
          sandbox: { policy: 'allow', available: true, netAvailable: true },
        },
      };
      const sm = new SessionManager({
        broadcast: () => {},
        getDb: () => db,
        remoteHosts: { view: () => hostView },
        prepareProjectNet: prepareNetSpy as never,
      } as never);

      const sid = await sm.handlePrompt({
        projectId: project.id, conversationId: conv.id, agent: 'claude-code',
        model: 'claude-sonnet', profileId: 'claude-code:sonnet-4.6', text: 'hi',
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(prepareNetSpy).not.toHaveBeenCalled();
      expect(seenFactory[0]?.sandboxCustom?.net).toMatchObject({
        network: { public: false, private: false, localRules: [] },
        projectId: project.id,
        conversationId: conv.id,
      });
      expect(seenStartConfigs[0]?.providerWebOff).toBe(true);
      const events = listEventsForSession(db, sid);
      expect(events.some((e) => e.type === 'message'
        && String((e.payload as { chunk?: string }).chunk).includes('`blocked.remote.example`'))).toBe(true);
    });

    it('Phase 3b: remote controlled network fails closed when node lacks sandbox_net or netAvailable', async () => {
      const db = setup();
      const host = createPendingHost(db, 'vm-3a', 'hash', Date.now() + 60_000);
      db.prepare("UPDATE remote_hosts SET status = 'trusted' WHERE id = ?").run(host.id);
      const project = createProject(db, { name: 'Rem3a', rootPath: '/srv/app', remoteHostId: host.id });
      updateProject(db, project.id, {
        sandbox: 'custom',
        sandboxCustom: {
          networkMode: 'controlled',
          network: { public: false, private: false, localRules: [] },
          masks: [],
        },
      });
      const conv = createConversation(db, { projectId: project.id, title: 'c' });
      const factorySpy = vi.fn(() => { throw new Error('should not be called'); });
      registry.setRemoteFactory(factorySpy);
      const hostView: RemoteHostView = {
        id: host.id,
        name: 'vm-3a',
        state: 'connected',
        allowMcpSecrets: true,
        allowAgentEnvSecrets: false,
        createdAt: Date.now(),
        hello: {
          agents: { 'claude-code': { installed: true, methods: [] } },
          models: { 'claude-code': [] },
          features: ['sandbox', 'sandbox_masks', 'trust_repo_config'],
          sandbox: { policy: 'allow', available: true },
        },
      };
      const sm = new SessionManager({
        broadcast: () => {},
        getDb: () => db,
        remoteHosts: { view: () => hostView },
      } as never);

      const sid1 = await sm.handlePrompt({
        projectId: project.id, conversationId: conv.id, agent: 'claude-code',
        model: 'claude-sonnet', profileId: 'claude-code:sonnet-4.6', text: 'hi',
      });
      expect(factorySpy).not.toHaveBeenCalled();
      expect(listEventsForSession(db, sid1).some((e) => e.type === 'error'
        && String((e.payload as { message?: string }).message).includes('Update tierwyn node'))).toBe(true);

      // Now advertise sandbox_net but netAvailable: false
      hostView.hello.features = ['sandbox', 'sandbox_masks', 'sandbox_net', 'trust_repo_config'];
      hostView.hello.sandbox = { policy: 'allow', available: true, netAvailable: false };
      const sid2 = await sm.handlePrompt({
        projectId: project.id, conversationId: conv.id, agent: 'claude-code',
        model: 'claude-sonnet', profileId: 'claude-code:sonnet-4.6', text: 'hi',
      });
      expect(factorySpy).not.toHaveBeenCalled();
      expect(listEventsForSession(db, sid2).some((e) => e.type === 'error'
        && String((e.payload as { message?: string }).message).includes('Controlled network is unavailable'))).toBe(true);
    });
  });
});
