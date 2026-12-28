import type { Database } from 'better-sqlite3';
import {
  DISMISSABLE_NEEDS_YOU_KINDS,
  NEEDS_YOU_ORDER,
  PAUSE_REASON_TEXT,
  type AgentStatus,
  type NeedsYouItem,
  type NeedsYouKind,
  type PauseReason,
} from '@tierwyn/shared';
import { listSupers } from '../repositories/super.js';
import { getGlobalTasksSettings } from '../repositories/settings.js';
import { SUPERSEDED_TIMER_ERROR } from '../repositories/conversationTimers.js';
import { SPAWN_REQUEST_TTL_MS } from '../repositories/spawnRequests.js';
import { redactAll } from '../secrets/redactAll.js';

export { NEEDS_YOU_ORDER, DISMISSABLE_NEEDS_YOU_KINDS };

export interface NeedsYouProbe {
  /** Non-aborted sessions whose lastStatus is not terminal. */
  inFlight(): { sessionId: string; conversationId: string; lastStatus?: AgentStatus }[];
  /** The usage watcher is armed or probing this chat. */
  usagePending(conversationId: string): boolean;
}

export const EMPTY_NEEDS_YOU_PROBE: NeedsYouProbe = {
  inFlight: () => [],
  usagePending: () => false,
};

const DETAIL_MAX = 200;
const ERRORED_WINDOW_MS = 7 * 24 * 3_600_000;
const ERRORED_CHILD_WINDOW_MS = 24 * 3_600_000;
const ERRORED_OUTCOMES = ['failed', 'degenerate', 'stalled'] as const;

export function isDismissableNeedsYouKind(kind: string): kind is NeedsYouKind {
  return (DISMISSABLE_NEEDS_YOU_KINDS as readonly string[]).includes(kind);
}

export function isNeedsYouKind(kind: string): kind is NeedsYouKind {
  return (NEEDS_YOU_ORDER as readonly string[]).includes(kind);
}

export function dismissNeedsYouItem(db: Database, kind: NeedsYouKind, refId: string, now: number): void {
  db.prepare(
    `INSERT INTO needs_you_dismissals (kind, ref_id, dismissed_at)
     VALUES (?, ?, ?)
     ON CONFLICT(kind, ref_id) DO UPDATE SET dismissed_at = excluded.dismissed_at`,
  ).run(kind, refId, now);
}

function filterDismissed(db: Database, items: NeedsYouItem[]): NeedsYouItem[] {
  if (items.length === 0) return items;
  const stmt = db.prepare(
    `SELECT dismissed_at FROM needs_you_dismissals WHERE kind = ? AND ref_id = ?`,
  );
  return items.filter((item) => {
    const row = stmt.get(item.kind, item.refId) as { dismissed_at: number } | undefined;
    if (!row) return true;
    return item.since > row.dismissed_at;
  });
}

function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function cleanDetail(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  return truncate(redactAll(trimmed), DETAIL_MAX);
}

function placeholders(n: number): string {
  return Array.from({ length: n }, () => '?').join(',');
}

