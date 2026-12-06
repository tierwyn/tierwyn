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
import { ensureDefaultSuper, updateSuper } from './repositories/super.js';
import { updateCompactionSettings, updateGlobalTasksSettings, updateGeneralSettings } from './repositories/settings.js';
import { SessionManager } from './sessionManager.js';
import { getLiveTokenForConversation, peekSpawnToken, validateSpawnToken } from './spawn/tokens.js';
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

  function fakeAdapter(captured: string[]): AgentAdapter {
    const emitter = new EventEmitter();
    return {
      streamEvents() { return emitter; },
      async start(_cfg: SessionConfig) {},
      async sendPrompt(text: string) {
        captured.push(text);
      },
      async stop() {},
      async listSessions() { return []; },
      async loadSession() {},
      async listModels() { return []; },
    };
  }

  it('mints {super, plugin} on the Super project and schedule on a regular project', async () => {
    updateCompactionSettings(db, { meshMessaging: 'tree' });
    updateGlobalTasksSettings(db, { enabled: true, scope: 'all' });
    updateGeneralSettings(db, { memories: true });

    const superAgent = ensureDefaultSuper(db, dataDir);
    updateSuper(db, superAgent.id, { profileId: 'claude-code:sonnet-4.6', enabled: true });
    const superConv = createConversation(db, { projectId: superAgent.projectId, title: 'Overseer' });
    const regular = createProject(db, { name: 'App', rootPath: '/tmp/app' });
    const regularConv = createConversation(db, { projectId: regular.id, title: 'plain' });

    const captured: string[] = [];
    registry.register('claude-code', () => fakeAdapter(captured));
    const sm = new SessionManager({ broadcast: () => {}, getDb: () => db } as never);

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
    expect(captured.some((t) => t.includes('Overseer'))).toBe(true);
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
});
