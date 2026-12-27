/**
 * Coordinator plans: ordered steps, run one at a time. Every state change here is
 * one synchronous transaction; dispatch, markers and pushes follow the commit.
 * Silence is never success: a step is done only on its own agent's current report.
 */
import type { Database } from 'better-sqlite3';
import type { PauseReason, StepOutcome, SuperCardDto, WorkRequestDto } from '@tierwyn/shared';
import { SuperError } from './errors.js';
import { checkRelease, type ValidateDeps, type ValidationFailure } from './validate.js';
import { getSuper } from '../repositories/super.js';
import { lastSessionForConversation } from '../repositories/sessions.js';
import { listEventsForSession } from '../repositories/events.js';
import {
  getCard,
  getRequest,
  listCards,
  recordDecision,
  transitionRequest,
} from '../repositories/superRequests.js';

export type PlanEffect =
  | { kind: 'released'; requestId: string }
  | { kind: 'paused'; reason: PauseReason }
  | { kind: 'finished' }
  | { kind: 'stopped' }
  | { kind: 'none' };

/** Null = the step may start. */
export type ReleaseCheck = (req: WorkRequestDto) => PauseReason | null;

export function pauseReasonFor(f: ValidationFailure): PauseReason {
  switch (f.code) {
    case 'kill_switch': return 'kill_switch';
    case 'super_disabled': return 'disabled';
    case 'not_granted':
    case 'blocked_by_host':
    case 'insufficient_level': return 'access_removed';
    case 'quota_floor': return 'quota';
    default: return 'cannot_start';
  }
}

export function releaseCheck(db: Database, deps: ValidateDeps): ReleaseCheck {
  return (req) => {
    const superAgent = getSuper(db, req.superId);
    if (!superAgent) return 'disabled';
    const fail = checkRelease(db, superAgent, req, deps);
    return fail ? pauseReasonFor(fail) : null;
  };
}

export function stepVerdict(f: {
  /** A prompt reached the step's chat since it was dispatched. */
  prompted: boolean;
  lastTurnError: boolean;
  /** The agent's report, only if newer than the last prompt or steer. */
  report: 'done' | 'blocked' | null;
  nudged: boolean;
  steppedIn: boolean;
}): StepOutcome | 'nudge' {
  if (!f.prompted) return 'unconfirmed';
  if (f.lastTurnError) return 'failed';
  if (f.report) return f.report;
  return !f.nudged && !f.steppedIn ? 'nudge' : 'unconfirmed';
}

export function stepFacts(db: Database, req: WorkRequestDto): Parameters<typeof stepVerdict>[0] {
  const root = req.targetConversationId!;
  const { ts } = db.prepare(
    `SELECT MAX(e.ts) AS ts FROM events e JOIN sessions s ON s.id = e.session_id
      WHERE s.conversation_id = ? AND e.type IN ('prompt','steer')`,
  ).get(root) as { ts: number | null };
  const last = lastSessionForConversation(db, root);
  let turn: string | undefined;
  for (const ev of last ? listEventsForSession(db, last.id) : []) {
    if (ev.type !== 'status') continue;
    const status = (ev.payload as { status?: string }).status;
    if (status === 'done' || status === 'error') turn = status;
  }
  const row = db.prepare('SELECT outcome_nudged_at AS n FROM super_work_requests WHERE id = ?')
    .get(req.id) as { n: number | null };
  return {
    prompted: ts != null && ts >= (req.dispatchedAt ?? 0),
    lastTurnError: turn === 'error',
    report: req.outcomeReportedAt != null && ts != null && req.outcomeReportedAt >= ts
      ? req.reportedOutcome
      : null,
    nudged: row.n != null,
    steppedIn: req.operatorSteppedIn,
  };
}

/** The latest step that has started. */
export function currentStep(card: SuperCardDto): WorkRequestDto | undefined {
  return [...card.requests].reverse()
    .find((r) => r.status === 'open' || r.status === 'stuck' || r.status === 'settled');
}

function pauseNow(db: Database, cardId: string, reason: PauseReason): PlanEffect {
  const r = db.prepare(
    `UPDATE super_cards SET plan_state = 'paused', pause_reason = ?, revision = revision + 1
      WHERE id = ? AND plan_state = 'running'`,
  ).run(reason, cardId);
  if (r.changes === 0) return { kind: 'none' };
  recordDecision(db, getCard(db, cardId)!.superId, 'paused', cardId, { reason });
  return { kind: 'paused', reason };
}

function releaseNext(db: Database, cardId: string, now: number, check: ReleaseCheck): PlanEffect {
  const next = getCard(db, cardId)!.requests.find((r) => r.status === 'waiting');
  if (!next) {
    db.prepare(`UPDATE super_cards SET plan_state = 'done', pause_reason = NULL, revision = revision + 1 WHERE id = ?`)
      .run(cardId);
    return { kind: 'finished' };
  }
  const reason = check(next);
  if (reason) return pauseNow(db, cardId, reason);
  transitionRequest(db, next.id, ['waiting'], 'open', { releasedAt: now });
  return { kind: 'released', requestId: next.id };
}

