import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import express from 'express';
import type { Server } from 'http';
import { openDb, setDb, getDb } from '../db/index.js';
import { runMigrations } from '../db/migrate.js';
import { migrations } from '../db/migrations/index.js';
import { seedDefaultSettings, seedCatalogue } from '../db/seed.js';
import { createProject, updateProject } from '../repositories/projects.js';
import { createPendingHost } from '../repositories/remoteHosts.js';
import { createConversation, getConversation, duplicateConversation, forkConversation } from '../repositories/conversations.js';
import { registerConversationMutationRoutes } from './conversations.js';
import type { ServerFrame } from '@tierwyn/shared';

let server: Server;
let base: string;
let convId: string;
let projectId: string;
const broadcastFrames: ServerFrame[] = [];

beforeEach(async () => {
  broadcastFrames.length = 0;
  const db = openDb(':memory:');
  runMigrations(db, migrations);
  seedDefaultSettings(db);
  seedCatalogue(db);
  setDb(db);
  const project = createProject(db, { name: 'p', rootPath: '/tmp' });
  projectId = project.id;
  convId = createConversation(db, { projectId: project.id, title: 'root' }).id;

  const app = express();
  app.use(express.json());
  registerConversationMutationRoutes(app, {
    getDb: () => db,
    broadcastAll: (frame) => broadcastFrames.push(frame),
  });

  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr && typeof addr === 'object') {
        base = `http://127.0.0.1:${addr.port}`;
      }
      resolve();
    });
  });
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('PATCH /conversations/:id sandbox', () => {
  it('rejects invalid sandbox with 400', async () => {
    const res = await fetch(`${base}/conversations/${convId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sandbox: 'bogus' }),
    });
    expect(res.status).toBe(400);
    expect((await res.json() as { error: string }).error).toContain('invalid sandbox');
  });

  it('persists on and clears with null', async () => {
    const on = await fetch(`${base}/conversations/${convId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sandbox: 'on' }),
    });
    expect(on.status).toBe(200);
    expect(getConversation(getDb(), convId)?.sandbox).toBe('on');

    const off = await fetch(`${base}/conversations/${convId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sandbox: null }),
    });
    expect(off.status).toBe(200);
    expect(getConversation(getDb(), convId)?.sandbox).toBeUndefined();

    // Verify broadcastAll emitted conversation_updated with sandbox
    const onFrame = broadcastFrames.find((f) => f.type === 'conversation_updated' && f.conversationId === convId && f.sandbox === 'on');
    expect(onFrame).toBeDefined();
    const offFrame = broadcastFrames.find((f) => f.type === 'conversation_updated' && f.conversationId === convId && f.sandbox === null);
    expect(offFrame).toBeDefined();
  });

  it('duplicate and fork preserve sandbox', () => {
    const db = getDb();
    const original = createConversation(db, { projectId, title: 'src', sandbox: 'on' });
    db.prepare("INSERT INTO sessions (id, conversation_id, created_at, updated_at) VALUES ('s1', ?, 0, 0)").run(original.id);
    db.prepare("INSERT INTO events (id, session_id, type, payload, sender, seq, ts) VALUES ('e1', 's1', 'message', '{}', 'agent', 0, 1)").run();
    const dup = duplicateConversation(db, original.id);
    expect(dup.sandbox).toBe('on');
    const fork = forkConversation(db, original.id, 'e1');
    expect(fork.sandbox).toBe('on');
  });
});

describe('GET /conversations/:id/sandbox (custom project masks)', () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  it('returns custom config, maskedCount, and trackedMatches (excluding .env.example)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tierwyn-conv-sb-'));
    dirs.push(dir);
    execFileSync('git', ['init', '-q'], { cwd: dir });
    writeFileSync(join(dir, '.env'), 'SECRET=1');
    writeFileSync(join(dir, '.env.example'), 'EXAMPLE=1');
    writeFileSync(join(dir, 'prod.pem'), 'PEM');
    mkdirSync(join(dir, 'secrets'));
    writeFileSync(join(dir, 'secrets/token.txt'), 'TOK');
    execFileSync('git', ['add', '.env.example', 'prod.pem'], { cwd: dir });

    const db = getDb();
    const project = createProject(db, { name: 'CustomProj', rootPath: dir });
    updateProject(db, project.id, {
      sandbox: 'custom',
      sandboxCustom: {
        networkMode: 'host',
        network: { public: false, private: false, localRules: [] },
        masks: ['.env*', '*.pem', 'secrets/'],
      },
    });
    const conv = createConversation(db, { projectId: project.id, title: 'chat' });

    const res = await fetch(`${base}/conversations/${conv.id}/sandbox`);
    expect(res.status).toBe(200);
    const body = await res.json() as {
      resolved: { on: boolean; source: string };
      network?: string;
      custom?: {
        config: { networkMode: string; masks: string[] };
        maskedCount: number;
        maskedFilesCount: number;
        maskedDirsCount: number;
        trackedMatches: string[];
      };
    };
    expect(body.resolved).toMatchObject({ on: true, source: 'project' });
    expect(body.network).toBe('host');
    expect(body.custom).toBeDefined();
    expect(body.custom?.config.networkMode).toBe('host');
    expect(body.custom?.config.masks).toEqual(['.env*', '*.pem', 'secrets/']);
    expect(body.custom?.maskedFilesCount).toBe(2); // .env, prod.pem
    expect(body.custom?.maskedDirsCount).toBe(1); // secrets/
    expect(body.custom?.maskedCount).toBe(3);
    expect(body.custom?.trackedMatches).toEqual(['prod.pem']);
  });

  it('returns remote custom mask counts via sandbox.masksPreview when online, and countUnavailable when offline', async () => {
    const db = getDb();
    const host = createPendingHost(db, 'rem-sb', 'hash', Date.now() + 60_000);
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
    const conv = createConversation(db, { projectId: project.id, title: 'rem-chat' });

    let connected = true;
    let failPreview = false;
    const app2 = express();
    app2.use(express.json());
    registerConversationMutationRoutes(app2, {
      getDb: () => db,
      nodeHub: {
        isConnected: () => connected,
        view: () => ({
          state: connected ? 'connected' : 'disconnected',
          hello: { features: ['sandbox', 'sandbox_masks'] },
        }),
        link: () => ({
          request: async () => {
            if (failPreview) throw new Error('timeout');
            return {
              maskedCount: 4,
              maskedFilesCount: 3,
              maskedDirsCount: 1,
              trackedMatches: ['.env'],
            };
          },
        }),
      },
    });
    const srv2 = await new Promise<Server>((resolve) => {
      const s = app2.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const port = (srv2.address() as { port: number }).port;
      const rOnline = await fetch(`http://127.0.0.1:${port}/conversations/${conv.id}/sandbox`);
      expect(rOnline.status).toBe(200);
      const bOnline = await rOnline.json() as {
        custom?: { maskedCount: number; trackedMatches: string[]; countUnavailable?: boolean };
      };
      expect(bOnline.custom?.maskedCount).toBe(4);
      expect(bOnline.custom?.trackedMatches).toEqual(['.env']);
      expect(bOnline.custom?.countUnavailable).toBeUndefined();

      failPreview = true;
      const rTimeout = await fetch(`http://127.0.0.1:${port}/conversations/${conv.id}/sandbox`);
      expect(rTimeout.status).toBe(200);
      const bTimeout = await rTimeout.json() as {
        custom?: { config: { masks: string[] }; countUnavailable?: boolean };
      };
      expect(bTimeout.custom?.config.masks).toEqual(['.env', 'secrets/']);
      expect(bTimeout.custom?.countUnavailable).toBe(true);
      failPreview = false;

      connected = false;
      const rOffline = await fetch(`http://127.0.0.1:${port}/conversations/${conv.id}/sandbox`);
      expect(rOffline.status).toBe(200);
      const bOffline = await rOffline.json() as {
        custom?: { config: { masks: string[] }; countUnavailable?: boolean };
      };
      expect(bOffline.custom?.config.masks).toEqual(['.env', 'secrets/']);
      expect(bOffline.custom?.countUnavailable).toBe(true);

      // Phase 3b: remote controlled network returns network: 'controlled', modelHosts, and remoteHostName
      updateProject(db, project.id, {
        sandbox: 'custom',
        sandboxCustom: {
          networkMode: 'controlled',
          network: { public: false, private: false, localRules: [], allowHosts: ['docs.example'] },
          masks: [],
        },
      });
      const rCtrl = await fetch(`http://127.0.0.1:${port}/conversations/${conv.id}/sandbox`);
      expect(rCtrl.status).toBe(200);
      const bCtrl = await rCtrl.json() as {
        network?: string;
        custom?: { modelHosts?: string[]; remoteHostName?: string };
      };
      expect(bCtrl.network).toBe('controlled');
      expect(bCtrl.custom?.modelHosts).toContain('docs.example');
      expect(bCtrl.custom?.remoteHostName).toBe(host.name);
    } finally {
      await new Promise<void>((r) => srv2.close(() => r()));
    }
  });
});