function p4Items(db: Database, superId: string, superName: string): NeedsYouItem[] {
  const items: NeedsYouItem[] = [];
  const cards = db.prepare(
    `SELECT c.id, c.conversation_id, c.created_at,
            (SELECT r.project_id FROM super_work_requests r WHERE r.card_id = c.id ORDER BY r.step_index LIMIT 1) AS project_id,
            (SELECT r.goal FROM super_work_requests r WHERE r.card_id = c.id ORDER BY r.step_index LIMIT 1) AS goal,
            (SELECT r.profile_id FROM super_work_requests r WHERE r.card_id = c.id ORDER BY r.step_index LIMIT 1) AS profile_id,
            (SELECT r.rationale FROM super_work_requests r WHERE r.card_id = c.id ORDER BY r.step_index LIMIT 1) AS rationale
       FROM super_cards c WHERE c.super_id = ? AND c.status = 'proposed'`,
  ).all(superId) as {
    id: string; conversation_id: string; created_at: number; project_id: string | null; goal: string | null;
    profile_id: string | null; rationale: string | null;
  }[];
  for (const c of cards) {
    const cardDetail = [c.profile_id, c.rationale?.trim()].filter(Boolean).join(' · ');
    items.push({
      kind: 'pending_card',
      refId: c.id,
      projectId: c.project_id,
      projectName: null,
      conversationId: c.conversation_id,
      superId,
      superName,
      title: c.goal ?? 'Card awaiting approval',
      since: c.created_at,
      action: 'Approve or reject card',
      detail: cleanDetail(cardDetail),
    });
  }
  const paused = db.prepare(
    `SELECT c.id, c.conversation_id, c.created_at, c.pause_reason, r.project_id, r.goal, r.settled_at
       FROM super_cards c
       JOIN super_work_requests r ON r.card_id = c.id AND r.step_index = (
         SELECT MAX(x.step_index) FROM super_work_requests x
          WHERE x.card_id = c.id AND x.status IN ('open','stuck','settled'))
      WHERE c.super_id = ? AND c.plan_state = 'paused'`,
  ).all(superId) as {
    id: string; conversation_id: string; created_at: number; pause_reason: PauseReason;
    project_id: string; goal: string; settled_at: number | null;
  }[];
  for (const c of paused) {
    items.push({
      kind: 'paused_plan',
      refId: c.id,
      projectId: c.project_id,
      projectName: null,
      conversationId: c.conversation_id,
      superId,
      superName,
      title: c.goal,
      since: c.settled_at ?? c.created_at,
      action: 'Resume or stop plan',
      detail: PAUSE_REASON_TEXT[c.pause_reason],
    });
  }
  const stuck = db.prepare(
    `SELECT id, project_id, requesting_conversation_id, goal,
            COALESCE(dispatched_at, released_at, decided_at) AS decided_at, created_at
       FROM super_work_requests WHERE super_id = ? AND status = 'stuck'`,
  ).all(superId) as {
    id: string; project_id: string; requesting_conversation_id: string; goal: string;
    decided_at: number | null; created_at: number;
  }[];
  for (const r of stuck) {
    items.push({
      kind: 'stuck_request',
      refId: r.id,
      projectId: r.project_id,
      projectName: null,
      conversationId: r.requesting_conversation_id,
      superId,
      superName,
      title: r.goal,
      since: r.decided_at ?? r.created_at,
      action: 'Unblock or dismiss request',
      detail: 'Stuck: no progress',
    });
  }
  const stored = db.prepare(
    `SELECT id, project_id, requesting_conversation_id, goal, settled_at, created_at, result_summary
       FROM super_work_requests
      WHERE super_id = ? AND status = 'settled' AND notified_at IS NULL AND acked_at IS NULL
        AND released_at IS NULL`,
  ).all(superId) as {
    id: string; project_id: string; requesting_conversation_id: string; goal: string;
    settled_at: number | null; created_at: number; result_summary: string | null;
  }[];
  for (const r of stored) {
    items.push({
      kind: 'settled_while_disabled',
      refId: r.id,
      projectId: r.project_id,
      projectName: null,
      conversationId: r.requesting_conversation_id,
      superId,
      superName,
      title: r.goal,
      since: r.settled_at ?? r.created_at,
      action: 'Deliver or dismiss result',
      detail: r.result_summary?.trim()
        ? cleanDetail(`Finished while Coordinator was disabled: ${r.result_summary.trim()}`)
        : 'Finished while Coordinator was disabled',
    });
  }
  return items;
}

