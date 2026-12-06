import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { runMigrations } from '../db/migrate.js';
import { migrations } from '../db/migrations/index.js';
import { seedCatalogue, seedDefaultSettings, enableAllAgents } from '../db/seed.js';
import { catalogue } from '../catalogue.js';
import { createProject } from '../repositories/projects.js';
import { createConversation } from '../repositories/conversations.js';
import { createPendingHost } from '../repositories/remoteHosts.js';
import { ensureDefaultSuper, listGrants, updateSuper, upsertGrant } from '../repositories/super.js';
import { issueSpawnToken, peekSpawnToken, SUPER_CAPABILITIES, SUPER_CAP_PROFILE } from '../spawn/tokens.js';
import { setSuperEnabled, type SuperLifecycleDeps } from './lifecycle.js';

function fresh() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db, migrations);
  seedDefaultSettings(db);
  seedCatalogue(db);
  enableAllAgents(db);
  catalogue.load(db);
  return db;
}

describe('setSuperEnabled', () => {
  let db: Database.Database;
  let dataDir: string;

  beforeEach(() => {
    db = fresh();
    dataDir = mkdtempSync(join(tmpdir(), 'tierwyn-super-life-'));
  });

  afterEach(() => {
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('disable stops live sessions, reaps parked, revokes tokens, keeps grants', async () => {
    const superAgent = ensureDefaultSuper(db, dataDir);
    const conv = createConversation(db, { projectId: superAgent.projectId, title: 't' });
    const proj = createProject(db, { name: 'App', rootPath: '/a' });
    upsertGrant(db, superAgent.id, proj.id, 'observe');
    const token = issueSpawnToken(conv.id, 'sess-live', SUPER_CAPABILITIES, SUPER_CAP_PROFILE);

    const stopSession = vi.fn(async () => ({ stopped: true }));
    const reapParkedSessions = vi.fn(async () => {});
    const deps: SuperLifecycleDeps = {
      sessionManager: {
        inFlightSessionForConversation: (id) => id === conv.id ? { id: 'sess-live' } as never : undefined,
        stopSession: stopSession as never,
        reapParkedSessions,
      },
      broadcastAll: () => {},
    };

    const result = await setSuperEnabled(db, deps, superAgent.id, false);
    expect(result.super.enabled).toBe(false);
    expect(stopSession).toHaveBeenCalledWith('sess-live', { initiatedBy: 'system' });
    expect(reapParkedSessions).toHaveBeenCalledWith(conv.id, { all: true });
    expect(peekSpawnToken(token)).toBeUndefined();
    expect(listGrants(db, superAgent.id)).toHaveLength(1);
  });

  it('enable drops remote grants whose host opt-in is off', async () => {
    const superAgent = ensureDefaultSuper(db, dataDir);
    updateSuper(db, superAgent.id, { profileId: 'claude-code:sonnet-4.6' });
    const host = createPendingHost(db, 'box', 'tok', Date.now() + 60_000);
    const remote = createProject(db, { name: 'Remote', rootPath: '/r', remoteHostId: host.id });
    const hub = createProject(db, { name: 'Hub', rootPath: '/h' });
    const remoteGrant = upsertGrant(db, superAgent.id, remote.id, 'observe');
    upsertGrant(db, superAgent.id, hub.id, 'observe');

    const deps: SuperLifecycleDeps = {
      sessionManager: {
        inFlightSessionForConversation: () => undefined,
        stopSession: vi.fn(async () => ({ stopped: false })) as never,
        reapParkedSessions: vi.fn(async () => {}),
      },
      broadcastAll: () => {},
    };

    const result = await setSuperEnabled(db, deps, superAgent.id, true);
    expect(result.super.enabled).toBe(true);
    expect(result.droppedGrants.map((g) => g.id)).toEqual([remoteGrant.id]);
    expect(listGrants(db, superAgent.id).map((g) => g.targetId)).toEqual([hub.id]);
  });
});
