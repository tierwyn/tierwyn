import { randomUUID } from 'crypto';
import type { Database } from 'better-sqlite3';
import type {
  PauseReason,
  PlanState,
  StepOutcome,
  SuperCardDto,
  SuperPointer,
  WorkRequestDraft,
  WorkRequestDto,
  WorkRequestOrigin,
  WorkRequestStatus,
} from '@tierwyn/shared';
import { redactAll } from '../secrets/redactAll.js';
import { SuperError } from '../super/errors.js';

export type {
  SuperCardDto,
  SuperPointer,
  WorkRequestDraft,
  WorkRequestDto,
  WorkRequestOrigin,
  WorkRequestStatus,
};

interface CardRow {
  id: string;
  super_id: string;
  conversation_id: string;
  origin: WorkRequestOrigin;
  status: SuperCardDto['status'];
  expires_at: number;
  created_at: number;
  decided_at: number | null;
  ordered: number;
  shared_notes: string;
  revision: number;
  plan_state: PlanState | null;
  pause_reason: PauseReason | null;
  auto_approved: number;
  hold_reason: string | null;
}

interface RequestRow {
  id: string;
  super_id: string;
  requesting_conversation_id: string;
  card_id: string;
  project_id: string;
  mode: 'new' | 'existing';
  target_conversation_id: string | null;
  goal: string;
  intent_quote: string;
  origin: WorkRequestOrigin;
  pointers: string;
  template_name: string | null;
  profile_id: string;
  designation: string | null;
  delegation: number;
  rationale: string;
  status: WorkRequestStatus;
  operator_stepped_in: number;
  result_summary: string | null;
  created_at: number;
  decided_at: number | null;
  dispatched_at: number | null;
  settled_at: number | null;
  stuck_notified_at: number | null;
  notified_at: number | null;
  acked_at: number | null;
  step_index: number;
  done_when: string;
  notes: string;
  pause_after: number;
  released_at: number | null;
  attempt: number;
  outcome: StepOutcome | null;
  outcome_by: WorkRequestDto['outcomeBy'];
  reported_outcome: WorkRequestDto['reportedOutcome'];
  reported_summary: string | null;
  outcome_reported_at: number | null;
}

function parsePointers(raw: string): SuperPointer[] {
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? (v as SuperPointer[]) : [];
  } catch {
    return [];
  }
}

function toRequest(r: RequestRow): WorkRequestDto {
  const dto: WorkRequestDto = {
    id: r.id,
    superId: r.super_id,
    cardId: r.card_id,
    requestingConversationId: r.requesting_conversation_id,
    origin: r.origin,
    status: r.status,
    operatorSteppedIn: r.operator_stepped_in === 1,
    resultSummary: r.result_summary,
    createdAt: r.created_at,
    decidedAt: r.decided_at,
    dispatchedAt: r.dispatched_at,
    settledAt: r.settled_at,
    notifiedAt: r.notified_at,
    projectId: r.project_id,
    mode: r.mode,
    goal: r.goal,
    intentQuote: r.intent_quote,
    pointers: parsePointers(r.pointers),
    profileId: r.profile_id,
    delegation: r.delegation === 1,
    rationale: r.rationale,
    stepIndex: r.step_index,
    doneWhen: r.done_when,
    notes: r.notes,
    pauseAfter: r.pause_after === 1,
    releasedAt: r.released_at,
    attempt: r.attempt,
    outcome: r.outcome,
    outcomeBy: r.outcome_by,
    reportedOutcome: r.reported_outcome,
    reportedSummary: r.reported_summary,
    outcomeReportedAt: r.outcome_reported_at,
  };
  if (r.target_conversation_id) dto.targetConversationId = r.target_conversation_id;
  if (r.template_name) dto.templateName = r.template_name;
  if (r.designation) dto.designation = r.designation;
  return dto;
}

function toCard(row: CardRow, requests: WorkRequestDto[]): SuperCardDto {
  return {
    id: row.id,
    superId: row.super_id,
    conversationId: row.conversation_id,
    origin: row.origin,
    status: row.status,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    ordered: row.ordered === 1,
    sharedNotes: row.shared_notes,
    revision: row.revision,
    planState: row.plan_state,
    pauseReason: row.pause_reason,
    autoApproved: row.auto_approved === 1,
    holdReason: row.hold_reason,
    requests,
  };
}

function requestsForCard(db: Database, cardId: string): WorkRequestDto[] {
  const rows = db.prepare(
    'SELECT * FROM super_work_requests WHERE card_id = ? ORDER BY step_index ASC, rowid ASC',
  ).all(cardId) as RequestRow[];
  return rows.map(toRequest);
}