function waitingInteractions(
  db: Database,
  inFlight: { sessionId: string; conversationId: string; lastStatus?: AgentStatus }[],
  now: number,
): NeedsYouItem[] {
  if (inFlight.length === 0) return [];
  const sessionIdsJson = JSON.stringify(inFlight.map((s) => s.sessionId));
  const rows = db.prepare(
    `SELECT e.session_id AS sessionId, e.ts, e.payload,
            c.id AS conversationId, c.title, c.project_id AS projectId
       FROM json_each(?) j
       JOIN events e ON e.session_id = j.value AND e.type = 'interaction_request'
       JOIN sessions s ON s.id = e.session_id
       JOIN conversations c ON c.id = s.conversation_id
      WHERE COALESCE(c.archived, 0) = 0
        AND COALESCE(c.kind, 'chat') = 'chat'
        AND NOT EXISTS (SELECT 1 FROM btw_queries b WHERE b.child_conv_id = c.id)
        AND NOT EXISTS (
          SELECT 1 FROM events r
           WHERE r.session_id = e.session_id AND r.type = 'interaction_resolved'
             AND json_valid(r.payload) AND json_valid(e.payload)
             AND json_extract(r.payload, '$.requestId') = json_extract(e.payload, '$.requestId')
             AND (r.ts > e.ts OR (r.ts = e.ts AND r.seq > e.seq)))
      ORDER BY e.ts ASC, e.seq ASC`,
  ).all(sessionIdsJson) as Array<{
    sessionId: string; ts: number; payload: string;
    conversationId: string; title: string; projectId: string;
  }>;

  const items: NeedsYouItem[] = [];
  const seenSessions = new Set<string>();
  for (const row of rows) {
    let requestId = '';
    let kind = '';
    let prompt = '';
    try {
      const payload = JSON.parse(row.payload) as {
        requestId?: unknown; kind?: unknown; prompt?: unknown; questions?: unknown;
      };
      requestId = typeof payload.requestId === 'string' ? payload.requestId : '';
      kind = typeof payload.kind === 'string' ? payload.kind : '';
      prompt = typeof payload.prompt === 'string' ? payload.prompt.trim() : '';
      if (!prompt && Array.isArray(payload.questions)) {
        const q0 = (payload.questions[0] as { prompt?: unknown } | undefined)?.prompt;
        if (typeof q0 === 'string') prompt = q0.trim();
        if (prompt && payload.questions.length > 1) prompt += ` (+${payload.questions.length - 1} more)`;
      }
    } catch {
      continue;
    }
    if (!requestId) continue;
    seenSessions.add(row.sessionId);
    items.push({
      kind: 'waiting_interaction',
      refId: requestId,
      projectId: row.projectId,
      projectName: null,
      conversationId: row.conversationId,
      superId: null,
      superName: null,
      title: row.title,
      since: row.ts,
      action: kind === 'question' ? 'Answer question' : 'Allow or deny',
      detail: cleanDetail(prompt),
    });
  }

  // Fallback for in-flight sessions reporting lastStatus === 'waiting' with no open interaction_request row.
  const convStmt = db.prepare(
    `SELECT c.id, c.title, c.project_id AS projectId
       FROM conversations c
      WHERE c.id = ?
        AND COALESCE(c.archived, 0) = 0
        AND COALESCE(c.kind, 'chat') = 'chat'
        AND NOT EXISTS (SELECT 1 FROM btw_queries b WHERE b.child_conv_id = c.id)`,
  );
  const statusTsStmt = db.prepare(
    `SELECT ts FROM events WHERE session_id = ? AND type = 'status' ORDER BY ts DESC, seq DESC LIMIT 1`,
  );
  const sessionCreatedStmt = db.prepare(
    `SELECT created_at AS createdAt FROM sessions WHERE id = ?`,
  );
  for (const s of inFlight) {
    if (s.lastStatus !== 'waiting' || seenSessions.has(s.sessionId)) continue;
    const conv = convStmt.get(s.conversationId) as { id: string; title: string; projectId: string } | undefined;
    if (!conv) continue;
    const st = statusTsStmt.get(s.sessionId) as { ts: number } | undefined;
    const sess = st ? undefined : (sessionCreatedStmt.get(s.sessionId) as { createdAt: number } | undefined);
    items.push({
      kind: 'waiting_interaction',
      refId: s.sessionId,
      projectId: conv.projectId,
      projectName: null,
      conversationId: conv.id,
      superId: null,
      superName: null,
      title: conv.title,
      since: st?.ts ?? sess?.createdAt ?? now,
      action: 'Open chat',
      detail: null,
    });
  }

  return items;
}

