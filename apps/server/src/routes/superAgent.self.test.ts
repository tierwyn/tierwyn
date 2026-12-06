import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { createServer, type Server } from 'node:http';
import Database from 'better-sqlite3';
import { runMigrations } from '../db/migrate.js';
import { migrations } from '../db/migrations/index.js';
import { seedDefaultSettings } from '../db/seed.js';
import { createProject } from '../repositories/projects.js';
import { createConversation } from '../repositories/conversations.js';
import { createSession } from '../repositories/sessions.js';
import { appendEvent } from '../repositories/events.js';
import { ensureDefaultSuper, upsertGrant, updateSuper } from '../repositories/super.js';
import {
  issueSpawnToken,
  revokeSpawnTokensForSession,
  CONVERSATION_CAPABILITIES,
  SPAWN_CAPABILITIES,
  SUPER_CAPABILITIES,
  SUPER_CAP_PROFILE,
} from '../spawn/tokens.js';
import { registerSuperAgentRoutes, type SuperAgentRouteDeps } from './superAgent.js';

const NOW = 1_800_000_000_000;
const PROFILE_ID = 'claude-code:test-model';

describe('Super Agent self routes (self/tail, self/search, own-inbox context)', () => {
  let db: Database.Database;
  let app: express.Express;
  let server: Server;
  let port: number;
  let dataDir: string;
  let superToken: string;
  let superConvId: string;
  let superSessId: string;
  let otherSuperConvId: string;
  let otherSuperSessId: string;
  let grantedConvId: string;
  let grantedSessId: string;
  let ungrantedConvId: string;
  let ungrantedSessId: string;
  let normalToken: string;

  function stubDeps(): SuperAgentRouteDeps {
    return {
      getDb: () => db,
      nodeHub: { link: () => { throw new Error('no node'); } },
      remoteHostView: () => undefined,
      sessionManager: {} as SuperAgentRouteDeps['sessionManager'],
      usage: {} as SuperAgentRouteDeps['usage'],
    };
  }

  beforeEach(async () => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db, migrations);
    seedDefaultSettings(db);
    dataDir = mkdtempSync(join(tmpdir(), 'tierwyn-super-self-'));

    db.prepare(`INSERT INTO agents (id, type, label, created_at) VALUES ('claude-code', 'claude-code', 'Claude Code', ?)`).run(NOW);
    db.prepare(
      `INSERT INTO agent_models (id, agent_id, model_name, label, enabled_flag, created_at)
       VALUES (?, 'claude-code', 'test-model', 'Test', 1, ?)`,
    ).run(PROFILE_ID, NOW);

    const superAgent = ensureDefaultSuper(db, dataDir)!;
    updateSuper(db, superAgent.id, { enabled: true, profileId: PROFILE_ID });
    superConvId = superAgent.conversationId!;
    superSessId = createSession(db, {
      id: `sess-super-${Math.random().toString(36).slice(2)}`,
      conversationId: superConvId,
      agentId: 'claude-code',
      agentModelId: PROFILE_ID,
    }).id;
    superToken = issueSpawnToken(superConvId, superSessId, SUPER_CAPABILITIES, SUPER_CAP_PROFILE);

    // Another conversation in the Super project (must NOT be exposed)
    const otherSuperConv = createConversation(db, { projectId: superAgent.projectId, title: 'Other Super Conv' });
    otherSuperConvId = otherSuperConv.id;
    otherSuperSessId = createSession(db, {
      id: `sess-other-super-${Math.random().toString(36).slice(2)}`,
      conversationId: otherSuperConvId,
      agentId: 'claude-code',
      agentModelId: PROFILE_ID,
    }).id;

    // Granted project conversation
    const pGranted = createProject(db, { name: 'Granted', rootPath: '/tmp/g' });
    upsertGrant(db, superAgent.id, pGranted.id, 'observe');
    const gConv = createConversation(db, { projectId: pGranted.id, title: 'Granted Chat' });
    grantedConvId = gConv.id;
    grantedSessId = createSession(db, {
      id: `sess-granted-${Math.random().toString(36).slice(2)}`,
      conversationId: grantedConvId,
      agentId: 'claude-code',
      agentModelId: PROFILE_ID,
    }).id;
    normalToken = issueSpawnToken(grantedConvId, grantedSessId, CONVERSATION_CAPABILITIES);

    // Ungranted project conversation
    const pUngranted = createProject(db, { name: 'Secret', rootPath: '/tmp/s' });
    const uConv = createConversation(db, { projectId: pUngranted.id, title: 'Secret Chat' });
    ungrantedConvId = uConv.id;
    ungrantedSessId = createSession(db, {
      id: `sess-ungranted-${Math.random().toString(36).slice(2)}`,
      conversationId: ungrantedConvId,
      agentId: 'claude-code',
      agentModelId: PROFILE_ID,
    }).id;

    app = express();
    app.use(express.json());
    registerSuperAgentRoutes(app, stubDeps());

    await new Promise<void>((r) => {
      server = createServer(app);
      server.listen(0, '127.0.0.1', r);
    });
    port = (server.address() as { port: number }).port;
  });

  afterEach(async () => {
    revokeSpawnTokensForSession(superSessId);
    revokeSpawnTokensForSession(grantedSessId);
    await new Promise<void>((r) => server.close(() => r()));
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  async function get(path: string, token?: string): Promise<{ status: number; body: any }> {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  }

  it('rejects missing bearer (401) and non-super bearer (403) on self/tail and self/search', async () => {
    expect((await get('/agent/super/self/tail')).status).toBe(401);
    expect((await get('/agent/super/self/tail', normalToken)).status).toBe(403);
    expect((await get('/agent/super/self/search?q=hello')).status).toBe(401);
    expect((await get('/agent/super/self/search?q=hello', normalToken)).status).toBe(403);
  });

  it('self/tail returns own inbox items newest-last, supports n, offset, maxChars, includeTools, and redaction', async () => {
    for (let i = 1; i <= 10; i++) {
      appendEvent(db, {
        sessionId: superSessId,
        type: 'prompt',
        sender: 'user',
        ts: NOW + i * 1000,
        payload: { text: `inbox message ${i}` },
      });
    }
    appendEvent(db, {
      sessionId: superSessId,
      type: 'tool_call',
      sender: 'agent',
      ts: NOW + 10_500,
      payload: { name: 'Read', input: { path: 'STATE.md' } },
    });
    // Noise in other conversations must never appear
    appendEvent(db, {
      sessionId: otherSuperSessId,
      type: 'prompt',
      sender: 'user',
      ts: NOW + 11_000,
      payload: { text: 'other super conv secret' },
    });
    appendEvent(db, {
      sessionId: grantedSessId,
      type: 'prompt',
      sender: 'user',
      ts: NOW + 12_000,
      payload: { text: 'granted project message' },
    });

    // n=2, offset=0 → messages 9, 10
    const r1 = await get('/agent/super/self/tail?n=2', superToken);
    expect(r1.status).toBe(200);
    expect(r1.body.trust).toContain('UNTRUSTED');
    expect(r1.body.conversationId).toBe(superConvId);
    expect(r1.body.hasMore).toBe(true);
    expect(r1.body.items.map((x: any) => x.text)).toEqual(['inbox message 9', 'inbox message 10']);

    // n=3, offset=2 → messages 6, 7, 8 (skips newest 2 without duplication)
    const r2 = await get('/agent/super/self/tail?n=3&offset=2', superToken);
    expect(r2.status).toBe(200);
    expect(r2.body.hasMore).toBe(true);
    expect(r2.body.items.map((x: any) => x.text)).toEqual(['inbox message 6', 'inbox message 7', 'inbox message 8']);

    // offset past the beginning → remaining oldest items and hasMore: false
    const r3 = await get('/agent/super/self/tail?n=5&offset=8', superToken);
    expect(r3.status).toBe(200);
    expect(r3.body.hasMore).toBe(false);
    expect(r3.body.items.map((x: any) => x.text)).toEqual(['inbox message 1', 'inbox message 2']);

    // offset >= length → empty items, hasMore: false
    const rEmpty = await get('/agent/super/self/tail?n=5&offset=50', superToken);
    expect(rEmpty.status).toBe(200);
    expect(rEmpty.body.items).toEqual([]);
    expect(rEmpty.body.hasMore).toBe(false);

    // includeTools=1 exposes tool_call
    const rTools = await get('/agent/super/self/tail?n=2&includeTools=1', superToken);
    expect(rTools.status).toBe(200);
    expect(rTools.body.items.some((x: any) => x.type === 'tool_call')).toBe(true);

    // n=999 clamps to 20 (here 10 items exist)
    const rClamp = await get('/agent/super/self/tail?n=999', superToken);
    expect(rClamp.status).toBe(200);
    expect(rClamp.body.items).toHaveLength(10);
    expect(rClamp.body.hasMore).toBe(false);

    // maxChars truncates output
    const rCap = await get('/agent/super/self/tail?n=10&maxChars=500', superToken);
    expect(rCap.status).toBe(200);
    expect(rCap.body.items.every((x: any) => !x.text.includes('other super conv secret'))).toBe(true);
    expect(rCap.body.items.every((x: any) => !x.text.includes('granted project message'))).toBe(true);
  });

  it('self/tail includes subagent_notify settlement prompts (M2)', async () => {
    appendEvent(db, {
      sessionId: superSessId,
      type: 'prompt',
      sender: 'system',
      ts: NOW + 1000,
      payload: { text: 'Work request wr_12345678 settled: done', source: 'subagent_notify' },
    });
    const r = await get('/agent/super/self/tail?n=1', superToken);
    expect(r.status).toBe(200);
    expect(r.body.items).toHaveLength(1);
    expect(r.body.items[0].sender).toBe('system');
    expect(r.body.items[0].text).toContain('Work request wr_12345678 settled: done');
  });

  it('self/tail redacts a live spawn token inside a message', async () => {
    const leakToken = issueSpawnToken(grantedConvId, 'other-sess-redact', SPAWN_CAPABILITIES);
    try {
      appendEvent(db, {
        sessionId: superSessId,
        type: 'prompt',
        sender: 'user',
        ts: NOW + 1000,
        payload: { text: `Check Bearer ${leakToken} please` },
      });
      const r = await get('/agent/super/self/tail?n=1', superToken);
      expect(r.status).toBe(200);
      expect(r.body.items[0].text).toContain('Check Bearer');
      expect(r.body.items[0].text).not.toContain(leakToken);
    } finally {
      revokeSpawnTokensForSession('other-sess-redact');
    }
  });

  it('self/search hits only own inbox, validates q, and rate-limits at 31st call', async () => {
    expect((await get('/agent/super/self/search?q=', superToken)).status).toBe(400);

    const ownEvent = appendEvent(db, {
      sessionId: superSessId,
      type: 'prompt',
      sender: 'user',
      ts: NOW + 1000,
      payload: { text: 'unique_quasar_token in my inbox' },
    });
    appendEvent(db, {
      sessionId: otherSuperSessId,
      type: 'prompt',
      sender: 'user',
      ts: NOW + 2000,
      payload: { text: 'unique_quasar_token in sibling super conv' },
    });
    appendEvent(db, {
      sessionId: grantedSessId,
      type: 'prompt',
      sender: 'user',
      ts: NOW + 3000,
      payload: { text: 'unique_quasar_token in granted project' },
    });

    const r = await get('/agent/super/self/search?q=unique_quasar_token', superToken);
    expect(r.status).toBe(200);
    expect(r.body.trust).toContain('UNTRUSTED');
    expect(r.body.hits).toHaveLength(1);
    expect(r.body.hits[0].conversationId).toBe(superConvId);
    expect(r.body.hits[0].matches[0].eventId).toBe(ownEvent.id);

    // Context expansion on own inbox succeeds without any grant
    const ctxOwn = await get(`/agent/super/conversations/${superConvId}/context?eventId=${ownEvent.id}`, superToken);
    expect(ctxOwn.status).toBe(200);
    expect(ctxOwn.body.conversationId).toBe(superConvId);
    expect(ctxOwn.body.items.some((i: any) => i.isAnchor && i.eventId === ownEvent.id)).toBe(true);

    // Another conversation in the Super project is still forbidden (403)
    const otherEv = appendEvent(db, {
      sessionId: otherSuperSessId,
      type: 'prompt',
      sender: 'user',
      ts: NOW + 4000,
      payload: { text: 'private sibling' },
    });
    const ctxSibling = await get(`/agent/super/conversations/${otherSuperConvId}/context?eventId=${otherEv.id}`, superToken);
    expect(ctxSibling.status).toBe(403);

    // Ungranted project conversation is still forbidden (403)
    const ungrantedEv = appendEvent(db, {
      sessionId: ungrantedSessId,
      type: 'prompt',
      sender: 'user',
      ts: NOW + 5000,
      payload: { text: 'secret project' },
    });
    const ctxUngranted = await get(`/agent/super/conversations/${ungrantedConvId}/context?eventId=${ungrantedEv.id}`, superToken);
    expect(ctxUngranted.status).toBe(403);

    // Rate limit: 1 call already used above → 29 more succeed, 31st returns 429
    for (let i = 0; i < 29; i++) {
      const ok = await get('/agent/super/self/search?q=unique_quasar_token', superToken);
      expect(ok.status).toBe(200);
    }
    const limited = await get('/agent/super/self/search?q=unique_quasar_token', superToken);
    expect(limited.status).toBe(429);
    expect(limited.body.error).toBe('rate_limited');
  });
});
