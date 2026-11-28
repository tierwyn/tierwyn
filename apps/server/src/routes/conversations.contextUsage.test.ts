import { describe, it, expect, vi } from 'vitest';
import express from 'express';
import Database from 'better-sqlite3';
import type { AgentAdapter } from '@tierwyn/shared';
import { runMigrations } from '../db/migrate.js';
import { migrations } from '../db/migrations/index.js';
import { seedCatalogue, seedDefaultSettings } from '../db/seed.js';
import { createProject } from '../repositories/projects.js';
import { createConversation } from '../repositories/conversations.js';
import { registerConversationMutationRoutes } from './conversations.js';

type Live = { agentType: string; adapter: AgentAdapter } | undefined;

function boot(live: () => Live) {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db, migrations);
  seedCatalogue(db);
  seedDefaultSettings(db);
  const p = createProject(db, { name: 'P', rootPath: '/p' });
  const c = createConversation(db, { projectId: p.id, title: 'C' });

  const app = express();
  app.use(express.json());
  const activeSessionForConversation = vi.fn(live);
  registerConversationMutationRoutes(app, {
    getDb: () => db,
    sessionManager: { activeSessionForConversation } as any,
  });
  return { app, conversationId: c.id, activeSessionForConversation };
}

function get(app: express.Express, path: string): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, () => {
      const { port } = server.address() as { port: number };
      fetch(`http://127.0.0.1:${port}${path}`)
        // Express answers HTML for unhandled routes/errors — parse defensively so a
        // missing route fails on the assertion below, not on a JSON SyntaxError.
        .then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }))
        .then((out) => { server.close(); resolve(out); })
        .catch((err) => { server.close(); reject(err); });
    });
  });
}

const breakdown = {
  categories: [{ name: 'Messages', tokens: 48_000 }, { name: 'System prompt', tokens: 12_500 }],
  totalTokens: 60_500,
  contextWindow: 200_000,
};

describe('GET /conversations/:id/context-usage', () => {
  it('404 no_live_session when the conversation has no live session', async () => {
    const { app, conversationId } = boot(() => undefined);
    const res = await get(app, `/conversations/${conversationId}/context-usage`);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'no_live_session' });
  });

  it('404 no_live_session when the live adapter cannot report a breakdown', async () => {
    const { app, conversationId } = boot(() => ({ agentType: 'codex', adapter: {} as AgentAdapter }));
    const res = await get(app, `/conversations/${conversationId}/context-usage`);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'no_live_session' });
  });

  it('answers the live adapter breakdown for that conversation', async () => {
    const getContextUsage = vi.fn(async () => breakdown);
    const { app, conversationId, activeSessionForConversation } = boot(() => ({
      agentType: 'claude-code',
      adapter: { getContextUsage } as unknown as AgentAdapter,
    }));
    const res = await get(app, `/conversations/${conversationId}/context-usage`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual(breakdown);
    expect(activeSessionForConversation).toHaveBeenCalledWith(conversationId);
    expect(getContextUsage).toHaveBeenCalledTimes(1);
  });

  it('maps a no_live_query race (session reaped mid-call) to 404 no_live_session', async () => {
    const { app, conversationId } = boot(() => ({
      agentType: 'claude-code',
      adapter: { getContextUsage: async () => { throw new Error('no_live_query'); } } as unknown as AgentAdapter,
    }));
    const res = await get(app, `/conversations/${conversationId}/context-usage`);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'no_live_session' });
  });

  it('answers 502 with the message for other adapter errors', async () => {
    const { app, conversationId } = boot(() => ({
      agentType: 'claude-code',
      adapter: { getContextUsage: async () => { throw new Error('cli hung up'); } } as unknown as AgentAdapter,
    }));
    const res = await get(app, `/conversations/${conversationId}/context-usage`);
    expect(res.status).toBe(502);
    expect(res.body).toEqual({ error: 'cli hung up' });
  });
});