function spawnApprovals(db: Database, now: number): NeedsYouItem[] {
  const cutoff = now - SPAWN_REQUEST_TTL_MS;
  const rows = db.prepare(
    `SELECT sr.id, sr.parent_conversation_id AS conversationId, sr.role, sr.profile_id AS profileId,
            sr.prompt, sr.created_at AS createdAt, c.title, c.project_id AS projectId
       FROM spawn_requests sr
       JOIN conversations c ON c.id = sr.parent_conversation_id
      WHERE sr.status = 'pending'
        AND sr.created_at >= ?
        AND COALESCE(c.archived, 0) = 0
        AND COALESCE(c.kind, 'chat') = 'chat'
      ORDER BY sr.created_at ASC`,
  ).all(cutoff) as Array<{
    id: string; conversationId: string; role: string | null; profileId: string | null;
    prompt: string; createdAt: number; title: string; projectId: string;
  }>;
  return rows.map((r) => {
    const detail = [r.role || r.profileId, r.prompt.trim()].filter(Boolean).join(' · ');
    return {
      kind: 'spawn_approval',
      refId: r.id,
      projectId: r.projectId,
      projectName: null,
      conversationId: r.conversationId,
      superId: null,
      superName: null,
      title: r.title,
      since: r.createdAt,
      action: 'Review spawn',
      detail: cleanDetail(detail),
    };
  });
}

function failedSchedules(db: Database, now: number): { items: NeedsYouItem[]; suppressedConvSince: Map<string, number> } {
  const cutoff = now - ERRORED_WINDOW_MS;
  const rows = db.prepare(
    `SELECT j.id, j.name, j.project_id AS projectId, r.conversation_id AS conversationId,
            r.status, r.error, COALESCE(r.finished_at, r.fired_at) AS since
       FROM schedule_jobs j
       JOIN schedule_runs r ON r.id = (
         SELECT x.id FROM schedule_runs x
          WHERE x.job_id = j.id AND x.status IN ('succeeded', 'failed', 'timed_out')
          ORDER BY x.fired_at DESC LIMIT 1)
      WHERE j.archived = 0
        AND r.status IN ('failed', 'timed_out')
        AND r.fired_at > ?`,
  ).all(cutoff) as Array<{
    id: string; name: string; projectId: string; conversationId: string | null;
    status: string; error: string | null; since: number;
  }>;
  const suppressedConvSince = new Map<string, number>();
  const items: NeedsYouItem[] = rows.map((r) => {
    if (r.conversationId) {
      const prev = suppressedConvSince.get(r.conversationId);
      if (prev === undefined || r.since > prev) suppressedConvSince.set(r.conversationId, r.since);
    }
    const fallback = r.status === 'timed_out' ? 'Scheduled run timed out' : 'Scheduled run failed';
    return {
      kind: 'failed_schedule',
      refId: r.id,
      projectId: r.projectId,
      projectName: null,
      conversationId: r.conversationId,
      superId: null,
      superName: null,
      title: r.name,
      since: r.since,
      action: 'Open job',
      detail: cleanDetail(r.error) ?? fallback,
    };
  });
  return { items, suppressedConvSince };
}

function extractStoppedDetail(type: string, payloadRaw: string, errorPayloadRaw: string | null): string {
  if (type === 'message') {
    try {
      const p = JSON.parse(payloadRaw) as { chunk?: unknown };
      if (typeof p.chunk === 'string' && p.chunk.trim()) {
        return cleanDetail(p.chunk) ?? 'Usage limit reached';
      }
    } catch { /* ignore malformed */ }
    return 'Usage limit reached';
  }
  try {
    const p = JSON.parse(payloadRaw) as { message?: unknown };
    if (typeof p.message === 'string' && p.message.trim()) {
      return cleanDetail(p.message) ?? 'The agent stopped with an error';
    }
  } catch { /* ignore malformed */ }
  if (errorPayloadRaw) {
    try {
      const e = JSON.parse(errorPayloadRaw) as { message?: unknown };
      if (typeof e.message === 'string' && e.message.trim()) {
        return cleanDetail(e.message) ?? 'The agent stopped with an error';
      }
    } catch { /* ignore malformed */ }
  }
  return 'The agent stopped with an error';
}

