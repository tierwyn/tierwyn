import type { Database } from 'better-sqlite3';
import type { AgentProfile, RemoteHostView, SuperCardDto, SuperUpdatedFrame, WorkRequestDto } from '@tierwyn/shared';
import { SuperError } from './errors.js';
import { loadQuotaPct, validateProposal } from './validate.js';
import type { AgentUsageDeps } from '../routes/agentUsage.js';
import { getSuper } from '../repositories/super.js';
import {
  getCard,
  getRequest,
  listCards,
  listRequests,
  recordDecision,
  setCardStatus,
  transitionRequest,
} from '../repositories/superRequests.js';

export type DispatchResult = 'dispatched' | 'queued' | 'skipped';

export interface SuperCardDeps {
  catalogue?: { getProfile(id: string): AgentProfile | undefined };
  remoteHostView?: (id: string) => RemoteHostView | undefined;
  dispatchWorkRequest: (db: Database, requestId: string, now: number) => Promise<DispatchResult>;
  poke?: (changed?: SuperUpdatedFrame['changed']) => void;
  deliverNotify?: (req: WorkRequestDto, kind: 'settled' | 'stuck') => Promise<'delivered' | 'stored'>;
  usage?: AgentUsageDeps;
}

function expireCard(db: Database, card: SuperCardDto, now: number): void {
  if (!setCardStatus(db, card.id, 'expired', now)) return;
  for (const req of card.requests) {
    if (req.status === 'proposed') transitionRequest(db, req.id, ['proposed'], 'expired', { decidedAt: now });
  }
  recordDecision(db, card.superId, 'expired', card.id, {});
}

/** All proposed cards for this Super → expired (D23 disable). */
export function expirePendingCards(db: Database, superId: string, now = Date.now()): number {
  const cards = listCards(db, superId, { status: 'proposed' });
  for (const card of cards) expireCard(db, card, now);
  return cards.length;
}

/** Proposed cards whose expires_at has passed. */
export function sweepExpiredCards(db: Database, now: number): number {
  const rows = db.prepare(
    `SELECT id FROM super_cards WHERE status = 'proposed' AND expires_at < ?`,
  ).all(now) as { id: string }[];
  let n = 0;
  for (const row of rows) {
    const card = getCard(db, row.id);
    if (!card) continue;
    expireCard(db, card, now);
    n++;
  }
  return n;
}

export async function approveCard(
  db: Database,
  deps: SuperCardDeps,
  cardId: string,
  now: number,
  /** The revision the operator is looking at; omitted for automatic approval. */
  revision?: number,
): Promise<{ card: SuperCardDto; dispatched: string[]; queued: string[] }> {
  sweepExpiredCards(db, now);
  const card = getCard(db, cardId);
  if (!card || card.status !== 'proposed') throw new SuperError('card_not_pending');
  if (revision !== undefined && card.revision !== revision) throw new SuperError('card_changed');
  const superAgent = getSuper(db, card.superId);
  if (!superAgent) throw new SuperError('not_found');
  const catalogue = deps.catalogue ?? { getProfile: () => undefined };
  const fail = validateProposal(
    db,
    superAgent,
    {
      conversationId: card.conversationId,
      origin: card.origin,
      drafts: card.requests,
      ordered: card.ordered,
      sharedNotes: card.sharedNotes,
    },
    {
      quotaPct: await loadQuotaPct(deps.usage, (id) => catalogue.getProfile(id)),
      now: () => now,
      catalogue,
      remoteHostView: deps.remoteHostView,
    },
    { atApproval: true, excludeCardId: card.id },
  );
  if (fail) throw new SuperError(fail.code, fail.message);
  db.transaction(() => {
    // An edit may have landed during the usage probe above.
    if (getCard(db, card.id)!.revision !== card.revision) throw new SuperError('card_changed');
    if (!setCardStatus(db, card.id, 'approved', now)) throw new SuperError('card_not_pending');
    if (revision === undefined) db.prepare('UPDATE super_cards SET auto_approved = 1 WHERE id = ?').run(card.id);
    if (card.ordered) db.prepare(`UPDATE super_cards SET plan_state = 'running' WHERE id = ?`).run(card.id);
    card.requests.forEach((req, i) => {
      if (req.status !== 'proposed') return;
      if (!card.ordered) transitionRequest(db, req.id, ['proposed'], 'open', { decidedAt: now });
      else if (i === 0) transitionRequest(db, req.id, ['proposed'], 'open', { decidedAt: now, releasedAt: now });
      else transitionRequest(db, req.id, ['proposed'], 'waiting', { decidedAt: now });
    });
  })();
  const dispatched: string[] = [];
  const queued: string[] = [];
  for (const req of card.ordered ? card.requests.slice(0, 1) : card.requests) {
    if (req.status !== 'proposed') continue;
    const result = await deps.dispatchWorkRequest(db, req.id, now);
    if (result === 'queued') queued.push(req.id);
    else if (result === 'dispatched') dispatched.push(req.id);
  }
  recordDecision(db, card.superId, 'approved', card.id, {});
  deps.poke?.({ cardIds: [card.id], requestIds: card.requests.map((r) => r.id) });
  return { card: getCard(db, card.id)!, dispatched, queued };
}

export function rejectCard(db: Database, cardId: string, now: number): SuperCardDto {
  const card = getCard(db, cardId);
  if (!card || card.status !== 'proposed') throw new SuperError('card_not_pending');
  if (!setCardStatus(db, cardId, 'rejected', now)) throw new SuperError('card_not_pending');
  for (const req of card.requests) {
    if (req.status === 'proposed') transitionRequest(db, req.id, ['proposed'], 'rejected', { decidedAt: now });
  }
  recordDecision(db, card.superId, 'rejected', card.id, {});
  return getCard(db, cardId)!;
}
