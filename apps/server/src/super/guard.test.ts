import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import express from 'express';
import type { Server } from 'http';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { runMigrations } from '../db/migrate.js';
import { migrations } from '../db/migrations/index.js';
import { createProject } from '../repositories/projects.js';
import { createConversation } from '../repositories/conversations.js';
import { createSuper, updateSuper } from '../repositories/super.js';
import { updateSuperGlobalSettings } from '../repositories/settings.js';
import { issueSpawnToken, SUPER_CAPABILITIES } from '../spawn/tokens.js';
import { superGuard } from './guard.js';

describe('superGuard (multi-Super)', () => {
  let db: Database.Database;
  let dataDir: string;
  let server: Server;
  let base: string;

  beforeEach(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'tierwyn-guard-'));
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db, migrations);
    const app = express();
    app.get('/probe', (req, res) => {
      const c = superGuard(req, res, { getDb: () => db });
      if (!c) return;
      res.json({ superId: c.superAgent.id, name: c.superAgent.name, convId: c.conversationId });
    });
    await new Promise<void>((r) => { server = app.listen(0, () => r()); });
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterEach(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  async function probe(token?: string) {
    const res = await fetch(`${base}/probe`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  }

  it('resolves each Super from its own inbox token', async () => {
    const a = createSuper(db, dataDir, { name: 'Alpha', profileId: 'claude-code:sonnet-4.6' });
    const b = createSuper(db, dataDir, { name: 'Beta', profileId: 'claude-code:sonnet-4.6' });
    updateSuper(db, a.id, { enabled: true });
    updateSuper(db, b.id, { enabled: true });

    const tokA = issueSpawnToken(a.conversationId!, 'sess-a', SUPER_CAPABILITIES);
    const tokB = issueSpawnToken(b.conversationId!, 'sess-b', SUPER_CAPABILITIES);

    const resA = await probe(tokA);
    expect(resA.status).toBe(200);
    expect(resA.body.superId).toBe(a.id);
    expect(resA.body.name).toBe('Alpha');

    const resB = await probe(tokB);
    expect(resB.status).toBe(200);
    expect(resB.body.superId).toBe(b.id);
    expect(resB.body.name).toBe('Beta');
  });

  it('returns 403 not_super_conversation for a token from a non-Super conversation', async () => {
    const a = createSuper(db, dataDir, { name: 'Alpha', profileId: 'claude-code:sonnet-4.6' });
    updateSuper(db, a.id, { enabled: true });
    const proj = createProject(db, { name: 'Regular', rootPath: '/tmp/reg' });
    const conv = createConversation(db, { projectId: proj.id, title: 'chat' });
    const tok = issueSpawnToken(conv.id, 'sess-r', SUPER_CAPABILITIES);

    const res = await probe(tok);
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('not_super_conversation');
  });

  it('returns 403 not_super_conversation for a non-inbox side thread in a Super project (M1)', async () => {
    const a = createSuper(db, dataDir, { name: 'Alpha', profileId: 'claude-code:sonnet-4.6' });
    updateSuper(db, a.id, { enabled: true });
    const sideThread = createConversation(db, { projectId: a.projectId, title: 'old side thread' });
    expect(sideThread.id).not.toBe(a.conversationId);
    const tok = issueSpawnToken(sideThread.id, 'sess-side', SUPER_CAPABILITIES);

    const res = await probe(tok);
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('not_super_conversation');
  });

  it('returns 403 super_disabled when the owning Super is disabled', async () => {
    const a = createSuper(db, dataDir, { name: 'Alpha', profileId: 'claude-code:sonnet-4.6' });
    const b = createSuper(db, dataDir, { name: 'Beta', profileId: 'claude-code:sonnet-4.6' });
    updateSuper(db, a.id, { enabled: true });
    // b stays disabled
    const tokB = issueSpawnToken(b.conversationId!, 'sess-b', SUPER_CAPABILITIES);

    const res = await probe(tokB);
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('super_disabled');
  });

  it('allows reads when global kill switch is ON', async () => {
    const a = createSuper(db, dataDir, { name: 'Alpha', profileId: 'claude-code:sonnet-4.6' });
    updateSuper(db, a.id, { enabled: true });
    updateSuperGlobalSettings(db, { killSwitch: true });
    const tokA = issueSpawnToken(a.conversationId!, 'sess-a', SUPER_CAPABILITIES);

    const res = await probe(tokA);
    expect(res.status).toBe(200);
    expect(res.body.superId).toBe(a.id);
  });
});