function stoppedChatsAndChildren(
  db: Database,
  now: number,
  inFlightConvIds: Set<string>,
  probe: NeedsYouProbe,
  suppressedConvSince: Map<string, number>,
): { items: NeedsYouItem[]; coveredConvIds: Set<string> } {
  const cutoff = now - ERRORED_WINDOW_MS;
  const childCutoff = now - ERRORED_CHILD_WINDOW_MS;

  const activityAfterStmt = db.prepare(
    `SELECT 1 AS ok FROM sessions s JOIN events x ON x.session_id = s.id
      WHERE s.conversation_id = ? AND x.ts > ? AND x.type IN ('prompt', 'steer')
      LIMIT 1`,
  );
  const activeScheduleSuppressed = new Set<string>();
  for (const [convId, schedSince] of suppressedConvSince) {
    if (!activityAfterStmt.get(convId, schedSince)) {
      activeScheduleSuppressed.add(convId);
    }
  }

  const hasNonOperatorTimerStmt = db.prepare(
    `SELECT 1 AS ok FROM conversation_timers
      WHERE conversation_id = ? AND cancelled_at IS NULL AND fired_at IS NULL AND origin <> 'operator'
      LIMIT 1`,
  );
  const edgeByChildStmt = db.prepare(
    `SELECT parent_conversation_id AS parentId FROM spawn_edges WHERE child_conversation_id = ? LIMIT 1`,
  );
  const newestHandoffStmt = db.prepare(
    `SELECT id, created_at AS createdAt FROM handoffs
      WHERE conversation_id = ?
      ORDER BY created_at DESC, rowid DESC LIMIT 1`,
  );
  const sessionCreatedStmt = db.prepare(
    `SELECT created_at AS createdAt FROM sessions WHERE id = ?`,
  );
  const priorDoneInSessionStmt = db.prepare(
    `SELECT 1 AS ok FROM events
      WHERE session_id = ? AND type = 'status'
        AND json_valid(payload) AND json_extract(payload, '$.status') = 'done'
        AND ts < ?
      LIMIT 1`,
  );

  const stoppedRows = db.prepare(
    `SELECT c.id AS conversationId, c.title, c.project_id AS projectId,
            e.session_id AS sessionId, e.type, e.ts, e.payload,
            (SELECT x.payload FROM events x
              WHERE x.session_id = e.session_id AND x.type = 'error' AND x.ts <= e.ts
              ORDER BY x.ts DESC, x.seq DESC LIMIT 1) AS errorPayload
       FROM conversations c
       JOIN events e ON e.id = (
         SELECT x.id FROM sessions s JOIN events x ON x.session_id = s.id
          WHERE s.conversation_id = c.id
            AND x.ts > MAX(COALESCE(c.last_viewed_at, 0), @cutoff)
            AND ( x.type IN ('prompt', 'steer')
               OR (x.type = 'status' AND json_valid(x.payload) AND json_extract(x.payload, '$.status') IN ('done', 'error'))
               OR (x.type = 'message' AND json_valid(x.payload)
                   AND json_extract(x.payload, '$.spawnMarker.kind') = 'usage_limit'
                   AND json_extract(x.payload, '$.spawnMarker.usageLimit.outcome') IN ('manual', 'gave_up')))
          ORDER BY x.ts DESC, x.seq DESC LIMIT 1)
      WHERE c.updated_at > @cutoff
        AND COALESCE(c.archived, 0) = 0
        AND COALESCE(c.kind, 'chat') = 'chat'
        AND NOT EXISTS (SELECT 1 FROM btw_queries b WHERE b.child_conv_id = c.id)
        AND (e.type = 'message' OR (e.type = 'status' AND json_valid(e.payload) AND json_extract(e.payload, '$.status') = 'error'))`,
  ).all({ cutoff }) as Array<{
    conversationId: string; title: string; projectId: string;
    sessionId: string; type: string; ts: number; payload: string; errorPayload: string | null;
  }>;

  const byConv = new Map<string, NeedsYouItem>();

  for (const r of stoppedRows) {
    if (activeScheduleSuppressed.has(r.conversationId)) continue;
    if (inFlightConvIds.has(r.conversationId)) continue;
    if (probe.usagePending(r.conversationId)) continue;
    if (hasNonOperatorTimerStmt.get(r.conversationId)) continue;

    const detail = extractStoppedDetail(r.type, r.payload, r.errorPayload);
    const edge = edgeByChildStmt.get(r.conversationId) as { parentId: string } | undefined;

    if (edge) {
      if (r.ts < childCutoff) continue;
      if (inFlightConvIds.has(edge.parentId)) continue;
    }

    // Check if this is an errored first turn after a handoff.
    const newestHandoff = newestHandoffStmt.get(r.conversationId) as { id: string; createdAt: number } | undefined;
    const sess = newestHandoff
      ? (sessionCreatedStmt.get(r.sessionId) as { createdAt: number } | undefined)
      : undefined;
    const isFailedHandoffTurn = Boolean(
      newestHandoff &&
      sess &&
      newestHandoff.createdAt >= sess.createdAt &&
      !priorDoneInSessionStmt.get(r.sessionId, r.ts),
    );

    if (isFailedHandoffTurn && newestHandoff) {
      byConv.set(r.conversationId, {
        kind: 'failed_handoff',
        refId: newestHandoff.id,
        projectId: r.projectId,
        projectName: null,
        conversationId: r.conversationId,
        superId: null,
        superName: null,
        title: r.title,
        since: r.ts,
        action: 'Review handoff',
        detail,
      });
    } else if (edge) {
      byConv.set(r.conversationId, {
        kind: 'errored_child',
        refId: r.conversationId,
        projectId: r.projectId,
        projectName: null,
        conversationId: r.conversationId,
        superId: null,
        superName: null,
        title: r.title,
        since: r.ts,
        action: 'Review error',
        detail,
      });
    } else {
      byConv.set(r.conversationId, {
        kind: 'errored_session',
        refId: r.conversationId,
        projectId: r.projectId,
        projectName: null,
        conversationId: r.conversationId,
        superId: null,
        superName: null,
        title: r.title,
        since: r.ts,
        action: 'Review error',
        detail,
      });
    }
  }

  // Children by edge outcome (catches degenerate and stalled which may not have status: error).
  const recoveredStmt = db.prepare(
    `SELECT 1 AS ok FROM sessions s JOIN events x ON x.session_id = s.id
      WHERE s.conversation_id = ? AND x.ts > ?
        AND (x.type IN ('prompt', 'steer')
          OR (x.type = 'status' AND json_valid(x.payload)
              AND json_extract(x.payload, '$.status') = 'done'
              AND COALESCE(json_extract(x.payload, '$.cause'), '') <> 'operator_interrupt'))
      LIMIT 1`,
  );
  const edgeRows = db.prepare(
    `SELECT e.child_conversation_id AS childId, e.parent_conversation_id AS parentId,
            e.resolved_at AS resolvedAt, e.outcome,
            c.project_id AS projectId, c.title
       FROM spawn_edges e
       JOIN conversations c ON c.id = e.child_conversation_id
      WHERE e.outcome IN (${placeholders(ERRORED_OUTCOMES.length)})
        AND e.resolved_at IS NOT NULL
        AND e.resolved_at >= ?
        AND e.resolved_at > COALESCE(c.last_viewed_at, 0)
        AND COALESCE(c.archived, 0) = 0
        AND COALESCE(c.kind, 'chat') = 'chat'
        AND NOT EXISTS (SELECT 1 FROM btw_queries b WHERE b.child_conv_id = c.id)`,
  ).all(...ERRORED_OUTCOMES, childCutoff) as Array<{
    childId: string; parentId: string; resolvedAt: number; outcome: string;
    projectId: string; title: string;
  }>;

  for (const r of edgeRows) {
    if (activeScheduleSuppressed.has(r.childId)) continue;
    if (inFlightConvIds.has(r.childId)) continue;
    if (inFlightConvIds.has(r.parentId)) continue;
    if (probe.usagePending(r.childId)) continue;
    if (hasNonOperatorTimerStmt.get(r.childId)) continue;
    if (recoveredStmt.get(r.childId, r.resolvedAt)) continue;

    const existing = byConv.get(r.childId);
    // failed_handoff has higher precedence than errored_child.
    if (existing?.kind === 'failed_handoff') continue;
    if (existing) {
      // Keep the real error detail from status:error / error event; only raise since.
      if (r.resolvedAt > existing.since) existing.since = r.resolvedAt;
    } else {
      byConv.set(r.childId, {
        kind: 'errored_child',
        refId: r.childId,
        projectId: r.projectId,
        projectName: null,
        conversationId: r.childId,
        superId: null,
        superName: null,
        title: r.title,
        since: r.resolvedAt,
        action: 'Review error',
        detail: `Delegate ${r.outcome}`,
      });
    }
  }

  const coveredConvIds = new Set<string>([...activeScheduleSuppressed, ...byConv.keys()]);
  return { items: [...byConv.values()], coveredConvIds };
}

