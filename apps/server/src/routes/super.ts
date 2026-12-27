import type { Express, Request, Response } from 'express';
import type { Database } from 'better-sqlite3';
import {
  SUPER_OTHER_AGENTS_CONFIRM,
  type AgentProfile,
  type SuperAgentListItem,
  type SuperLevel,
  type SuperUpdatedFrame,
  type WorkRequestDraft,
  type WorkRequestDto,
} from '@tierwyn/shared';
import { getRemoteHost } from '../repositories/remoteHosts.js';
import { getSuperGlobalSettings } from '../repositories/settings.js';
import {
  createSuper,
  deleteGrant,
  getSuper,
  listGrants,
  listSupers,
  revokeAllGrants,
  updateSuper,
  upsertGrant,
} from '../repositories/super.js';
import { grantedProjects, exposureRows } from '../super/access.js';
import { SuperError } from '../super/errors.js';
import {
  computeNeedsYou,
  dismissNeedsYouItem,
  isDismissableNeedsYouKind,
  isNeedsYouKind,
} from '../super/needsYou.js';
import {
  deleteSuper,
  onSuperExposureChanged,
  reapSuperSessions,
  requireSuperProfile,
  setSuperAllowOtherAgents,
  setSuperEnabled,
  setSuperGlobalKillSwitch,
  superSandboxReady,
  type SuperLifecycleDeps,
} from '../super/lifecycle.js';
import {
  approveCard,
  rejectCard,
  sweepExpiredCards,
  type DispatchResult,
  type SuperCardDeps,
} from '../super/cards.js';
import {
  getCard,
  getRequest,
  listCards,
  listRequests,
  recordDecision,
  transitionRequest,
  updateRequestDraft,
} from '../repositories/superRequests.js';

export interface SuperRouteDeps extends SuperLifecycleDeps, Partial<SuperCardDeps> {
  getDb: () => Database;
  dataDir: string;
  isLiveSession?: (sessionId: string) => boolean;
  catalogue?: { getProfile(id: string): AgentProfile | undefined };
  dispatchWorkRequest?: (db: Database, requestId: string, now: number) => Promise<DispatchResult>;
  poke?: (changed?: SuperUpdatedFrame['changed']) => void;
  deliverNotify?: (req: WorkRequestDto, kind: 'settled' | 'stuck') => Promise<'delivered' | 'stored'>;
}

function statusFor(code: string): number {
  switch (code) {
    case 'not_granted':
    case 'unknown_project':
    case 'not_found':
      return 404;
    case 'system_project':
    case 'super_disabled':
    case 'blocked_by_host':
    case 'super_sandbox_unavailable':
    case 'duplicate_name':
    case 'super_has_open_work':
    case 'card_not_pending':
    case 'not_pending':
      return 409;
    case 'insufficient_level':
      return 403;
    case 'archive_failed':
      return 500;
    default:
      return 400;
  }
}

function sendDecision(res: Response, e: unknown): boolean {
  if (!(e instanceof SuperError)) return false;
  const status = e.code === 'not_found' ? 404 : 409;
  res.status(status).json({ error: e.message, code: e.code, decision: e.code, ...(e.extra ?? {}) });
  return true;
}

const EDIT_FIELDS = [
  'mode', 'targetConversationId', 'goal', 'templateName', 'profileId',
  'designation', 'delegation', 'pointers',
] as const satisfies readonly (keyof WorkRequestDraft)[];

function sendErr(res: Response, e: unknown): boolean {
  if (!(e instanceof SuperError)) return false;
  res.status(statusFor(e.code)).json({ error: e.message, code: e.code, ...(e.extra ?? {}) });
  return true;
}