export function settleStep(
  db: Database,
  requestId: string,
  i: { outcome: StepOutcome; by: 'agent' | 'server'; summary: string; now: number; check: ReleaseCheck },
): PlanEffect {
  return db.transaction((): PlanEffect => {
    const req = getRequest(db, requestId);
    if (!req) return { kind: 'none' };
    if (!transitionRequest(db, requestId, ['open', 'stuck'], 'settled', {
      settledAt: i.now,
      resultSummary: i.summary,
      outcome: i.outcome,
      outcomeBy: i.by,
    })) return { kind: 'none' };
    recordDecision(db, req.superId, 'settled', requestId, { outcome: i.outcome });
    const card = getCard(db, req.cardId)!;
    if (card.planState === 'paused') {
      // Buttons drawn before this result must not act on it: a stale Continue would accept a failure.
      db.prepare('UPDATE super_cards SET revision = revision + 1, pause_reason = ? WHERE id = ?')
        .run(i.outcome === 'done' ? card.pauseReason : i.outcome, card.id);
    }
    if (card.planState !== 'running') return { kind: 'none' };
    if (i.outcome !== 'done') return pauseNow(db, card.id, i.outcome);
    if (req.pauseAfter && card.requests.some((r) => r.status === 'waiting')) {
      return pauseNow(db, card.id, 'check_requested');
    }
    return releaseNext(db, card.id, i.now, i.check);
  })();
}

export function pauseAllPlans(db: Database, superId: string, reason: PauseReason): string[] {
  return listCards(db, superId, { status: 'approved' })
    .filter((c) => c.planState === 'running' && pauseNow(db, c.id, reason).kind === 'paused')
    .map((c) => c.id);
}

export function activePlanCount(db: Database, superId: string): number {
  return (db.prepare(
    `SELECT COUNT(*) AS n FROM super_cards WHERE super_id = ? AND plan_state IN ('running','paused')`,
  ).get(superId) as { n: number }).n;
}

export function resumePlan(
  db: Database,
  cardId: string,
  i: { action: 'continue' | 'retry'; revision: number; now: number; check: ReleaseCheck },
): PlanEffect {
  return db.transaction((): PlanEffect => {
    const card = getCard(db, cardId);
    if (!card?.ordered || card.planState !== 'paused') throw new SuperError('plan_not_paused');
    if (card.revision !== i.revision) throw new SuperError('card_changed');
    const cur = currentStep(card);
    db.prepare(
      `UPDATE super_cards SET plan_state = 'running', pause_reason = NULL, revision = revision + 1 WHERE id = ?`,
    ).run(cardId);
    const mustStart = (req: WorkRequestDto) => {
      const reason = i.check(req);
      if (reason) throw new SuperError(reason); // rolls the resume back
    };

    if (i.action === 'retry') {
      if (cur?.status !== 'settled' || cur.outcome === 'done') throw new SuperError('bad_request', 'nothing to retry');
      mustStart(cur);
      db.prepare(
        `UPDATE super_work_requests SET status = 'open', attempt = attempt + 1, released_at = ?,
           dispatched_at = NULL, settled_at = NULL, result_summary = NULL, outcome = NULL, outcome_by = NULL,
           reported_outcome = NULL, reported_summary = NULL, outcome_reported_at = NULL, outcome_nudged_at = NULL,
           stuck_notified_at = NULL, notified_at = NULL, acked_at = NULL, operator_stepped_in = 0
         WHERE id = ?`,
      ).run(i.now, cur.id);
      // The audit row keeps what the earlier attempt ended with.
      recordDecision(db, card.superId, 'retried', cur.id, {
        attempt: cur.attempt, outcome: cur.outcome, summary: cur.resultSummary,
      });
      return { kind: 'released', requestId: cur.id };
    }

    if (cur && cur.status !== 'settled') {
      if (cur.dispatchedAt == null) mustStart(cur);
      recordDecision(db, card.superId, 'continued', cardId, {});
      return { kind: 'released', requestId: cur.id };
    }
    if (cur && cur.outcome !== 'done') {
      db.prepare(`UPDATE super_work_requests SET outcome = 'done', outcome_by = 'operator' WHERE id = ?`).run(cur.id);
      recordDecision(db, card.superId, 'accepted', cur.id, { was: cur.outcome });
    } else {
      recordDecision(db, card.superId, 'continued', cardId, {});
    }
    return releaseNext(db, cardId, i.now, i.check);
  })();
}

/** Cancels steps that have not started. A running step is left alone. */
export function stopPlan(db: Database, cardId: string, revision: number, now: number): PlanEffect {
  return db.transaction((): PlanEffect => {
    const card = getCard(db, cardId);
    if (!card?.ordered || (card.planState !== 'running' && card.planState !== 'paused')) {
      throw new SuperError('plan_not_active');
    }
    if (card.revision !== revision) throw new SuperError('card_changed');
    db.prepare(
      `UPDATE super_cards SET plan_state = 'stopped', pause_reason = NULL, revision = revision + 1 WHERE id = ?`,
    ).run(cardId);
    for (const r of card.requests) {
      const unstarted = r.status === 'waiting'
        || ((r.status === 'open' || r.status === 'stuck') && r.dispatchedAt == null);
      if (unstarted) transitionRequest(db, r.id, [r.status], 'cancelled', { settledAt: now });
    }
    recordDecision(db, card.superId, 'stopped', cardId, {});
    return { kind: 'stopped' };
  })();
}

/** False = this conversation may not report on this request (the route answers 404). */
export function recordReport(
  db: Database,
  requestId: string,
  conversationId: string,
  i: { outcome: 'done' | 'blocked'; summary: string; now: number },
): boolean {
  const req = getRequest(db, requestId);
  if (!req || req.targetConversationId !== conversationId || req.releasedAt == null) return false;
  const card = getCard(db, req.cardId)!;
  const running = req.status === 'open' || req.status === 'stuck';
  if (!running && !(card.planState === 'paused' && currentStep(card)?.id === req.id)) return false;
  db.prepare(
    `UPDATE super_work_requests SET reported_outcome = ?, reported_summary = ?, outcome_reported_at = ? WHERE id = ?`,
  ).run(i.outcome, i.summary, i.now, requestId);
  // Not a revision bump: a report must not invalidate the operator's buttons.
  return true;
}