function failedHandoffSummaries(
  db: Database,
  now: number,
  coveredConvIds: Set<string>,
): NeedsYouItem[] {
  const cutoff = now - ERRORED_WINDOW_MS;
  const rows = db.prepare(
    `SELECT h.id, h.resolved_mode AS resolvedMode, h.error, h.created_at AS createdAt,
            c.id AS conversationId, c.title, c.project_id AS projectId
       FROM handoffs h
       JOIN conversations c ON c.id = h.conversation_id
      WHERE h.error IS NOT NULL
        AND h.created_at > MAX(COALESCE(c.last_viewed_at, 0), @cutoff)
        AND COALESCE(c.archived, 0) = 0
        AND COALESCE(c.kind, 'chat') = 'chat'
        AND NOT EXISTS (SELECT 1 FROM btw_queries b WHERE b.child_conv_id = c.id)
        AND h.rowid = (SELECT x.rowid FROM handoffs x WHERE x.conversation_id = h.conversation_id
                        ORDER BY x.created_at DESC, x.rowid DESC LIMIT 1)`,
  ).all({ cutoff }) as Array<{
    id: string; resolvedMode: string; error: string; createdAt: number;
    conversationId: string; title: string; projectId: string;
  }>;

  const items: NeedsYouItem[] = [];
  for (const r of rows) {
    if (coveredConvIds.has(r.conversationId)) continue;
    const prefix = r.resolvedMode === 'fresh'
      ? 'Summary failed; started without earlier context'
      : 'Summary failed; continued from the transcript';
    items.push({
      kind: 'failed_handoff',
      refId: r.id,
      projectId: r.projectId,
      projectName: null,
      conversationId: r.conversationId,
      superId: null,
      superName: null,
      title: r.title,
      since: r.createdAt,
      action: 'Review handoff',
      detail: cleanDetail(`${prefix}: ${r.error}`),
    });
  }
  return items;
}

