import type { Express, Response } from 'express';
import type { Database } from 'better-sqlite3';
import type { RemoteHostView } from '@tierwyn/shared';
import { formatMemoryId } from '@tierwyn/shared';
import { superGuard, superJson, type SuperCaller } from '../super/guard.js';
import { SuperError } from '../super/errors.js';
import { grantedProjects, requireGrant } from '../super/access.js';
import { getConversation } from '../repositories/conversations.js';
import { extractRecallKeywords, searchVisibleMemories } from '../repositories/memories.js';
import { toMatchQuery } from './search.js';
import {
  groupHits,
  loadAgentConversationContext,
  searchAgentConversations,
} from './agentSearch.js';
import { literalTokens } from '../searchSnippets.js';
import { touchSpawnToken } from '../spawn/tokens.js';
import type { FileRoutesNodeHub } from './files.js';
import type { SessionManager } from '../sessionManager.js';
import type { AgentUsageDeps } from './agentUsage.js';


export { SUPER_TRUST_NOTE, superGuard, superJson } from '../super/guard.js';
export type { SuperCaller } from '../super/guard.js';

export interface SuperAgentRouteDeps {
  getDb(): Database;
  nodeHub: FileRoutesNodeHub;
  remoteHostView(id: string): RemoteHostView | undefined;
  sessionManager: SessionManager;
  usage: AgentUsageDeps;
}

const WINDOW_MS = 60_000;
const MAX_REQ = 30;
const searchWindows = new Map<string, number[]>();

function takeSearchSlot(conversationId: string, now: number): { ok: true } | { ok: false; retryAfter: number } {
  const stamps = (searchWindows.get(conversationId) ?? []).filter((t) => now - t < WINDOW_MS);
  if (stamps.length >= MAX_REQ) {
    searchWindows.set(conversationId, stamps);
    const retryAfter = Math.max(1, Math.ceil((stamps[0]! + WINDOW_MS - now) / 1000));
    return { ok: false, retryAfter };
  }
  stamps.push(now);
  searchWindows.set(conversationId, stamps);
  return { ok: true };
}

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  const n = Number.parseInt(String(raw ?? ''), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function sendDecision(res: Response, e: unknown): boolean {
  if (!(e instanceof SuperError)) return false;
  const status = e.code === 'not_granted' || e.code === 'blocked_by_host' || e.code === 'insufficient_level'
    ? 403
    : e.code === 'not_found' || e.code === 'unknown_project'
      ? 404
      : 400;
  res.status(status).json({ error: e.code, decision: e.code, code: e.code });
  return true;
}

function grantedObserveIds(c: SuperCaller): string[] {
  return grantedProjects(c.db, c.superAgent.id, 'observe').map((g) => g.project.id);
}

export function registerSuperAgentRoutes(app: Express, deps: SuperAgentRouteDeps): void {
  app.get('/agent/super/search', (req, res) => {
    const c = superGuard(req, res, deps);
    if (!c) return;
    const raw = typeof req.query.q === 'string' ? req.query.q : '';
    const match = toMatchQuery(raw);
    if (match === null) {
      res.status(400).json({ error: 'q required' });
      return;
    }
    const slot = takeSearchSlot(c.conversationId, Date.now());
    if (!slot.ok) {
      res.status(429).json({ error: 'rate_limited', retryAfter: slot.retryAfter });
      return;
    }
    try {
      const projectId = typeof req.query.projectId === 'string' ? req.query.projectId.trim() : '';
      let projectIds: string[];
      if (projectId) {
        requireGrant(c.db, c.superAgent.id, projectId, 'observe');
        projectIds = [projectId];
      } else {
        projectIds = grantedObserveIds(c);
      }
      if (projectIds.length === 0) {
        touchSpawnToken(c.token);
        superJson(res, { query: raw, hits: [] });
        return;
      }
      const limit = clampInt(req.query.limit, 15, 1, 50);
      const rows = searchAgentConversations(c.db, match, {
        projectIds,
        limit,
        matchesPerConversation: 3,
      });
      const hits = groupHits(rows, c.db, literalTokens(raw));
      touchSpawnToken(c.token);
      superJson(res, { query: raw, hits });
    } catch (e) {
      if (!sendDecision(res, e)) {
        console.warn('[super-search] MATCH failed:', e instanceof Error ? e.message : e);
        touchSpawnToken(c.token);
        superJson(res, { query: raw, hits: [] });
      }
    }
  });

  app.get('/agent/super/memories', (req, res) => {
    const c = superGuard(req, res, deps);
    if (!c) return;
    const q = typeof req.query.q === 'string' ? req.query.q : '';
    const keywords = extractRecallKeywords(q);
    if (keywords.length === 0) {
      res.status(400).json({ error: 'q must contain usable words' });
      return;
    }
    try {
      const projectId = typeof req.query.projectId === 'string' ? req.query.projectId.trim() : '';
      const targets = projectId
        ? [requireGrant(c.db, c.superAgent.id, projectId, 'observe').project.id]
        : grantedObserveIds(c);
      const remaining = 20;
      const memories: Array<{ id: string; projectId: string; kind: string; text: string; createdAt: number }> = [];
      for (const pid of targets) {
        const left = remaining - memories.length;
        if (left <= 0) break;
        for (const row of searchVisibleMemories(c.db, pid, keywords, left)) {
          memories.push({
            id: formatMemoryId(row.id),
            projectId: pid,
            kind: row.kind,
            text: row.text,
            createdAt: row.createdAt,
          });
        }
      }
      touchSpawnToken(c.token);
      superJson(res, { memories });
    } catch (e) {
      if (!sendDecision(res, e)) throw e;
    }
  });

  app.get('/agent/super/conversations/:id/context', (req, res) => {
    const c = superGuard(req, res, deps);
    if (!c) return;
    const target = getConversation(c.db, req.params.id);
    if (!target || target.kind === 'schedule_home') {
      res.status(404).json({ error: 'conversation not found' });
      return;
    }
    try {
      requireGrant(c.db, c.superAgent.id, target.projectId, 'observe');
    } catch (e) {
      if (!sendDecision(res, e)) throw e;
      return;
    }
    const loaded = loadAgentConversationContext(c.db, target, req.query);
    if (!loaded.ok) {
      res.status(loaded.status).json({ error: loaded.error });
      return;
    }
    touchSpawnToken(c.token);
    superJson(res, { ...loaded.body });
  });
}
