import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from 'express';
import type { Server } from 'http';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { openDb, setDb, getDb } from '../db/index.js';
import { runMigrations } from '../db/migrate.js';
import { migrations } from '../db/migrations/index.js';
import { seedCatalogue, seedDefaultSettings, enableAllAgents } from '../db/seed.js';
import { createProject } from '../repositories/projects.js';
import { createConversation } from '../repositories/conversations.js';
import { ensureDefaultSuper, upsertGrant } from '../repositories/super.js';
import { createSpawnEdge, resolveSpawnEdge } from '../repositories/spawnEdges.js';
import { requireAuth } from '../auth/middleware.js';
import { registerSuperRoutes } from './super.js';
import { issueSpawnToken, SUPER_CAPABILITIES } from '../spawn/tokens.js';
import type { NeedsYouDto } from '@tierwyn/shared';

let server: Server;
let base: string;
let dataDir: string;
let poke: ReturnType<typeof vi.fn>;
let projectA: string;
let convA: string;

beforeEach(async () => {
  poke = vi.fn();
  dataDir = mkdtempSync(join(tmpdir(), 'tierwyn-super-ny-rt-'));
  const db = openDb(':memory:');
  runMigrations(db, migrations);
  seedDefaultSettings(db);
  seedCatalogue(db);
  enableAllAgents(db);
  setDb(db);

  const superAgent = ensureDefaultSuper(db, dataDir);
  const pA = createProject(db, { name: 'Alpha', rootPath: '/tmp/ny-a' });
  projectA = pA.id;
  upsertGrant(db, superAgent.id, projectA, 'observe');
  convA = createConversation(db, { projectId: pA.id, title: 'Alpha' }).id;

  const app = express();
  app.use(express.json());
  registerSuperRoutes(app, {
    getDb,
    dataDir,
    sessionManager: {
      inFlightSessionForConversation: () => undefined,
      stopSession: vi.fn(async () => ({ stopped: false })),
      reapParkedSessions: vi.fn(async () => 0),
    },
    broadcastAll: () => {},
    poke,
  });
  await new Promise<void>((r) => { server = app.listen(0, '127.0.0.1', () => r()); });
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterEach(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(dataDir, { recursive: true, force: true });
});

async function json(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

describe('POST /super/needs-you/dismiss', () => {
  it('hides an errored_child from GET /super/needs-you and pokes Super', async () => {
    const child = createConversation(getDb(), { projectId: projectA, title: 'Child' });
    const edge = createSpawnEdge(getDb(), {
      parentConversationId: convA, childConversationId: child.id, notifyParent: true,
    });
    resolveSpawnEdge(getDb(), edge.id, 'resolved', 'failed');

    const before = await json('GET', '/super/needs-you');
    expect(before.status).toBe(200);
    expect((before.body as NeedsYouDto).counts.errored_child).toBe(1);

    const dismissed = await json('POST', '/super/needs-you/dismiss', {
      kind: 'errored_child',
      refId: child.id,
    });
    expect(dismissed.status).toBe(200);
    expect(dismissed.body).toEqual({ ok: true });
    expect(poke).toHaveBeenCalled();

    const after = await json('GET', '/super/needs-you');
    expect((after.body as NeedsYouDto).counts.errored_child).toBe(0);
  });

  it('dismisses an errored_child even when the conversation is gone', async () => {
    const dismissed = await json('POST', '/super/needs-you/dismiss', {
      kind: 'errored_child',
      refId: '00000000-0000-4000-8000-000000000000',
    });
    expect(dismissed.status).toBe(200);
    expect(dismissed.body).toEqual({ ok: true });
  });

  it('returns 404 for an unknown kind', async () => {
    const res = await json('POST', '/super/needs-you/dismiss', {
      kind: 'not_a_kind',
      refId: 'abc',
    });
    expect(res.status).toBe(404);
  });

  it('rejects Bearer-only callers when requireAuth is on', async () => {
    const app = express();
    app.use(express.json());
    app.use(requireAuth({
      disabled: false,
      configured: true,
      sessionSecret: 'unit-test-session-secret-value-32bytes',
      passwordHash: 'not-used',
      cookieSecure: false,
    }));
    registerSuperRoutes(app, {
      getDb,
      dataDir,
      sessionManager: {
        inFlightSessionForConversation: () => undefined,
        stopSession: vi.fn(async () => ({ stopped: false })),
        reapParkedSessions: vi.fn(async () => 0),
      },
      broadcastAll: () => {},
      poke,
    });
    const authed = app.listen(0);
    const port = (authed.address() as { port: number }).port;
    try {
      const tok = issueSpawnToken('c', 's', SUPER_CAPABILITIES);
      const r = await fetch(`http://127.0.0.1:${port}/super/needs-you/dismiss`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
        body: JSON.stringify({ kind: 'errored_child', refId: 'x' }),
      });
      expect(r.status).toBe(401);
    } finally {
      await new Promise<void>((r) => authed.close(() => r()));
    }
  });
});
