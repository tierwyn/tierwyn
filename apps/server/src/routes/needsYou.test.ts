import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from 'express';
import type { Server } from 'http';
import { openDb, setDb, getDb } from '../db/index.js';
import { runMigrations } from '../db/migrate.js';
import { migrations } from '../db/migrations/index.js';
import { seedCatalogue, seedDefaultSettings, enableAllAgents } from '../db/seed.js';
import { createProject } from '../repositories/projects.js';
import { createConversation } from '../repositories/conversations.js';
import { createSpawnEdge, resolveSpawnEdge } from '../repositories/spawnEdges.js';
import { requireAuth } from '../auth/middleware.js';
import { registerNeedsYouRoutes } from './needsYou.js';
import { issueSpawnToken, SUPER_CAPABILITIES } from '../spawn/tokens.js';
import type { NeedsYouDto } from '@tierwyn/shared';

let server: Server;
let base: string;
let poke: ReturnType<typeof vi.fn>;
let projectA: string;
let convA: string;

beforeEach(async () => {
  poke = vi.fn();
  const db = openDb(':memory:');
  runMigrations(db, migrations);
  seedDefaultSettings(db);
  seedCatalogue(db);
  enableAllAgents(db);
  setDb(db);

  // Notice: NO Coordinator created at all — both routes work with zero Coordinators.
  const pA = createProject(db, { name: 'Alpha', rootPath: '/tmp/ny-rt-a' });
  projectA = pA.id;
  convA = createConversation(db, { projectId: pA.id, title: 'Alpha' }).id;

  const app = express();
  app.use(express.json());
  registerNeedsYouRoutes(app, { getDb, poke });
  await new Promise<void>((r) => { server = app.listen(0, '127.0.0.1', () => r()); });
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterEach(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});

async function json(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

describe('GET /needs-you & POST /needs-you/dismiss', () => {
  it('works with no Coordinator: lists errored_child, dismisses it, and pokes', async () => {
    const child = createConversation(getDb(), { projectId: projectA, title: 'Child' });
    const edge = createSpawnEdge(getDb(), {
      parentConversationId: convA, childConversationId: child.id, notifyParent: true,
    });
    resolveSpawnEdge(getDb(), edge.id, 'resolved', 'failed');

    const before = await json('GET', '/needs-you');
    expect(before.status).toBe(200);
    expect((before.body as NeedsYouDto).items.filter((i) => i.kind === 'errored_child')).toHaveLength(1);

    const dismissed = await json('POST', '/needs-you/dismiss', {
      kind: 'errored_child',
      refId: child.id,
    });
    expect(dismissed.status).toBe(200);
    expect(dismissed.body).toEqual({ ok: true });
    expect(poke).toHaveBeenCalledTimes(1);

    const after = await json('GET', '/needs-you');
    expect((after.body as NeedsYouDto).items.filter((i) => i.kind === 'errored_child')).toHaveLength(0);
  });

  it('validates missing fields, refId length > 200, unknown kind (404), and non-dismissable kind (400)', async () => {
    expect((await json('POST', '/needs-you/dismiss', { kind: '', refId: 'a' })).status).toBe(400);
    expect((await json('POST', '/needs-you/dismiss', { kind: 'errored_child', refId: '' })).status).toBe(400);
    expect((await json('POST', '/needs-you/dismiss', { kind: 'errored_child', refId: 'x'.repeat(201) })).status).toBe(400);
    expect((await json('POST', '/needs-you/dismiss', { kind: 'not_a_kind', refId: 'abc' })).status).toBe(404);

    const nonDismissable = await json('POST', '/needs-you/dismiss', {
      kind: 'waiting_interaction',
      refId: 'req-1',
    });
    expect(nonDismissable.status).toBe(400);
    expect(nonDismissable.body.code).toBe('not_dismissable');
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
    registerNeedsYouRoutes(app, { getDb, poke });
    const authed = app.listen(0);
    const port = (authed.address() as { port: number }).port;
    try {
      const tok = issueSpawnToken('c', 's', SUPER_CAPABILITIES);
      const rGet = await fetch(`http://127.0.0.1:${port}/needs-you`, {
        headers: { Authorization: `Bearer ${tok}` },
      });
      expect(rGet.status).toBe(401);
      const rPost = await fetch(`http://127.0.0.1:${port}/needs-you/dismiss`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
        body: JSON.stringify({ kind: 'errored_child', refId: 'x' }),
      });
      expect(rPost.status).toBe(401);
    } finally {
      await new Promise<void>((r) => authed.close(() => r()));
    }
  });
});