function requireSuper(db: Database, req: Request) {
  const qId = typeof req.query.superId === 'string' && req.query.superId.trim()
    ? req.query.superId.trim()
    : undefined;
  const bId = !qId
    && req.body
    && typeof req.body === 'object'
    && typeof (req.body as { superId?: unknown }).superId === 'string'
    && (req.body as { superId: string }).superId.trim()
    ? (req.body as { superId: string }).superId.trim()
    : undefined;
  const requestedId = qId ?? bId;
  const row = requestedId ? getSuper(db, requestedId) : listSupers(db)[0];
  if (!row) throw new SuperError('not_found');
  return row;
}

async function patchSuper(
  db: Database,
  deps: SuperRouteDeps,
  superId: string,
  rawBody: unknown,
) {
  const row = getSuper(db, superId);
  if (!row) throw new SuperError('not_found');
  const body = (rawBody ?? {}) as {
    name?: unknown;
    enabled?: unknown;
    profileId?: unknown;
    settings?: unknown;
  };
  const prevMasks = JSON.stringify(row.settings.masks);
  const patch: { name?: string; profileId?: string | null; settings?: unknown } = {};
  if (typeof body.name === 'string') patch.name = body.name;
  if (body.profileId === null || typeof body.profileId === 'string') patch.profileId = body.profileId;
  if (body.settings !== undefined) {
    const incoming = body.settings && typeof body.settings === 'object' && !Array.isArray(body.settings)
      ? body.settings as Record<string, unknown>
      : {};
    const incomingLimits = incoming.limits && typeof incoming.limits === 'object' && !Array.isArray(incoming.limits)
      ? incoming.limits as Record<string, unknown>
      : {};
    patch.settings = {
      ...row.settings,
      ...incoming,
      limits: { ...row.settings.limits, ...incomingLimits },
    };
  }
  const willBeEnabled = typeof body.enabled === 'boolean' ? body.enabled : row.enabled;
  const nextProfileId = patch.profileId !== undefined ? patch.profileId : row.profileId;
  if (typeof patch.profileId === 'string' || willBeEnabled) {
    requireSuperProfile(db, nextProfileId);
  }
  let current = Object.keys(patch).length ? updateSuper(db, row.id, patch) : getSuper(db, row.id)!;
  let droppedGrants = [] as ReturnType<typeof listGrants>;
  if (typeof body.enabled === 'boolean') {
    if (body.enabled) {
      const ready = superSandboxReady();
      if (!ready.ok) throw new SuperError('super_sandbox_unavailable', ready.reason);
    }
    const result = await setSuperEnabled(db, deps, row.id, body.enabled);
    current = result.super;
    droppedGrants = result.droppedGrants;
  }
  if (!row.settings.killSwitch && current.settings.killSwitch) {
    await reapSuperSessions(db, deps, row.id);
  }
  if (JSON.stringify(current.settings.masks) !== prevMasks) {
    await onSuperExposureChanged(db, deps, row.id);
  }
  return { super: current, droppedGrants, sandboxReady: superSandboxReady() };
}

