import type { Express, Response } from 'express';
import type { Database } from 'better-sqlite3';
import type {
  AgentContextItem,
  NotificationInput,
  RemoteHostView,
  SuperUpdatedFrame,
  WorkRequestDraft,
  WorkRequestOrigin,
} from '@tierwyn/shared';
import { formatMemoryId, SUPER_TAIL_MESSAGES } from '@tierwyn/shared';
import { superGuard, superJson, type SuperCaller } from '../super/guard.js';
import { SuperError } from '../super/errors.js';
import { grantedProjects, requireGrant } from '../super/access.js';
import { getConversation } from '../repositories/conversations.js';
import { listEventsForConversation } from '../repositories/events.js';
import { getSuper } from '../repositories/super.js';
import { getProject } from '../repositories/projects.js';
import { getDecisionSettings, listTemplates } from '../repositories/settings.js';
import type { ProfileCatalogue } from '../catalogue.js';
import { checkCardNotes } from '../super/noteCheck.js';
import { resolveSuperProfile, usableSuperProfiles, type ProfileRef } from '../super/resolveProfile.js';
import { extractRecallKeywords, searchVisibleMemories } from '../repositories/memories.js';
import { toMatchQuery } from './search.js';
import {
  applyMaxChars,
  coalesceEvents,
  groupHits,
  loadAgentConversationContext,
  searchAgentConversations,
} from './agentSearch.js';
import { literalTokens } from '../searchSnippets.js';
import { peekSpawnToken, touchSpawnToken } from '../spawn/tokens.js';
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
import { LIMIT_CODES, loadQuotaPct, validateProposal } from '../super/validate.js';
import { approveCard, type DispatchResult } from '../super/cards.js';
import { createCard, recordDecision } from '../repositories/superRequests.js';
import { notifyOperator } from '../notifications/notifier.js';


export { SUPER_TRUST_NOTE, superGuard, superJson } from '../super/guard.js';
export type { SuperCaller } from '../super/guard.js';

export interface SuperAgentRouteDeps {
  getDb(): Database;
  nodeHub: FileRoutesNodeHub;
  remoteHostView(id: string): RemoteHostView | undefined;
  sessionManager: SessionManager;
  usage: AgentUsageDeps;
  catalogue?: Pick<ProfileCatalogue, 'getProfile' | 'listAllProfiles'>;
  notify?: (input: NotificationInput) => void;
  poke?: (changed?: SuperUpdatedFrame['changed']) => void;
  dispatchWorkRequest?: (db: Database, requestId: string, now: number) => Promise<DispatchResult>;
  dataDir?: string;
  dbPath?: string;
}

const WINDOW_MS = 60_000;
const MAX_REQ = 30;
const ATLAS_MAX = 6;
const CARD_MAX = 10;
const searchWindows = new Map<string, number[]>();
const atlasWindows = new Map<string, number[]>();
const cardWindows = new Map<string, number[]>();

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

function takeCardSlot(conversationId: string, now: number) {
  return takeSlot(cardWindows, conversationId, now, CARD_MAX);
}

const GRANT_CODES = new Set(['not_granted', 'blocked_by_host', 'insufficient_level']);

function validationStatus(code: string): number {
  if (LIMIT_CODES.has(code as never) || code === 'kill_switch' || code === 'super_disabled') return 409;
  if (GRANT_CODES.has(code)) return 403;
  return 400;
}

function isOrigin(v: unknown): v is WorkRequestOrigin {
  return v === 'operator_asked' || v === 'super_proposed';
}

const lf = (s: string): string => s.replace(/\r\n/g, '\n');

