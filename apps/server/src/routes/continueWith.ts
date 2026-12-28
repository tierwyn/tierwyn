import type { Express, Response } from 'express';
import type { Database } from 'better-sqlite3';
import type { ContinueOptionsResponse, ContinueResponse, ServerFrame } from '@tierwyn/shared';
import { rejectBearer } from '../auth/rejectBearer.js';
import { getConversation } from '../repositories/conversations.js';
import { draftCanUndo, effectiveProcessing, getDraft, setDraftProfile } from '../repositories/drafts.js';
import type { AutoResume } from '../schedules/autoResume.js';
import { redactAll } from '../secrets/redactAll.js';

interface Deps {
  getDb: () => Database;
  auto: Pick<AutoResume, 'options' | 'continueOn'>;
  broadcast: (conversationId: string, frame: ServerFrame) => void;
}

/** Make the chosen model the conversation's pick, so every device's picker follows. */
function savePick(deps: Deps, conversationId: string, profileId: string): void {
  const db = deps.getDb();
  const updatedAt = setDraftProfile(db, conversationId, profileId);
  const row = getDraft(db, conversationId);
  const processing = effectiveProcessing(row);
  deps.broadcast(conversationId, {
    type: 'draft_updated', conversationId, profileId, updatedAt, processing,
    text: row?.text ?? '',
    hasAttachments: (row?.attachments ?? '[]') !== '[]',
    processingStartedAt: processing === 'idle' ? null : row?.processingStartedAt ?? null,
    canUndo: draftCanUndo(row, processing),
  });
}

function fail(res: Response, err: unknown): void {
  console.warn('[continue-with]', redactAll(err instanceof Error ? err.message : String(err)));
  res.status(500).json({ error: 'could not continue this conversation' });
}

/** "Continue with …" after a usage limit. Operator only: mounted after requireAuth, Bearer refused.
 *  The body carries a profile id and nothing else; the resumed turn's text is server-authored. */
export function registerContinueWithRoutes(app: Express, deps: Deps): void {
  app.get('/conversations/:id/continue-options', async (req, res) => {
    if (rejectBearer(req, res)) return;
    try {
      if (!getConversation(deps.getDb(), req.params.id)) {
        res.status(404).json({ error: 'conversation not found' }); return;
      }
      const body: ContinueOptionsResponse = { options: await deps.auto.options(req.params.id) };
      res.json(body);
    } catch (err) { fail(res, err); }
  });

  app.post('/conversations/:id/continue', async (req, res) => {
    if (rejectBearer(req, res)) return;
    const profileId = (req.body as { profileId?: unknown } | undefined)?.profileId;
    if (typeof profileId !== 'string' || !profileId) {
      res.status(400).json({ error: 'profileId is required' }); return;
    }
    try {
      const result = await deps.auto.continueOn(req.params.id, profileId);
      if (!result.ok) { res.status(result.status).json({ error: result.error }); return; }
      savePick(deps, req.params.id, profileId);
      const body: ContinueResponse = { ok: true, timerId: result.timerId };
      res.status(202).json(body);
    } catch (err) { fail(res, err); }
  });
}