function failedTimers(db: Database, now: number, coveredConvIds: Set<string>): NeedsYouItem[] {
  const cutoff = now - ERRORED_WINDOW_MS;
  const rows = db.prepare(
    `SELECT t.id, t.error, t.fired_at AS firedAt, t.origin,
            c.id AS conversationId, c.title, c.project_id AS projectId
       FROM conversation_timers t
       JOIN conversations c ON c.id = t.conversation_id
      WHERE t.error IS NOT NULL
        AND t.error <> @superseded
        AND t.cancelled_at IS NULL
        AND t.fired_at > MAX(COALESCE(c.last_viewed_at, 0), @cutoff)
        AND COALESCE(c.archived, 0) = 0
        AND COALESCE(c.kind, 'chat') = 'chat'
        AND NOT EXISTS (SELECT 1 FROM btw_queries b WHERE b.child_conv_id = c.id)`,
  ).all({ superseded: SUPERSEDED_TIMER_ERROR, cutoff }) as Array<{
    id: string; error: string; firedAt: number; origin: string;
    conversationId: string; title: string; projectId: string;
  }>;
  return rows
    .filter((r) => !(r.origin === 'auto-resume' && coveredConvIds.has(r.conversationId)))
    .map((r) => ({
      kind: 'failed_timer',
      refId: r.id,
      projectId: r.projectId,
      projectName: null,
      conversationId: r.conversationId,
      superId: null,
      superName: null,
      title: r.title,
      since: r.firedAt,
      action: 'Review failed timer',
      detail: cleanDetail(r.error),
    }));
}