function parseDrafts(raw: unknown): WorkRequestDraft[] | null {
  if (!Array.isArray(raw)) return null;
  const out: WorkRequestDraft[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') return null;
    const o = item as Record<string, unknown>;
    if (typeof o.projectId !== 'string' || typeof o.goal !== 'string') return null;
    if (typeof o.profileId !== 'string' && typeof o.profile !== 'string') return null;
    if (o.mode !== 'new' && o.mode !== 'existing') return null;
    if (typeof o.delegation !== 'boolean') return null;
    for (const key of ['doneWhen', 'notes'] as const) {
      if (o[key] !== undefined && typeof o[key] !== 'string') return null;
    }
    if (o.pauseAfter !== undefined && typeof o.pauseAfter !== 'boolean') return null;
    out.push({
      projectId: o.projectId,
      mode: o.mode,
      targetConversationId: typeof o.targetConversationId === 'string' ? o.targetConversationId : undefined,
      goal: lf(o.goal),
      doneWhen: lf(o.doneWhen as string | undefined ?? ''),
      notes: lf(o.notes as string | undefined ?? ''),
      pauseAfter: o.pauseAfter === true,
      intentQuote: typeof o.intentQuote === 'string' ? o.intentQuote : '',
      pointers: Array.isArray(o.pointers) ? o.pointers as WorkRequestDraft['pointers'] : [],
      templateName: typeof o.templateName === 'string' ? o.templateName : undefined,
      profileId: typeof o.profileId === 'string' ? o.profileId : o.profile as string,
      designation: typeof o.designation === 'string' ? o.designation : undefined,
      delegation: o.delegation,
      rationale: typeof o.rationale === 'string' ? o.rationale : '',
    });
  }
  return out;
}

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  const n = Number.parseInt(String(raw ?? ''), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function truthy(v: unknown): boolean {
  return v === '1' || v === 'true';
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

  app.get('/agent/super/self/tail', (req, res) => {
    const c = superGuard(req, res, deps);
    if (!c) return;
    const slot = takeSearchSlot(c.conversationId, Date.now());
    if (!slot.ok) {
      res.status(429).json({ error: 'rate_limited', retryAfter: slot.retryAfter });
      return;
    }
    const n = clampInt(req.query.n, SUPER_TAIL_MESSAGES, 1, 20);
    const offset = clampInt(req.query.offset, 0, 0, Number.MAX_SAFE_INTEGER);
    const maxChars = clampInt(req.query.maxChars, 8000, 500, 32_000);
    const all = coalesceEvents(
      listEventsForConversation(c.db, c.conversationId),
      truthy(req.query.includeTools),
      { includeSubagentNotify: true },
    );
    const end = Math.max(0, all.length - offset);
    const start = Math.max(0, end - n);
    const sliced: AgentContextItem[] = all.slice(start, end).map((item) => ({
      eventId: item.eventId,
      type: item.type,
      sender: item.sender,
      ts: item.ts,
      text: item.text,
      isAnchor: false,
    }));
    const items = applyMaxChars(sliced, maxChars);
    touchSpawnToken(c.token);
    superJson(res, { conversationId: c.conversationId, items, hasMore: start > 0 });
  });

  app.get('/agent/super/self/search', (req, res) => {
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
      const limit = clampInt(req.query.limit, 15, 1, 50);
      const rows = searchAgentConversations(c.db, match, {
        projectIds: [c.superAgent.projectId],
        onlyConversationId: c.conversationId,
        limit,
        matchesPerConversation: 3,
      });
      const hits = groupHits(rows, c.db, literalTokens(raw));
      touchSpawnToken(c.token);
      superJson(res, { query: raw, hits });
    } catch (e) {
      console.warn('[super-self-search] MATCH failed:', e instanceof Error ? e.message : e);
      touchSpawnToken(c.token);
      superJson(res, { query: raw, hits: [] });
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
    if (target.id !== c.conversationId) {
      try {
        requireGrant(c.db, c.superAgent.id, target.projectId, 'observe');
      } catch (e) {
        if (!sendDecision(res, e)) throw e;
        return;
      }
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

  app.post('/agent/super/cards', async (req, res) => {
    const c = superGuard(req, res, deps);
    if (!c) return;
    const slot = takeCardSlot(c.conversationId, Date.now());
    if (!slot.ok) {
      res.status(429).json({ error: 'rate_limited', retryAfter: slot.retryAfter });
      return;
    }
    const body = req.body as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      res.status(400).json({ error: 'invalid body' });
      return;
    }
    const allowed = new Set(['origin', 'requests', 'ordered', 'sharedNotes']);
    const unknown = Object.keys(body).filter((k) => !allowed.has(k));
    if (unknown.length > 0) {
      const listed = unknown.map((k) => `"${k}"`).join(', ');
      res.status(400).json({
        error: `unknown top-level field ${listed}; allowed top-level fields are "origin", "requests", "ordered" and "sharedNotes" (put intentQuote and other request fields inside requests[])`,
        decision: 'bad_request',
      });
      return;
    }
    if (!isOrigin(body.origin)) {
      res.status(400).json({ error: 'invalid origin', decision: 'bad_request' });
      return;
    }
    if ((body.ordered !== undefined && typeof body.ordered !== 'boolean')
      || (body.sharedNotes !== undefined && typeof body.sharedNotes !== 'string')) {
      res.status(400).json({ error: 'ordered must be a boolean and sharedNotes a string', decision: 'bad_request' });
      return;
    }
    const ordered = body.ordered === true;
    const sharedNotes = lf((body.sharedNotes as string | undefined) ?? '');
    const drafts = parseDrafts(body.requests);
    if (!drafts) {
      res.status(400).json({ error: 'invalid requests', decision: 'bad_request' });
      return;
    }
    const superAgent = c.superAgent;
    const catalogue = deps.catalogue ?? { getProfile: () => undefined, listAllProfiles: () => [] };
    const all = catalogue.listAllProfiles();
    const templates = listTemplates(c.db);
    const profileResolutions: Array<{
      draftIndex: number;
      query: string;
      profileId: string;
      via: 'guess';
      alternatives: ProfileRef[];
    }> = [];
    for (let i = 0; i < drafts.length; i++) {
      const d = drafts[i]!;
      const project = getProject(c.db, d.projectId);
      if (!project) continue;
      const query = d.profileId;
      const resolved = resolveSuperProfile(
        query,
        usableSuperProfiles(all, project, deps.remoteHostView),
        templates,
        d.templateName,
      );
      if (!resolved.ok) {
        res.status(400);
        superJson(res, {
          error: resolved.code,
          decision: resolved.code,
          draftIndex: i,
          candidates: resolved.candidates,
        });
        return;
      }
      d.profileId = resolved.profile.id;
      if (resolved.via === 'guess') {
        profileResolutions.push({
          draftIndex: i,
          query,
          profileId: resolved.profile.id,
          via: 'guess',
          alternatives: resolved.alternatives ?? [],
        });
      }
    }
    // Await usage first: validate and createCard must run with no await between them, or
    // parallel filings all pass the open-request limits.
    const loadQuota = () => loadQuotaPct(deps.usage, (id) => catalogue.getProfile(id));
    const validate = (agent: typeof superAgent, quotaPct: Awaited<ReturnType<typeof loadQuota>>) => validateProposal(
      c.db,
      agent,
      { conversationId: c.conversationId, origin: body.origin as WorkRequestOrigin, drafts, ordered, sharedNotes },
      {
        quotaPct,
        now: () => Date.now(),
        catalogue,
        remoteHostView: deps.remoteHostView,
      },
    );
    let current = superAgent;
    let fail = validate(current, await loadQuota());
    const hasProfileGuess = profileResolutions.length > 0;
    const hasNotes = !!sharedNotes || drafts.some((d) => d.notes);
    let holdReason: string | null = null;
    let notesCleared = false;
    const only = drafts.length === 1 && !ordered ? drafts[0] : undefined;
    const jev = getDecisionSettings(c.db);
    if (!fail && only && hasNotes && !hasProfileGuess && body.origin === 'operator_asked'
      && current.settings.autoApproveWorkRequests && current.settings.jevNoteCheck
      && jev.enabled && jev.apiKey) {
      // Before createCard, so the operator cannot edit the card while it is being checked.
      holdReason = await checkCardNotes(jev, {
        operatorAsked: only.intentQuote,
        goal: only.goal,
        doneWhen: only.doneWhen ?? '',
        notes: [only.notes, sharedNotes].filter(Boolean).join('\n\n'),
      }, c.conversationId);
      notesCleared = holdReason === null;
      // The session, settings, grants and limits may have changed during the call.
      const quotaPct = await loadQuota();
      current = getSuper(c.db, superAgent.id) ?? superAgent;
      fail = validate(current, quotaPct);
      notesCleared &&= current.settings.jevNoteCheck
        && getDecisionSettings(c.db).enabled
        && !!peekSpawnToken(c.token);
    }
    if (fail) {
      if (LIMIT_CODES.has(fail.code)) {
        recordDecision(c.db, superAgent.id, 'limit_hit', null, { code: fail.code });
      }
      res.status(validationStatus(fail.code)).json({
        error: fail.message,
        decision: fail.code,
        ...(fail.draftIndex !== undefined ? { draftIndex: fail.draftIndex } : {}),
      });
      return;
    }
    const ttlMs = superAgent.settings.cardTtlHours * 60 * 60 * 1000;
    const card = createCard(c.db, {
      superId: superAgent.id,
      conversationId: c.conversationId,
      origin: body.origin,
      ttlMs,
      drafts,
      ordered,
      sharedNotes,
      holdReason,
    });
    recordDecision(
      c.db,
      superAgent.id,
      'proposed',
      card.id,
      hasProfileGuess ? { profileResolutions } : {},
    );
    const canAutoApprove = current.settings.autoApproveWorkRequests
      && body.origin === 'operator_asked'
      && !hasProfileGuess
      // Plans always need one click; so do notes, unless the Jev note check passed.
      && !ordered && (!hasNotes || notesCleared);
    if (canAutoApprove) {
      try {
        const approved = await approveCard(c.db, {
          catalogue,
          remoteHostView: deps.remoteHostView,
          dispatchWorkRequest: deps.dispatchWorkRequest ?? (async () => 'skipped'),
          poke: deps.poke,
          usage: deps.usage,
        }, card.id, Date.now());
        touchSpawnToken(c.token);
        res.status(201);
        superJson(res, {
          cardId: approved.card.id,
          status: approved.card.status,
          expiresAt: approved.card.expiresAt,
          dispatched: approved.dispatched,
          queued: approved.queued,
          requests: approved.card.requests.map((r) => ({
            id: r.id,
            projectId: r.projectId,
            profileId: r.profileId,
            profileLabel: catalogue.getProfile(r.profileId)?.label ?? r.profileId,
            status: r.status,
            targetConversationId: r.targetConversationId ?? null,
          })),
        });
      } catch (e) {
        if (e instanceof SuperError) {
          res.status(validationStatus(e.code)).json({
            error: e.message,
            decision: e.code,
            code: e.code,
          });
          return;
        }
        throw e;
      }
      return;
    }
    const notify = deps.notify ?? ((input: NotificationInput) => notifyOperator(c.db, input));
    notify({
      category: 'superApproval',
      conversationId: c.conversationId,
      superName: superAgent.name,
      goal: drafts[0]?.goal,
      extraRequestCount: Math.max(0, drafts.length - 1),
    });
    deps.poke?.({ cardIds: [card.id] });
    touchSpawnToken(c.token);
    res.status(201);
    superJson(res, {
      cardId: card.id,
      status: card.status,
      expiresAt: card.expiresAt,
      requests: card.requests.map((r) => ({
        id: r.id,
        projectId: r.projectId,
        profileId: r.profileId,
        profileLabel: catalogue.getProfile(r.profileId)?.label ?? r.profileId,
      })),
      ...(hasProfileGuess ? { profileResolutions } : {}),
    });
  });
}