export function createCard(
  db: Database,
  i: {
    superId: string;
    conversationId: string;
    origin: WorkRequestOrigin;
    ttlMs: number;
    drafts: WorkRequestDraft[];
    ordered?: boolean;
    sharedNotes?: string;
    holdReason?: string | null;
  },
): SuperCardDto {
  const now = Date.now();
  const cardId = randomUUID();
  const tx = db.transaction(() => {
    db.prepare(
      `INSERT INTO super_cards (id, super_id, conversation_id, origin, status, expires_at, created_at, ordered, shared_notes, hold_reason)
       VALUES (?, ?, ?, ?, 'proposed', ?, ?, ?, ?, ?)`,
    ).run(cardId, i.superId, i.conversationId, i.origin, now + i.ttlMs, now,
      i.ordered ? 1 : 0, redactAll(i.sharedNotes ?? ''), i.holdReason ?? null);
    const insertReq = db.prepare(
      `INSERT INTO super_work_requests (
         id, super_id, requesting_conversation_id, card_id, project_id, mode,
         target_conversation_id, goal, intent_quote, origin, pointers, template_name,
         profile_id, designation, delegation, rationale, status, created_at,
         step_index, done_when, notes, pause_after
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'proposed', ?, ?, ?, ?, ?)`,
    );
    for (const [step, d] of i.drafts.entries()) {
      insertReq.run(
        randomUUID(),
        i.superId,
        i.conversationId,
        cardId,
        d.projectId,
        d.mode,
        d.mode === 'existing' ? d.targetConversationId ?? null : null,
        redactAll(d.goal),
        redactAll(d.intentQuote),
        i.origin,
        JSON.stringify(d.pointers ?? []),
        d.templateName ?? null,
        d.profileId,
        d.designation ?? null,
        d.delegation ? 1 : 0,
        redactAll(d.rationale),
        now,
        step,
        redactAll(d.doneWhen ?? ''),
        redactAll(d.notes ?? ''),
        d.pauseAfter ? 1 : 0,
      );
    }
  });
  tx();
  return getCard(db, cardId)!;
}

export function getCard(db: Database, id: string): SuperCardDto | undefined {
  const row = db.prepare('SELECT * FROM super_cards WHERE id = ?').get(id) as CardRow | undefined;
  if (!row) return undefined;
  return toCard(row, requestsForCard(db, id));
}

export function listCards(
  db: Database,
  superId: string,
  f?: { status?: SuperCardDto['status']; conversationId?: string },
): SuperCardDto[] {
  let sql = 'SELECT * FROM super_cards WHERE super_id = ?';
  const params: unknown[] = [superId];
  if (f?.status) {
    sql += ' AND status = ?';
    params.push(f.status);
  }
  if (f?.conversationId) {
    sql += ' AND conversation_id = ?';
    params.push(f.conversationId);
  }
  sql += ' ORDER BY created_at ASC';
  const rows = db.prepare(sql).all(...params) as CardRow[];
  return rows.map((row) => toCard(row, requestsForCard(db, row.id)));
}

export function setCardStatus(
  db: Database,
  id: string,
  status: SuperCardDto['status'],
  at: number,
): boolean {
  const r = db.prepare(
    `UPDATE super_cards SET status = ?, decided_at = ? WHERE id = ? AND status = 'proposed'`,
  ).run(status, at, id);
  return r.changes > 0;
}

export function getRequest(db: Database, id: string): WorkRequestDto | undefined {
  const row = db.prepare('SELECT * FROM super_work_requests WHERE id = ?').get(id) as RequestRow | undefined;
  return row ? toRequest(row) : undefined;
}

export function listRequests(
  db: Database,
  superId: string,
  f?: { status?: WorkRequestStatus[]; projectId?: string },
): WorkRequestDto[] {
  let sql = 'SELECT * FROM super_work_requests WHERE super_id = ?';
  const params: unknown[] = [superId];
  if (f?.status?.length) {
    sql += ` AND status IN (${f.status.map(() => '?').join(',')})`;
    params.push(...f.status);
  }
  if (f?.projectId) {
    sql += ' AND project_id = ?';
    params.push(f.projectId);
  }
  sql += ' ORDER BY created_at ASC';
  return (db.prepare(sql).all(...params) as RequestRow[]).map(toRequest);
}

