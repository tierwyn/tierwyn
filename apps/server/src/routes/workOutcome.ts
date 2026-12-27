/**
 * POST /agent/work-requests/:id/outcome — a plan step's own agent reports its result.
 * The authority is the one request: any live session token of that step's chat, no new capability.
 */
import type { Express } from 'express';
import type { Database } from 'better-sqlite3';
import { REPORT_SUMMARY_MAX_CHARS, type SuperUpdatedFrame } from '@tierwyn/shared';
import { peekSpawnToken, touchSpawnToken } from '../spawn/tokens.js';
import { redactAll } from '../secrets/redactAll.js';
import { getRequest } from '../repositories/superRequests.js';
import { recordReport } from '../super/plan.js';
import { stripHiddenText } from '../super/validate.js';

const WINDOW_MS = 60_000;
const MAX_PER_WINDOW = 10;

export interface WorkOutcomeDeps {
  getDb(): Database;
  poke?: (changed?: SuperUpdatedFrame['changed']) => void;
  noteActivity?: (conversationId: string) => void;
}

export function registerWorkOutcomeRoute(app: Express, deps: WorkOutcomeDeps): void {
  const windows = new Map<string, number[]>();
  app.post('/agent/work-requests/:id/outcome', (req, res) => {
    const h = req.headers.authorization;
    const token = h?.startsWith('Bearer ') ? h.slice(7) : undefined;
    const entry = peekSpawnToken(token);
    if (!entry) {
      res.status(401).json({ error: 'a live session bearer token is required' });
      return;
    }
    const now = Date.now();
    for (const [id, ts] of windows) if (now - ts.at(-1)! >= WINDOW_MS) windows.delete(id);
    const stamps = (windows.get(entry.conversationId) ?? []).filter((t) => now - t < WINDOW_MS);
    if (stamps.length >= MAX_PER_WINDOW) {
      res.status(429).json({ error: 'rate_limited' });
      return;
    }
    windows.set(entry.conversationId, [...stamps, now]);

    const body = (req.body ?? {}) as { outcome?: unknown; summary?: unknown };
    const { outcome } = body;
    const summary = typeof body.summary === 'string' ? stripHiddenText(body.summary).trim() : '';
    if ((outcome !== 'done' && outcome !== 'blocked') || !summary || summary.length > REPORT_SUMMARY_MAX_CHARS) {
      res.status(400).json({
        error: `outcome must be "done" or "blocked" and summary 1–${REPORT_SUMMARY_MAX_CHARS} characters`,
      });
      return;
    }
    const db = deps.getDb();
    if (!recordReport(db, req.params.id, entry.conversationId, { outcome, summary: redactAll(summary), now })) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    touchSpawnToken(token);
    deps.poke?.({ cardIds: [getRequest(db, req.params.id)!.cardId], requestIds: [req.params.id] });
    deps.noteActivity?.(entry.conversationId);
    res.json({ ok: true });
  });
}
