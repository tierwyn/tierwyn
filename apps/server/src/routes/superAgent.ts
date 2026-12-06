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
import {
  cleanSuperRelPath,
  superGrep,
  superGitLog,
  superList,
  superRead,
} from '../super/files.js';
import { buildAtlas } from '../super/atlas.js';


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
const ATLAS_MAX = 6;
const searchWindows = new Map<string, number[]>();
const atlasWindows = new Map<string, number[]>();

function takeSlot(
  windows: Map<string, number[]>,
  conversationId: string,
  now: number,
  max: number,
): { ok: true } | { ok: false; retryAfter: number } {
  const stamps = (windows.get(conversationId) ?? []).filter((t) => now - t < WINDOW_MS);
  if (stamps.length >= max) {
    windows.set(conversationId, stamps);
    const retryAfter = Math.max(1, Math.ceil((stamps[0]! + WINDOW_MS - now) / 1000));
    return { ok: false, retryAfter };
  }
  stamps.push(now);
  windows.set(conversationId, stamps);
  return { ok: true };
}

function takeSearchSlot(conversationId: string, now: number) {
  return takeSlot(searchWindows, conversationId, now, MAX_REQ);
}

function takeAtlasSlot(conversationId: string, now: number) {
  return takeSlot(atlasWindows, conversationId, now, ATLAS_MAX);
}

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  const n = Number.parseInt(String(raw ?? ''), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function statusFor(code: string): number {
  switch (code) {
    case 'not_granted':
    case 'blocked_by_host':
    case 'insufficient_level':
    case 'forbidden':
      return 403;
    case 'not_found':
    case 'unknown_project':
      return 404;
    case 'binary':
      return 415;
    case 'node_update_required':
      return 501;
    case 'host_disconnected':
      return 503;
    default:
      return 400;
  }
}

function sendDecision(res: Response, e: unknown): boolean {
  if (!(e instanceof SuperError)) return false;
  res.status(statusFor(e.code)).json({ error: e.code, decision: e.code, code: e.code });
  return true;
}

function grantedObserveIds(c: SuperCaller): string[] {
  return grantedProjects(c.db, c.superAgent.id, 'observe').map((g) => g.project.id);
}

export function registerSuperAgentRoutes(app: Express, deps: SuperAgentRouteDeps): void {
  app.get('/agent/super/atlas', async (req, res) => {
    const c = superGuard(req, res, deps);
    if (!c) return;
    const slot = takeAtlasSlot(c.conversationId, Date.now());
    if (!slot.ok) {
      res.status(429).json({ error: 'rate_limited', retryAfter: slot.retryAfter });
      return;
    }
    try {
      const projectId = typeof req.query.projectId === 'string' ? req.query.projectId.trim() : '';
      const atlas = await buildAtlas(c.db, deps, c.superAgent.id, projectId || undefined);
      touchSpawnToken(c.token);
      superJson(res, { ...atlas });
    } catch (e) {
      if (!sendDecision(res, e)) throw e;
    }
  });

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

  app.get('/agent/super/files/list', async (req, res) => {
    const c = superGuard(req, res, deps);
    if (!c) return;
    try {
      const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : '';
      if (!projectId) {
        res.status(400).json({ error: 'projectId required' });
        return;
      }
      const listing = await superList(c, deps, projectId, cleanSuperRelPath(req.query.path));
      touchSpawnToken(c.token);
      superJson(res, { ...listing });
    } catch (e) {
      if (!sendDecision(res, e)) throw e;
    }
  });

  app.get('/agent/super/files/read', async (req, res) => {
    const c = superGuard(req, res, deps);
    if (!c) return;
    try {
      const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : '';
      if (!projectId) {
        res.status(400).json({ error: 'projectId required' });
        return;
      }
      const body = await superRead(
        c, deps, projectId,
        cleanSuperRelPath(req.query.path),
        clampInt(req.query.offset, 0, 0, Number.MAX_SAFE_INTEGER),
      );
      touchSpawnToken(c.token);
      superJson(res, { ...body });
    } catch (e) {
      if (!sendDecision(res, e)) throw e;
    }
  });

  app.get('/agent/super/files/grep', async (req, res) => {
    const c = superGuard(req, res, deps);
    if (!c) return;
    try {
      const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : '';
      const q = typeof req.query.q === 'string' ? req.query.q : '';
      if (!projectId) {
        res.status(400).json({ error: 'projectId required' });
        return;
      }
      if (!q) {
        res.status(400).json({ error: 'q required' });
        return;
      }
      const pathRaw = typeof req.query.path === 'string' ? req.query.path : undefined;
      const body = await superGrep(c, deps, projectId, q, pathRaw !== undefined ? cleanSuperRelPath(pathRaw) : undefined);
      touchSpawnToken(c.token);
      superJson(res, { ...body });
    } catch (e) {
      if (!sendDecision(res, e)) throw e;
    }
  });

  app.get('/agent/super/files/git-log', async (req, res) => {
    const c = superGuard(req, res, deps);
    if (!c) return;
    try {
      const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : '';
      if (!projectId) {
        res.status(400).json({ error: 'projectId required' });
        return;
      }
      const body = await superGitLog(c, deps, projectId, clampInt(req.query.limit, 20, 1, 50));
      touchSpawnToken(c.token);
      superJson(res, { ...body });
    } catch (e) {
      if (!sendDecision(res, e)) throw e;
    }
  });
}