export function updateRequestDraft(
  db: Database,
  id: string,
  patch: Partial<WorkRequestDraft>,
): WorkRequestDto {
  const existing = getRequest(db, id);
  if (!existing) throw new SuperError('not_found');
  if (existing.status !== 'proposed' && existing.status !== 'waiting') throw new SuperError('not_pending');
  const next: WorkRequestDraft = {
    projectId: patch.projectId ?? existing.projectId,
    mode: patch.mode ?? existing.mode,
    targetConversationId: (patch.mode ?? existing.mode) === 'new'
      ? undefined
      : patch.targetConversationId ?? existing.targetConversationId,
    goal: patch.goal ?? existing.goal,
    intentQuote: patch.intentQuote ?? existing.intentQuote,
    pointers: patch.pointers ?? existing.pointers,
    templateName: patch.templateName !== undefined ? patch.templateName : existing.templateName,
    profileId: patch.profileId ?? existing.profileId,
    designation: patch.designation !== undefined ? patch.designation : existing.designation,
    delegation: patch.delegation ?? existing.delegation,
    rationale: patch.rationale ?? existing.rationale,
    doneWhen: patch.doneWhen ?? existing.doneWhen,
    notes: patch.notes ?? existing.notes,
    pauseAfter: patch.pauseAfter ?? existing.pauseAfter,
  };
  db.prepare(
    `UPDATE super_work_requests SET
       project_id = ?, mode = ?, target_conversation_id = ?, goal = ?, intent_quote = ?,
       pointers = ?, template_name = ?, profile_id = ?, designation = ?, delegation = ?, rationale = ?,
       done_when = ?, notes = ?, pause_after = ?
     WHERE id = ? AND status IN ('proposed','waiting')`,
  ).run(
    next.projectId,
    next.mode,
    next.targetConversationId ?? null,
    redactAll(next.goal),
    next.intentQuote,
    JSON.stringify(next.pointers ?? []),
    next.templateName ?? null,
    next.profileId,
    next.designation ?? null,
    next.delegation ? 1 : 0,
    redactAll(next.rationale),
    redactAll(next.doneWhen ?? ''),
    redactAll(next.notes ?? ''),
    next.pauseAfter ? 1 : 0,
    id,
  );
  bumpRevision(db, existing.cardId);
  return getRequest(db, id)!;
}

export function bumpRevision(db: Database, cardId: string): void {
  db.prepare('UPDATE super_cards SET revision = revision + 1 WHERE id = ?').run(cardId);
}

/** Operator edit of a proposed card: shared notes, and plan step order or removal. */
export function editProposedCard(
  db: Database,
  card: SuperCardDto,
  i: { sharedNotes?: string; requestIds?: string[] },
): SuperCardDto {
  db.transaction(() => {
    if (i.sharedNotes !== undefined) {
      db.prepare('UPDATE super_cards SET shared_notes = ? WHERE id = ?').run(redactAll(i.sharedNotes), card.id);
    }
    if (i.requestIds) {
      for (const r of card.requests) {
        if (!i.requestIds.includes(r.id)) db.prepare('DELETE FROM super_work_requests WHERE id = ?').run(r.id);
      }
      i.requestIds.forEach((id, step) => {
        db.prepare('UPDATE super_work_requests SET step_index = ? WHERE id = ?').run(step, id);
      });
      // Removing down to one step turns the plan into an ordinary card.
      if (i.requestIds.length < 2) db.prepare('UPDATE super_cards SET ordered = 0 WHERE id = ?').run(card.id);
    }
    bumpRevision(db, card.id);
  })();
  return getCard(db, card.id)!;
}

export type RequestTransitionPatch = Partial<{
  decidedAt: number;
  dispatchedAt: number;
  settledAt: number;
  resultSummary: string;
  notifiedAt: number;
  stuckNotifiedAt: number;
  ackedAt: number;
  targetConversationId: string;
  releasedAt: number;
  outcome: StepOutcome;
  outcomeBy: 'agent' | 'server' | 'operator';
}>;