function staleTasks(db: Database, now: number): NeedsYouItem[] {
  const settings = getGlobalTasksSettings(db);
  if (!settings.enabled || settings.staleAfterHours <= 0) return [];
  const staleCutoff = now - settings.staleAfterHours * 3_600_000;
  const rows = db.prepare(
    `SELECT id, title, project_id AS projectId, conversation_id AS conversationId, updated_at AS updatedAt
       FROM global_tasks
      WHERE status = 'in_progress' AND hidden_at IS NULL AND updated_at < ?`,
  ).all(staleCutoff) as Array<{
    id: string; title: string; projectId: string | null; conversationId: string | null; updatedAt: number;
  }>;
  return rows.map((r) => ({
    kind: 'stale_task',
    refId: r.id,
    projectId: r.projectId,
    projectName: null,
    conversationId: r.conversationId,
    superId: null,
    superName: null,
    title: r.title,
    since: r.updatedAt,
    action: 'Update or close task',
    detail: `No update for ${Math.floor((now - r.updatedAt) / 3_600_000)}h`,
  }));
}

export function computeNeedsYou(
  db: Database,
  now: number,
  probe: NeedsYouProbe = EMPTY_NEEDS_YOU_PROBE,
): NeedsYouItem[] {
  const inFlight = probe.inFlight();
  const inFlightConvIds = new Set(inFlight.map((s) => s.conversationId));
  const supers = listSupers(db);

  const items: NeedsYouItem[] = [];
  for (const s of supers) {
    if (!s.enabled) continue;
    items.push(...p4Items(db, s.id, s.name));
  }

  items.push(...waitingInteractions(db, inFlight, now));
  items.push(...spawnApprovals(db, now));

  const schedules = failedSchedules(db, now);
  items.push(...schedules.items);

  const stopped = stoppedChatsAndChildren(db, now, inFlightConvIds, probe, schedules.suppressedConvSince);
  items.push(...stopped.items);
  items.push(...failedHandoffSummaries(db, now, stopped.coveredConvIds));
  items.push(...failedTimers(db, now, stopped.coveredConvIds));
  items.push(...staleTasks(db, now));

  // Populate projectName and Coordinator ownership (superId/superName) once.
  const projectNames = new Map<string, string>();
  for (const p of db.prepare(`SELECT id, name FROM projects`).all() as { id: string; name: string }[]) {
    projectNames.set(p.id, p.name);
  }
  const superByProjectId = new Map<string, { id: string; name: string }>();
  for (const s of supers) {
    if (s.projectId) superByProjectId.set(s.projectId, { id: s.id, name: s.name });
  }
  for (const item of items) {
    if (item.projectId) {
      item.projectName = projectNames.get(item.projectId) ?? null;
      if (!item.superId) {
        const owner = superByProjectId.get(item.projectId);
        if (owner) {
          item.superId = owner.id;
          item.superName = owner.name;
        }
      }
    }
  }

  const visible = filterDismissed(db, items);
  visible.sort((a, b) => {
    const d = NEEDS_YOU_ORDER.indexOf(a.kind) - NEEDS_YOU_ORDER.indexOf(b.kind);
    return d !== 0 ? d : a.since - b.since;
  });
  return visible;
}

export function needsYouForSuper(items: readonly NeedsYouItem[], superId: string): number {
  let n = 0;
  for (const item of items) {
    if (item.superId === superId) n++;
  }
  return n;
}
