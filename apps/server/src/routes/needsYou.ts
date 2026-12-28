import type { Express } from 'express';
import type { Database } from 'better-sqlite3';
import {
  computeNeedsYou,
  dismissNeedsYouItem,
  EMPTY_NEEDS_YOU_PROBE,
  isDismissableNeedsYouKind,
  isNeedsYouKind,
  type NeedsYouProbe,
} from '../needsYou/compute.js';

export interface NeedsYouRouteDeps {
  getDb: () => Database;
  probe?: NeedsYouProbe;
  poke?: () => void;
}

const MAX_REF_ID_LEN = 200;

export function registerNeedsYouRoutes(app: Express, deps: NeedsYouRouteDeps): void {
  app.get('/needs-you', (_req, res) => {
    const db = deps.getDb();
    const items = computeNeedsYou(db, Date.now(), deps.probe ?? EMPTY_NEEDS_YOU_PROBE);
    res.json({ items });
  });

  app.post('/needs-you/dismiss', (req, res) => {
    const db = deps.getDb();
    const body = (req.body ?? {}) as { kind?: unknown; refId?: unknown };
    const kind = typeof body.kind === 'string' ? body.kind.trim() : '';
    const refId = typeof body.refId === 'string' ? body.refId.trim() : '';
    if (!kind || !refId) {
      res.status(400).json({ error: 'kind and refId required' });
      return;
    }
    if (refId.length > MAX_REF_ID_LEN) {
      res.status(400).json({ error: `refId must be at most ${MAX_REF_ID_LEN} characters` });
      return;
    }
    if (!isNeedsYouKind(kind)) {
      res.status(404).json({ error: 'unknown kind', code: 'not_found' });
      return;
    }
    if (!isDismissableNeedsYouKind(kind)) {
      res.status(400).json({ error: 'kind is not dismissable', code: 'not_dismissable' });
      return;
    }
    dismissNeedsYouItem(db, kind, refId, Date.now());
    deps.poke?.();
    res.json({ ok: true });
  });
}