export function transitionRequest(
  db: Database,
  id: string,
  from: WorkRequestStatus[],
  to: WorkRequestStatus,
  patch?: RequestTransitionPatch,
): boolean {
  if (from.length === 0) return false;
  const sets = ['status = ?'];
  const vals: unknown[] = [to];
  if (patch) {
    if (patch.decidedAt !== undefined) {
      sets.push('decided_at = ?');
      vals.push(patch.decidedAt);
    }
    if (patch.dispatchedAt !== undefined) {
      sets.push('dispatched_at = ?');
      vals.push(patch.dispatchedAt);
    }
    if (patch.settledAt !== undefined) {
      sets.push('settled_at = ?');
      vals.push(patch.settledAt);
    }
    if (patch.resultSummary !== undefined) {
      sets.push('result_summary = ?');
      vals.push(patch.resultSummary);
    }
    if (patch.notifiedAt !== undefined) {
      sets.push('notified_at = ?');
      vals.push(patch.notifiedAt);
    }
    if (patch.stuckNotifiedAt !== undefined) {
      sets.push('stuck_notified_at = ?');
      vals.push(patch.stuckNotifiedAt);
    }
    if (patch.ackedAt !== undefined) {
      sets.push('acked_at = ?');
      vals.push(patch.ackedAt);
    }
    if (patch.releasedAt !== undefined) {
      sets.push('released_at = ?');
      vals.push(patch.releasedAt);
    }
    if (patch.outcome !== undefined) {
      sets.push('outcome = ?');
      vals.push(patch.outcome);
    }
    if (patch.outcomeBy !== undefined) {
      sets.push('outcome_by = ?');
      vals.push(patch.outcomeBy);
    }
    if (patch.targetConversationId !== undefined) {
      sets.push('target_conversation_id = ?');
      vals.push(patch.targetConversationId);
    }
  }
  const placeholders = from.map(() => '?').join(',');
  const r = db.prepare(
    `UPDATE super_work_requests SET ${sets.join(', ')} WHERE id = ? AND status IN (${placeholders})`,
  ).run(...vals, id, ...from);
  return r.changes > 0;
}

/** Stamp dispatch only if still open and unclaimed. Second writer no-ops. */
export function stampDispatched(
  db: Database,
  id: string,
  now: number,
  targetConversationId: string,
): boolean {
  const r = db.prepare(
    `UPDATE super_work_requests
     SET dispatched_at = ?, target_conversation_id = ?
     WHERE id = ? AND dispatched_at IS NULL
       AND (status = 'open' OR (status = 'stuck' AND released_at IS NOT NULL))`,
  ).run(now, targetConversationId, id);
  return r.changes > 0;
}

export function markSteppedIn(db: Database, conversationIds: string[]): string[] {
  if (conversationIds.length === 0) return [];
  const placeholders = conversationIds.map(() => '?').join(',');
  const rows = db.prepare(
    `SELECT id FROM super_work_requests
     WHERE status IN ('open','stuck') AND target_conversation_id IN (${placeholders})`,
  ).all(...conversationIds) as { id: string }[];
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  db.prepare(
    `UPDATE super_work_requests SET operator_stepped_in = 1 WHERE id IN (${ids.map(() => '?').join(',')})`,
  ).run(...ids);
  return ids;
}

export type SuperDecisionKind =
  | 'proposed' | 'approved' | 'rejected' | 'edited' | 'expired' | 'limit_hit' | 'settled' | 'stuck' | 'dispatched'
  | 'paused' | 'continued' | 'retried' | 'stopped' | 'accepted';

export interface SuperDecisionRow {
  id: string;
  superId: string;
  kind: SuperDecisionKind;
  refId: string | null;
  detail: string;
  ts: number;
}

export function recordDecision(
  db: Database,
  superId: string,
  kind: SuperDecisionKind,
  refId: string | null,
  detail: object,
): void {
  db.prepare(
    'INSERT INTO super_decisions (id, super_id, kind, ref_id, detail, ts) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(randomUUID(), superId, kind, refId, JSON.stringify(detail), Date.now());
}

export function listRecentDecisions(
  db: Database,
  superId: string,
  limit: number,
): SuperDecisionRow[] {
  const rows = db.prepare(
    'SELECT id, super_id, kind, ref_id, detail, ts FROM super_decisions WHERE super_id = ? ORDER BY ts DESC, rowid DESC LIMIT ?',
  ).all(superId, limit) as {
    id: string;
    super_id: string;
    kind: SuperDecisionRow['kind'];
    ref_id: string | null;
    detail: string;
    ts: number;
  }[];
  return rows.map((r) => ({
    id: r.id,
    superId: r.super_id,
    kind: r.kind,
    refId: r.ref_id,
    detail: r.detail,
    ts: r.ts,
  }));
}

export function countSelfProposedSince(
  db: Database,
  superId: string,
  sinceMs: number,
  excludeCardId?: string,
): number {
  const row = excludeCardId
    ? db.prepare(
        `SELECT COUNT(*) AS n FROM super_cards
         WHERE super_id = ? AND origin = 'super_proposed' AND created_at >= ? AND id != ?`,
      ).get(superId, sinceMs, excludeCardId) as { n: number }
    : db.prepare(
        `SELECT COUNT(*) AS n FROM super_cards
         WHERE super_id = ? AND origin = 'super_proposed' AND created_at >= ?`,
      ).get(superId, sinceMs) as { n: number };
  return row.n;
}