export function registerSuperRoutes(app: Express, deps: SuperRouteDeps): void {
  app.get('/super/agents', (_req, res) => {
    try {
      const db = deps.getDb();
      const now = Date.now();
      const isLive = deps.isLiveSession ?? (() => false);
      const agents: SuperAgentListItem[] = listSupers(db).map((s) => ({
        ...s,
        grantCount: listGrants(db, s.id).length,
        readCount: grantedProjects(db, s.id).length,
        delegateCount: grantedProjects(db, s.id, 'request').length,
        needsYou: computeNeedsYou(db, s.id, now, isLive).items.length,
        live: s.conversationId
          ? Boolean(deps.sessionManager.inFlightSessionForConversation(s.conversationId))
          : false,
      }));
      res.json({
        agents,
        global: getSuperGlobalSettings(db),
        sandboxReady: superSandboxReady(),
      });
    } catch (e) {
      if (!sendErr(res, e)) throw e;
    }
  });

  app.post('/super/agents', (req, res) => {
    try {
      const db = deps.getDb();
      const body = (req.body ?? {}) as { name?: unknown; profileId?: unknown };
      if (typeof body.name !== 'string') {
        res.status(400).json({ error: 'name is required', code: 'invalid_name' });
        return;
      }
      const profileId = typeof body.profileId === 'string' ? body.profileId : null;
      requireSuperProfile(db, profileId);
      const created = createSuper(db, deps.dataDir, { name: body.name, profileId });
      deps.broadcastAll({
        type: 'conversations_changed',
        projectIds: [created.projectId],
        ...(created.conversationId ? { createdIds: [created.conversationId] } : {}),
      });
      deps.broadcastAll({
        type: 'super_updated',
        superId: created.id,
        needsYou: 0,
      });
      res.status(201).json({ super: created });
    } catch (e) {
      if (!sendErr(res, e)) throw e;
    }
  });

  app.patch('/super/agents/:id', async (req, res) => {
    try {
      const result = await patchSuper(deps.getDb(), deps, req.params.id, req.body);
      deps.poke?.();
      res.json(result);
    } catch (e) {
      if (!sendErr(res, e)) throw e;
    }
  });

  app.delete('/super/agents/:id', async (req, res) => {
    try {
      const force = req.query.force === '1' || req.query.force === 'true';
      const result = await deleteSuper(deps.getDb(), deps, deps.dataDir, req.params.id, { force });
      res.json({ ok: true, deletedIds: result.deletedIds });
    } catch (e) {
      if (!sendErr(res, e)) throw e;
    }
  });

  app.get('/settings/super/global', (_req, res) => {
    try {
      res.json({ global: getSuperGlobalSettings(deps.getDb()) });
    } catch (e) {
      if (!sendErr(res, e)) throw e;
    }
  });

  app.post('/settings/super/global', async (req, res) => {
    try {
      const db = deps.getDb();
      const body = (req.body ?? {}) as { killSwitch?: unknown; allowOtherAgents?: unknown; confirm?: unknown };
      if (body.allowOtherAgents === true) {
        const phrase = typeof body.confirm === 'string' ? body.confirm.trim() : '';
        if (phrase !== SUPER_OTHER_AGENTS_CONFIRM) {
          res.status(400).json({
            error: `Type "${SUPER_OTHER_AGENTS_CONFIRM}" to enable non-Claude Coordinators`,
            code: 'confirm_required',
          });
          return;
        }
      }
      let changed = false;
      let global = getSuperGlobalSettings(db);
      let disabledIds: string[] | undefined;
      if (typeof body.killSwitch === 'boolean') {
        global = await setSuperGlobalKillSwitch(db, deps, body.killSwitch);
        changed = true;
      }
      if (typeof body.allowOtherAgents === 'boolean') {
        const resAllow = await setSuperAllowOtherAgents(db, deps, body.allowOtherAgents);
        global = resAllow.global;
        disabledIds = resAllow.disabledIds;
        changed = true;
      }
      if (changed) {
        deps.poke?.();
        if (disabledIds) {
          const now = Date.now();
          const isLive = deps.isLiveSession ?? (() => false);
          for (const superId of disabledIds) {
            deps.broadcastAll({
              type: 'super_updated',
              superId,
              needsYou: computeNeedsYou(db, superId, now, isLive).items.length,
            });
          }
        }
      }
      res.json(disabledIds !== undefined ? { global, disabledIds } : { global });
    } catch (e) {
      if (!sendErr(res, e)) throw e;
    }
  });

  app.get('/settings/super', (req, res) => {
    try {
      const superAgent = requireSuper(deps.getDb(), req);
      res.json({ super: superAgent, sandboxReady: superSandboxReady() });
    } catch (e) {
      if (!sendErr(res, e)) throw e;
    }
  });

  app.get('/super/needs-you', (req, res) => {
    try {
      const db = deps.getDb();
      const row = requireSuper(db, req);
      res.json(computeNeedsYou(db, row.id, Date.now(), deps.isLiveSession ?? (() => false)));
    } catch (e) {
      if (!sendErr(res, e)) throw e;
    }
  });

  app.post('/super/needs-you/dismiss', (req, res) => {
    try {
      const db = deps.getDb();
      requireSuper(db, req);
      const body = (req.body ?? {}) as { kind?: unknown; refId?: unknown };
      const kind = typeof body.kind === 'string' ? body.kind.trim() : '';
      const refId = typeof body.refId === 'string' ? body.refId.trim() : '';
      if (!kind || !refId) {
        res.status(400).json({ error: 'kind and refId required' });
        return;
      }
      if (!isNeedsYouKind(kind)) throw new SuperError('not_found');
      if (!isDismissableNeedsYouKind(kind)) {
        res.status(400).json({ error: 'kind is not dismissable', code: 'not_dismissable' });
        return;
      }
      dismissNeedsYouItem(db, kind, refId, Date.now());
      deps.poke?.();
      res.json({ ok: true });
    } catch (e) {
      if (!sendErr(res, e)) throw e;
    }
  });

  app.post('/settings/super', async (req, res) => {
    try {
      const db = deps.getDb();
      const row = requireSuper(db, req);
      const result = await patchSuper(db, deps, row.id, req.body);
      res.json(result);
    } catch (e) {
      if (!sendErr(res, e)) throw e;
    }
  });

  app.get('/super/exposure', (req, res) => {
    try {
      const db = deps.getDb();
      const row = requireSuper(db, req);
      res.json({ rows: exposureRows(db, row.id, (id) => getRemoteHost(db, id)?.name ?? null) });
    } catch (e) {
      if (!sendErr(res, e)) throw e;
    }
  });

  app.get('/super/grants', (req, res) => {
    try {
      const db = deps.getDb();
      res.json(listGrants(db, requireSuper(db, req).id));
    } catch (e) {
      if (!sendErr(res, e)) throw e;
    }
  });

  app.put('/super/grants', async (req, res) => {
    try {
      const db = deps.getDb();
      const row = requireSuper(db, req);
      const body = (req.body ?? {}) as { projectId?: unknown; targetId?: unknown; level?: unknown };
      const projectId = typeof body.projectId === 'string' ? body.projectId
        : typeof body.targetId === 'string' ? body.targetId
        : undefined;
      if (!projectId || (body.level !== 'observe' && body.level !== 'request')) {
        res.status(400).json({ error: 'projectId and level (observe|request) required' });
        return;
      }
      const grant = upsertGrant(db, row.id, projectId, body.level as SuperLevel);
      await onSuperExposureChanged(db, deps, row.id);
      res.json(grant);
    } catch (e) {
      if (!sendErr(res, e)) throw e;
    }
  });

  app.delete('/super/grants/:id', async (req, res) => {
    try {
      const db = deps.getDb();
      const row = requireSuper(db, req);
      if (!deleteGrant(db, row.id, req.params.id)) {
        res.status(404).json({ error: 'no such grant', code: 'not_granted' });
        return;
      }
      await onSuperExposureChanged(db, deps, row.id);
      res.status(204).end();
    } catch (e) {
      if (!sendErr(res, e)) throw e;
    }
  });

  app.post('/super/grants/revoke-all', async (req, res) => {
    try {
      const db = deps.getDb();
      const row = requireSuper(db, req);
      const revoked = revokeAllGrants(db, row.id);
      await onSuperExposureChanged(db, deps, row.id);
      res.json({ revoked });
    } catch (e) {
      if (!sendErr(res, e)) throw e;
    }
  });

  app.get('/super/cards', (req, res) => {
    try {
      const db = deps.getDb();
      const row = requireSuper(db, req);
      sweepExpiredCards(db, Date.now());
      const status = typeof req.query.status === 'string' ? req.query.status : undefined;
      const conversationId = typeof req.query.conversationId === 'string' ? req.query.conversationId : undefined;
      const allowed = status === 'proposed' || status === 'approved' || status === 'rejected' || status === 'expired'
        ? status : undefined;
      res.json({ cards: listCards(db, row.id, { status: allowed, conversationId }) });
    } catch (e) {
      if (!sendErr(res, e)) throw e;
    }
  });

  app.get('/super/work-requests', (req, res) => {
    try {
      const db = deps.getDb();
      const row = requireSuper(db, req);
      const raw = typeof req.query.status === 'string' ? req.query.status.split(',').filter(Boolean) : undefined;
      res.json(listRequests(db, row.id, raw ? { status: raw as never } : undefined));
    } catch (e) {
      if (!sendErr(res, e)) throw e;
    }
  });

  app.patch('/super/work-requests/:id', (req, res) => {
    try {
      const db = deps.getDb();
      const row = requireSuper(db, req);
      const existing = getRequest(db, req.params.id);
      if (!existing || existing.superId !== row.id) throw new SuperError('not_found');
      const body = (req.body ?? {}) as Record<string, unknown>;
      const patch: Partial<WorkRequestDraft> = {};
      const fields: string[] = [];
      for (const key of EDIT_FIELDS) {
        if (body[key] !== undefined) {
          (patch as Record<string, unknown>)[key] = body[key];
          fields.push(key);
        }
      }
      const updated = updateRequestDraft(db, existing.id, patch);
      recordDecision(db, existing.superId, 'edited', existing.id, { fields });
      deps.poke?.({ requestIds: [existing.id] });
      res.json(updated);
    } catch (e) {
      if (!sendDecision(res, e)) throw e;
    }
  });

  app.post('/super/cards/:id/approve', async (req, res) => {
    try {
      const db = deps.getDb();
      const row = requireSuper(db, req);
      const card = getCard(db, req.params.id);
      if (!card || card.superId !== row.id) throw new SuperError('not_found');
      const now = Date.now();
      const result = await approveCard(db, {
        catalogue: deps.catalogue,
        remoteHostView: deps.remoteHostView,
        dispatchWorkRequest: deps.dispatchWorkRequest ?? (async () => 'skipped'),
        poke: deps.poke,
        usage: deps.usage,
      }, req.params.id, now);
      res.json(result);
    } catch (e) {
      if (!sendDecision(res, e)) throw e;
    }
  });

  app.post('/super/cards/:id/reject', (req, res) => {
    try {
      const db = deps.getDb();
      const row = requireSuper(db, req);
      const existing = getCard(db, req.params.id);
      if (!existing || existing.superId !== row.id) throw new SuperError('not_found');
      const card = rejectCard(db, req.params.id, Date.now());
      deps.poke?.({ cardIds: [card.id] });
      res.json(card);
    } catch (e) {
      if (!sendDecision(res, e)) throw e;
    }
  });

  app.post('/super/work-requests/:id/ack', async (req, res) => {
    try {
      const db = deps.getDb();
      const row = requireSuper(db, req);
      const reqRow = getRequest(db, req.params.id);
      if (!reqRow || reqRow.superId !== row.id) throw new SuperError('not_found');
      if (reqRow.status !== 'settled') throw new SuperError('card_not_pending');
      if (reqRow.notifiedAt != null) throw new SuperError('card_not_pending');
      const deliver = Boolean((req.body as { deliver?: unknown } | undefined)?.deliver);
      if (deliver) {
        await deps.deliverNotify?.(reqRow, 'settled');
      } else {
        transitionRequest(db, reqRow.id, ['settled'], 'settled', { ackedAt: Date.now() });
      }
      deps.poke?.({ requestIds: [reqRow.id] });
      res.json(getRequest(db, reqRow.id));
    } catch (e) {
      if (!sendDecision(res, e)) throw e;
    }
  });
}
