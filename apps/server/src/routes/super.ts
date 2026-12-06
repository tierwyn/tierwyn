import type { Express, Response } from 'express';
import type { Database } from 'better-sqlite3';
import type { SuperLevel } from '@tierwyn/shared';
import { getRemoteHost } from '../repositories/remoteHosts.js';
import {
  deleteGrant,
  getDefaultSuper,
  getSuper,
  listGrants,
  revokeAllGrants,
  updateSuper,
  upsertGrant,
} from '../repositories/super.js';
import { exposureRows } from '../super/access.js';
import { SuperError } from '../super/errors.js';
import { computeNeedsYou } from '../super/needsYou.js';
import {
  onSuperExposureChanged,
  setSuperEnabled,
  superSandboxReady,
  type SuperLifecycleDeps,
} from '../super/lifecycle.js';

export interface SuperRouteDeps extends SuperLifecycleDeps {
  getDb: () => Database;
  dataDir: string;
  isLiveSession?: (sessionId: string) => boolean;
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
      return 409;
    case 'insufficient_level':
      return 403;
    default:
      return 400;
  }
}

function sendErr(res: Response, e: unknown): boolean {
  if (!(e instanceof SuperError)) return false;
  res.status(statusFor(e.code)).json({ error: e.message, code: e.code });
  return true;
}

function requireDefault(db: Database) {
  const row = getDefaultSuper(db);
  if (!row) throw new SuperError('not_found');
  return row;
}

export function registerSuperRoutes(app: Express, deps: SuperRouteDeps): void {
  app.get('/settings/super', (_req, res) => {
    try {
      const superAgent = requireDefault(deps.getDb());
      res.json({ super: superAgent, sandboxReady: superSandboxReady() });
    } catch (e) {
      if (!sendErr(res, e)) throw e;
    }
  });

  app.get('/super/needs-you', (_req, res) => {
    try {
      const db = deps.getDb();
      const row = requireDefault(db);
      res.json(computeNeedsYou(db, row.id, Date.now(), deps.isLiveSession ?? (() => false)));
    } catch (e) {
      if (!sendErr(res, e)) throw e;
    }
  });

  app.post('/settings/super', async (req, res) => {
    try {
      const db = deps.getDb();
      const row = requireDefault(db);
      const body = (req.body ?? {}) as {
        name?: unknown;
        enabled?: unknown;
        profileId?: unknown;
        settings?: unknown;
      };
      const prevMasks = JSON.stringify(row.settings.masks);
      const patch: { name?: string; profileId?: string | null; settings?: unknown } = {};
      if (typeof body.name === 'string') patch.name = body.name;
      if (body.profileId === null || typeof body.profileId === 'string') patch.profileId = body.profileId;
      if (body.settings !== undefined) patch.settings = body.settings;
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
      if (JSON.stringify(current.settings.masks) !== prevMasks) {
        await onSuperExposureChanged(db, deps);
      }
      res.json({ super: current, droppedGrants });
    } catch (e) {
      if (!sendErr(res, e)) throw e;
    }
  });

  app.get('/super/exposure', (_req, res) => {
    try {
      const db = deps.getDb();
      const row = requireDefault(db);
      res.json(exposureRows(db, row.id, (id) => getRemoteHost(db, id)?.name ?? null));
    } catch (e) {
      if (!sendErr(res, e)) throw e;
    }
  });

  app.get('/super/grants', (_req, res) => {
    try {
      res.json(listGrants(deps.getDb(), requireDefault(deps.getDb()).id));
    } catch (e) {
      if (!sendErr(res, e)) throw e;
    }
  });

  app.put('/super/grants', async (req, res) => {
    try {
      const db = deps.getDb();
      const row = requireDefault(db);
      const body = (req.body ?? {}) as { projectId?: unknown; level?: unknown };
      if (typeof body.projectId !== 'string' || (body.level !== 'observe' && body.level !== 'request')) {
        res.status(400).json({ error: 'projectId and level (observe|request) required' });
        return;
      }
      const grant = upsertGrant(db, row.id, body.projectId, body.level as SuperLevel);
      await onSuperExposureChanged(db, deps);
      res.json(grant);
    } catch (e) {
      if (!sendErr(res, e)) throw e;
    }
  });

  app.delete('/super/grants/:id', async (req, res) => {
    try {
      const db = deps.getDb();
      const row = requireDefault(db);
      if (!deleteGrant(db, row.id, req.params.id)) {
        res.status(404).json({ error: 'no such grant', code: 'not_granted' });
        return;
      }
      await onSuperExposureChanged(db, deps);
      res.status(204).end();
    } catch (e) {
      if (!sendErr(res, e)) throw e;
    }
  });

  app.post('/super/grants/revoke-all', async (req, res) => {
    try {
      const db = deps.getDb();
      const row = requireDefault(db);
      const revoked = revokeAllGrants(db, row.id);
      await onSuperExposureChanged(db, deps);
      res.json({ revoked });
    } catch (e) {
      if (!sendErr(res, e)) throw e;
    }
  });
}
