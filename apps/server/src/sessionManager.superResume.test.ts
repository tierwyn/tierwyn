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
import { registry } from './registry.js';
import { setDb } from './db/index.js';
import { createProject } from './repositories/projects.js';
import { createConversation } from './repositories/conversations.js';
import { appendEvent } from './repositories/events.js';
import { listHandoffs } from './repositories/handoffs.js';
import { ensureDefaultSuper, updateSuper } from './repositories/super.js';
import { encodeFp, makeFingerprint } from './spawn/preamble-mode.js';
import { grantFingerprint } from './super/access.js';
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

describe('SessionManager Super hybrid resume', () => {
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
    dataDir = mkdtempSync(join(tmpdir(), 'tierwyn-super-resume-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  function registerFakeClaude(opts: {
    nativeAvailable: boolean;
    summaryReply?: string;
    onSummaryCall?: () => void;
    started: SessionConfig[];
    prompts: string[];
  }) {
    registry.register('claude-code', () => {
      const emitter = new EventEmitter();
      const adapter: AgentAdapter = {
        streamEvents() { return emitter; },
        async start(cfg: SessionConfig) {
          // Compactor runner starts with a sessionId starting with 'compact-' or no conversationId
          if (cfg.sessionId.startsWith('compact-') || !cfg.conversationId) return;
          opts.started.push(cfg);
        },
        async sendPrompt(text: string) {
          if (text.includes('You are compacting a coding conversation')) {
            opts.onSummaryCall?.();
            emitter.emit('event', { type: 'message', payload: { chunk: opts.summaryReply ?? 'SUMMARY', final: true }, sessionId: '', seq: 1, ts: Date.now() });
            emitter.emit('event', { type: 'status', payload: { status: 'done' }, sessionId: '', seq: 2, ts: Date.now() });
            emitter.emit('end');
            return;
          }
          opts.prompts.push(text);
          emitter.emit('event', { type: 'status', payload: { status: 'running' }, sessionId: '', seq: 1, ts: Date.now() });
          emitter.emit('event', { type: 'status', payload: { status: 'done' }, sessionId: '', seq: 2, ts: Date.now() });
          emitter.emit('end');
        },
        async stop() { emitter.emit('end'); },
        async isNativeSessionAvailable(id: string) { return opts.nativeAvailable && id === 'native-super-1'; },
        async listSessions() {
          return opts.nativeAvailable
            ? [{ nativeSessionId: 'native-super-1', cwd: dataDir, updatedAt: Date.now() }]
            : [];
        },
        async loadSession() {},
        async listModels() { return []; },
      };
      return adapter;
    });
  }

  it('1. idle reset (prior session 2h old): handoff mode=fresh and prompt contains Inbox tail with prior operator message', async () => {
    const superAgent = ensureDefaultSuper(db, dataDir)!;
    updateSuper(db, superAgent.id, { profileId: 'claude-code:sonnet-4.6', enabled: true });
    const inboxId = superAgent.conversationId!;
    const twoHoursAgo = Date.now() - 2 * 60 * 60_000;

    db.prepare(
      `INSERT INTO sessions (id, conversation_id, agent_id, agent_model_id, native_session_id, context_window_pct, created_at, updated_at)
       VALUES (?, ?, 'claude-code', 'claude-code:sonnet-4.6', 'native-super-1', 10, ?, ?)`,
    ).run('prior-idle', inboxId, twoHoursAgo, twoHoursAgo);
    appendEvent(db, {
      sessionId: 'prior-idle',
      type: 'prompt',
      sender: 'user',
      ts: twoHoursAgo,
      payload: { text: 'Can you check why the Tierwyn build is red?' },
    });

    const started: SessionConfig[] = [];
    const prompts: string[] = [];
    registerFakeClaude({ nativeAvailable: true, started, prompts });

    const ml = mockLaunch();
    const sm = new SessionManager({
      broadcast: () => {},
      getDb: () => db,
      dataDir,
      prepareSuperLaunch: ml.prepare,
    } as never);

    await sm.handlePrompt({
      projectId: superAgent.projectId,
      conversationId: inboxId,
      agent: 'claude-code',
      model: 'claude-sonnet',
      profileId: 'claude-code:sonnet-4.6',
      text: 'Any update?',
    });

    await vi.waitFor(() => expect(prompts.length).toBe(1));
    expect(ml.prepare).toHaveBeenCalledWith(db, expect.objectContaining({ preserveSession: false }));
    expect(started[0]?.nativeSessionId).toBeUndefined();
    expect(prompts[0]).toContain('Inbox tail');
    expect(prompts[0]).toContain('Can you check why the Tierwyn build is red?');

    const handoffs = listHandoffs(db, inboxId);
    expect(handoffs).toHaveLength(1);
    expect(handoffs[0]!.resolved_mode).toBe('fresh');
  });

  it('2. flowing (prior session 5m old, pct 10, native available): native resume with stub preamble and no Inbox tail', async () => {
    const superAgent = ensureDefaultSuper(db, dataDir)!;
    updateSuper(db, superAgent.id, { profileId: 'claude-code:sonnet-4.6', enabled: true });
    const inboxId = superAgent.conversationId!;
    const fiveMinAgo = Date.now() - 5 * 60_000;

    const grantFp = grantFingerprint(db, superAgent.id, superAgent.settings.masks);
    const matchingFp = makeFingerprint('super', { v: 3, grantFp, limits: superAgent.settings.limits });
    db.prepare(
      `INSERT INTO sessions (id, conversation_id, agent_id, agent_model_id, native_session_id, context_window_pct, created_at, updated_at, preamble_fp)
       VALUES (?, ?, 'claude-code', 'claude-code:sonnet-4.6', 'native-super-1', 10, ?, ?, ?)`,
    ).run('prior-flow', inboxId, fiveMinAgo, fiveMinAgo, encodeFp(matchingFp, fiveMinAgo, 0));
    appendEvent(db, {
      sessionId: 'prior-flow',
      type: 'prompt',
      sender: 'user',
      ts: fiveMinAgo,
      payload: { text: 'earlier question' },
    });

    const started: SessionConfig[] = [];
    const prompts: string[] = [];
    registerFakeClaude({ nativeAvailable: true, started, prompts });

    const ml = mockLaunch();
    const sm = new SessionManager({
      broadcast: () => {},
      getDb: () => db,
      dataDir,
      prepareSuperLaunch: ml.prepare,
    } as never);

    await sm.handlePrompt({
      projectId: superAgent.projectId,
      conversationId: inboxId,
      agent: 'claude-code',
      model: 'claude-sonnet',
      profileId: 'claude-code:sonnet-4.6',
      text: 'follow-up',
    });

    await vi.waitFor(() => expect(prompts.length).toBe(1));
    expect(ml.prepare).toHaveBeenCalledWith(db, expect.objectContaining({ preserveSession: true }));
    expect(started[0]?.nativeSessionId).toBe('native-super-1');
    expect(prompts[0]).toContain('Coordinator session continues.');
    expect(prompts[0]).not.toContain('Inbox tail');
    expect(listHandoffs(db, inboxId)).toHaveLength(0);
  });

  it('3. budget compaction (5m old, pct 60 of 200K = 120K): compacted priming with SUMMARY and no Inbox tail', async () => {
    const superAgent = ensureDefaultSuper(db, dataDir)!;
    updateSuper(db, superAgent.id, { profileId: 'claude-code:sonnet-4.6', enabled: true });
    const inboxId = superAgent.conversationId!;
    const fiveMinAgo = Date.now() - 5 * 60_000;

    db.prepare(`UPDATE agent_models SET context_window = 200000 WHERE id = 'claude-code:sonnet-4.6'`).run();
    catalogue.load(db);

    db.prepare(
      `INSERT INTO sessions (id, conversation_id, agent_id, agent_model_id, native_session_id, context_window_pct, created_at, updated_at)
       VALUES (?, ?, 'claude-code', 'claude-code:sonnet-4.6', 'native-super-1', 60, ?, ?)`,
    ).run('prior-heavy', inboxId, fiveMinAgo, fiveMinAgo);
    appendEvent(db, {
      sessionId: 'prior-heavy',
      type: 'prompt',
      sender: 'user',
      ts: fiveMinAgo,
      payload: { text: 'heavy work in progress' },
    });

    const started: SessionConfig[] = [];
    const prompts: string[] = [];
    let summaryCalls = 0;
    registerFakeClaude({
      nativeAvailable: true,
      summaryReply: 'SUMMARY-COMPACTED-SUPER',
      onSummaryCall: () => { summaryCalls++; },
      started,
      prompts,
    });

    const ml = mockLaunch();
    const sm = new SessionManager({
      broadcast: () => {},
      getDb: () => db,
      dataDir,
      prepareSuperLaunch: ml.prepare,
    } as never);

    await sm.handlePrompt({
      projectId: superAgent.projectId,
      conversationId: inboxId,
      agent: 'claude-code',
      model: 'claude-sonnet',
      profileId: 'claude-code:sonnet-4.6',
      text: 'continue please',
    });

    await vi.waitFor(() => expect(prompts.length).toBe(1));
    expect(ml.prepare).toHaveBeenCalledWith(db, expect.objectContaining({ preserveSession: false }));
    expect(summaryCalls).toBe(1);
    expect(started[0]?.nativeSessionId).toBeUndefined();
    expect(prompts[0]).toContain('SUMMARY-COMPACTED-SUPER');
    expect(prompts[0]).not.toContain('Inbox tail');

    const handoffs = listHandoffs(db, inboxId);
    expect(handoffs).toHaveLength(1);
    expect(handoffs[0]!.resolved_mode).toBe('compacted');
  });

  it('4. flowing but native unavailable: fresh with Inbox tail and summariser runner not called', async () => {
    const superAgent = ensureDefaultSuper(db, dataDir)!;
    updateSuper(db, superAgent.id, { profileId: 'claude-code:sonnet-4.6', enabled: true });
    const inboxId = superAgent.conversationId!;
    const fiveMinAgo = Date.now() - 5 * 60_000;

    db.prepare(
      `INSERT INTO sessions (id, conversation_id, agent_id, agent_model_id, native_session_id, context_window_pct, created_at, updated_at)
       VALUES (?, ?, 'claude-code', 'claude-code:sonnet-4.6', 'native-lost', 10, ?, ?)`,
    ).run('prior-lost', inboxId, fiveMinAgo, fiveMinAgo);
    appendEvent(db, {
      sessionId: 'prior-lost',
      type: 'prompt',
      sender: 'user',
      ts: fiveMinAgo,
      payload: { text: 'remember lost session context' },
    });

    const started: SessionConfig[] = [];
    const prompts: string[] = [];
    let summaryCalls = 0;
    registerFakeClaude({
      nativeAvailable: false,
      onSummaryCall: () => { summaryCalls++; },
      started,
      prompts,
    });

    const sm = new SessionManager({
      broadcast: () => {},
      getDb: () => db,
      dataDir,
      prepareSuperLaunch: mockLaunch().prepare,
    } as never);

    await sm.handlePrompt({
      projectId: superAgent.projectId,
      conversationId: inboxId,
      agent: 'claude-code',
      model: 'claude-sonnet',
      profileId: 'claude-code:sonnet-4.6',
      text: 'still there?',
    });

    await vi.waitFor(() => expect(prompts.length).toBe(1));
    expect(summaryCalls).toBe(0);
    expect(started[0]?.nativeSessionId).toBeUndefined();
    expect(prompts[0]).toContain('Inbox tail');
    expect(prompts[0]).toContain('remember lost session context');

    const handoffs = listHandoffs(db, inboxId);
    expect(handoffs).toHaveLength(1);
    expect(handoffs[0]!.resolved_mode).toBe('fresh');
  });

  it('5. non-Super conversation unaffected (native resume still chosen even when 2h old)', async () => {
    const regularProj = createProject(db, { name: 'RegularApp', rootPath: dataDir });
    const regularConv = createConversation(db, { projectId: regularProj.id, title: 'Normal thread' });
    const twoHoursAgo = Date.now() - 2 * 60 * 60_000;

    db.prepare(
      `INSERT INTO sessions (id, conversation_id, agent_id, agent_model_id, native_session_id, created_at, updated_at)
       VALUES (?, ?, 'claude-code', 'claude-code:sonnet-4.6', 'native-super-1', ?, ?)`,
    ).run('prior-regular', regularConv.id, twoHoursAgo, twoHoursAgo);

    const started: SessionConfig[] = [];
    const prompts: string[] = [];
    registerFakeClaude({ nativeAvailable: true, started, prompts });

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
    expect(started[0]?.nativeSessionId).toBe('native-super-1');
    expect(prompts[0]).not.toContain('Inbox tail');
  });

  it('6. handleCommand after idle reset gets full Super preamble and Inbox tail (M1)', async () => {
    const superAgent = ensureDefaultSuper(db, dataDir)!;
    updateSuper(db, superAgent.id, { profileId: 'claude-code:sonnet-4.6', enabled: true });
    const inboxId = superAgent.conversationId!;
    const twoHoursAgo = Date.now() - 2 * 60 * 60_000;

    db.prepare(
      `INSERT INTO sessions (id, conversation_id, agent_id, agent_model_id, native_session_id, context_window_pct, created_at, updated_at)
       VALUES (?, ?, 'claude-code', 'claude-code:sonnet-4.6', 'native-super-1', 10, ?, ?)`,
    ).run('prior-cmd-idle', inboxId, twoHoursAgo, twoHoursAgo);
    appendEvent(db, {
      sessionId: 'prior-cmd-idle',
      type: 'prompt',
      sender: 'user',
      ts: twoHoursAgo,
      payload: { text: 'Earlier operator request before slash command' },
    });

    const started: SessionConfig[] = [];
    const prompts: string[] = [];
    registerFakeClaude({ nativeAvailable: true, started, prompts });

    const ml = mockLaunch();
    const sm = new SessionManager({
      broadcast: () => {},
      getDb: () => db,
      dataDir,
      prepareSuperLaunch: ml.prepare,
    } as never);

    await sm.handleCommand({
      projectId: superAgent.projectId,
      conversationId: inboxId,
      agent: 'claude-code',
      model: 'claude-sonnet',
      profileId: 'claude-code:sonnet-4.6',
      name: 'status',
      args: 'check',
    });

    await vi.waitFor(() => expect(prompts.length).toBe(1));
    expect(ml.prepare).toHaveBeenCalledWith(db, expect.objectContaining({ preserveSession: false }));
    expect(started[0]?.nativeSessionId).toBeUndefined();
    expect(prompts[0]).toContain('You are the Coordinator');
    expect(prompts[0]).toContain('Inbox tail');
    expect(prompts[0]).toContain('Earlier operator request before slash command');
    expect(prompts[0]).toContain('/status check');
  });

  it('7. explicit handoffOverride on a flowing turn wipes super-home (preserveSession: false)', async () => {
    const superAgent = ensureDefaultSuper(db, dataDir)!;
    updateSuper(db, superAgent.id, { profileId: 'claude-code:sonnet-4.6', enabled: true });
    const inboxId = superAgent.conversationId!;
    const fiveMinAgo = Date.now() - 5 * 60_000;

    db.prepare(
      `INSERT INTO sessions (id, conversation_id, agent_id, agent_model_id, native_session_id, context_window_pct, created_at, updated_at)
       VALUES (?, ?, 'claude-code', 'claude-code:sonnet-4.6', 'native-super-1', 10, ?, ?)`,
    ).run('prior-explicit-reset', inboxId, fiveMinAgo, fiveMinAgo);
    appendEvent(db, {
      sessionId: 'prior-explicit-reset',
      type: 'prompt',
      sender: 'user',
      ts: fiveMinAgo,
      payload: { text: 'earlier question' },
    });

    const started: SessionConfig[] = [];
    const prompts: string[] = [];
    registerFakeClaude({ nativeAvailable: true, started, prompts });

    const ml = mockLaunch();
    const sm = new SessionManager({
      broadcast: () => {},
      getDb: () => db,
      dataDir,
      prepareSuperLaunch: ml.prepare,
    } as never);

    await sm.handlePrompt({
      projectId: superAgent.projectId,
      conversationId: inboxId,
      agent: 'claude-code',
      model: 'claude-sonnet',
      profileId: 'claude-code:sonnet-4.6',
      text: 'start over',
      handoffOverride: 'fresh',
    });

    await vi.waitFor(() => expect(prompts.length).toBe(1));
    expect(ml.prepare).toHaveBeenCalledWith(db, expect.objectContaining({ preserveSession: false }));
    expect(started[0]?.nativeSessionId).toBeUndefined();
  });

  it('8. flowing handleCommand preserves super-home (preserveSession: true)', async () => {
    const superAgent = ensureDefaultSuper(db, dataDir)!;
    updateSuper(db, superAgent.id, { profileId: 'claude-code:sonnet-4.6', enabled: true });
    const inboxId = superAgent.conversationId!;
    const fiveMinAgo = Date.now() - 5 * 60_000;

    db.prepare(
      `INSERT INTO sessions (id, conversation_id, agent_id, agent_model_id, native_session_id, context_window_pct, created_at, updated_at)
       VALUES (?, ?, 'claude-code', 'claude-code:sonnet-4.6', 'native-super-1', 10, ?, ?)`,
    ).run('prior-cmd-flow', inboxId, fiveMinAgo, fiveMinAgo);
    appendEvent(db, {
      sessionId: 'prior-cmd-flow',
      type: 'prompt',
      sender: 'user',
      ts: fiveMinAgo,
      payload: { text: 'earlier question' },
    });

    const started: SessionConfig[] = [];
    const prompts: string[] = [];
    registerFakeClaude({ nativeAvailable: true, started, prompts });

    const ml = mockLaunch();
    const sm = new SessionManager({
      broadcast: () => {},
      getDb: () => db,
      dataDir,
      prepareSuperLaunch: ml.prepare,
    } as never);

    await sm.handleCommand({
      projectId: superAgent.projectId,
      conversationId: inboxId,
      agent: 'claude-code',
      model: 'claude-sonnet',
      profileId: 'claude-code:sonnet-4.6',
      name: 'status',
      args: 'check',
    });

    await vi.waitFor(() => expect(prompts.length).toBe(1));
    expect(ml.prepare).toHaveBeenCalledWith(db, expect.objectContaining({ preserveSession: true }));
    expect(started[0]?.nativeSessionId).toBe('native-super-1');
  });

  it('9. rules edited since the last full preamble: native resume gets a full preamble with the rules', async () => {
    const superAgent = ensureDefaultSuper(db, dataDir)!;
    updateSuper(db, superAgent.id, { profileId: 'claude-code:sonnet-4.6', enabled: true });
    const inboxId = superAgent.conversationId!;
    const fiveMinAgo = Date.now() - 5 * 60_000;

    const grantFp = grantFingerprint(db, superAgent.id, superAgent.settings.masks);
    const matchingFp = makeFingerprint('super', { v: 3, grantFp, limits: superAgent.settings.limits });
    db.prepare(
      `INSERT INTO sessions (id, conversation_id, agent_id, agent_model_id, native_session_id, context_window_pct, created_at, updated_at, preamble_fp)
       VALUES (?, ?, 'claude-code', 'claude-code:sonnet-4.6', 'native-super-1', 10, ?, ?, ?)`,
    ).run('prior-flow', inboxId, fiveMinAgo, fiveMinAgo, encodeFp(matchingFp, fiveMinAgo, 0));
    updateSuper(db, superAgent.id, { settings: { ...superAgent.settings, rules: 'Always ask first.' } });
    appendEvent(db, {
      sessionId: 'prior-flow',
      type: 'prompt',
      sender: 'user',
      ts: fiveMinAgo,
      payload: { text: 'earlier question' },
    });

    const started: SessionConfig[] = [];
    const prompts: string[] = [];
    registerFakeClaude({ nativeAvailable: true, started, prompts });

    const ml = mockLaunch();
    const sm = new SessionManager({
      broadcast: () => {},
      getDb: () => db,
      dataDir,
      prepareSuperLaunch: ml.prepare,
    } as never);

    await sm.handlePrompt({
      projectId: superAgent.projectId,
      conversationId: inboxId,
      agent: 'claude-code',
      model: 'claude-sonnet',
      profileId: 'claude-code:sonnet-4.6',
      text: 'follow-up',
    });

    await vi.waitFor(() => expect(prompts.length).toBe(1));
    expect(ml.prepare).toHaveBeenCalledWith(db, expect.objectContaining({ preserveSession: true }));
    expect(started[0]?.nativeSessionId).toBe('native-super-1');
    expect(prompts[0]).toContain('You are the Coordinator');
    expect(prompts[0]).toContain('## Operator rules');
    expect(prompts[0]).toContain('Always ask first.');
    expect(prompts[0]).not.toContain('Inbox tail');
    expect(listHandoffs(db, inboxId)).toHaveLength(0);
  });
});
