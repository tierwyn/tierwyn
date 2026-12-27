import type { Database } from 'better-sqlite3';
import {
  DISMISSABLE_NEEDS_YOU_KINDS,
  isTaskStale,
  NEEDS_YOU_ORDER,
  PAUSE_REASON_TEXT,
  type PauseReason,
  type NeedsYouDto,
  type NeedsYouItem,
  type NeedsYouKind,
  type ServerFrame,
  type SuperUpdatedFrame,
} from '@tierwyn/shared';
import { grantedProjects } from './access.js';
import { getSuper, listSupers } from '../repositories/super.js';
import { getGlobalTasksSettings } from '../repositories/settings.js';
import { listGlobalTaskDtos } from '../repositories/globalTasks.js';

export { NEEDS_YOU_ORDER, DISMISSABLE_NEEDS_YOU_KINDS };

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

const DETAIL_MAX = 200;

function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

const ERRORED_WINDOW_MS = 24 * 3_600_000;
const DEFAULT_DEBOUNCE_MS = 2000;
const ERRORED_OUTCOMES = ['failed', 'degenerate', 'stalled'] as const;

const SUPER_POKE_TYPES = new Set([
  'session_ended',
  'conversation_updated',
  'global_task_updated',
  'timers_changed',
  'spawn_request_updated',
]);

export function shouldPokeSuper(payload: object): boolean {
  const type = (payload as { type?: string }).type;
  return !!type && SUPER_POKE_TYPES.has(type);
}

function emptyCounts(): Record<NeedsYouKind, number> {
  return {
    pending_card: 0,
    paused_plan: 0,
    stuck_request: 0,
    waiting_interaction: 0,
    errored_child: 0,
    stale_task: 0,
    settled_while_disabled: 0,
  };
}

function emptyDto(superId: string): NeedsYouDto {
  return { superId, items: [], counts: emptyCounts() };
}

function tableExists(db: Database, name: string): boolean {
  const r = db.prepare(
    `SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?`,
  ).get(name) as { ok: number } | undefined;
  return !!r;
}

function placeholders(n: number): string {
  return Array.from({ length: n }, () => '?').join(',');
}

function waitingInteractions(
  db: Database,
  projectIds: string[],
  isLiveSession: (sessionId: string) => boolean,
): NeedsYouItem[] {
  if (!projectIds.length) return [];
  const rows = db.prepare(
    `SELECT e.session_id AS sessionId, e.ts, e.seq, e.payload,
            s.conversation_id AS conversationId, c.project_id AS projectId, c.title
       FROM events e
       JOIN sessions s ON s.id = e.session_id
       JOIN conversations c ON c.id = s.conversation_id
      WHERE e.type = 'interaction_request'
        AND c.project_id IN (${placeholders(projectIds.length)})
      ORDER BY e.ts ASC, e.seq ASC`,
  ).all(...projectIds) as Array<{
    sessionId: string; ts: number; seq: number; payload: string;
    conversationId: string; projectId: string; title: string;
  }>;

  const resolvedStmt = db.prepare(
    `SELECT 1 AS ok FROM events
      WHERE session_id = ? AND type = 'interaction_resolved'
        AND json_extract(payload, '$.requestId') = ?
        AND (ts > ? OR (ts = ? AND seq > ?))
      LIMIT 1`,
  );

  const items: NeedsYouItem[] = [];
  for (const row of rows) {
    if (!isLiveSession(row.sessionId)) continue;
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
      // Multi-question requests may leave the umbrella prompt empty: show the first question.
      if (!prompt && Array.isArray(payload.questions)) {
        const q0 = (payload.questions[0] as { prompt?: unknown } | undefined)?.prompt;
        if (typeof q0 === 'string') prompt = q0.trim();
        if (prompt && payload.questions.length > 1) prompt += ` (+${payload.questions.length - 1} more)`;
      }
    } catch {
      continue;
    }
    if (!requestId) continue;
    const resolved = resolvedStmt.get(row.sessionId, requestId, row.ts, row.ts, row.seq) as { ok: number } | undefined;
    if (resolved) continue;
    items.push({
      kind: 'waiting_interaction',
      refId: requestId,
      projectId: row.projectId,
      conversationId: row.conversationId,
      title: row.title,
      since: row.ts,
      action: kind === 'question' ? 'Answer question' : 'Allow or deny',
      detail: prompt ? truncate(prompt, DETAIL_MAX) : null,
    });
  }
  return items;
}

function erroredChildren(db: Database, projectIds: string[], now: number): NeedsYouItem[] {
  if (!projectIds.length) return [];
  const since = now - ERRORED_WINDOW_MS;
  return (db.prepare(
    `SELECT e.child_conversation_id AS childId, e.resolved_at AS resolvedAt, e.outcome,
            c.project_id AS projectId, c.title
       FROM spawn_edges e
       JOIN conversations c ON c.id = e.child_conversation_id
      WHERE e.outcome IN (${placeholders(ERRORED_OUTCOMES.length)})
        AND e.resolved_at IS NOT NULL
        AND e.resolved_at >= ?
        AND c.project_id IN (${placeholders(projectIds.length)})`,
  ).all(...ERRORED_OUTCOMES, since, ...projectIds) as Array<{
    childId: string; resolvedAt: number; outcome: string; projectId: string; title: string;
  }>).map((r) => ({
    kind: 'errored_child' as const,
    refId: r.childId,
    projectId: r.projectId,
    conversationId: r.childId,
    title: r.title,
    since: r.resolvedAt,
    action: 'Review error',
    detail: `Child ${r.outcome}`,
  }));
}

function staleTasks(db: Database, projectIds: string[], now: number): NeedsYouItem[] {
  if (!projectIds.length) return [];
  const staleHours = getGlobalTasksSettings(db).staleAfterHours;
  const items: NeedsYouItem[] = [];
  for (const projectId of projectIds) {
    const { tasks } = listGlobalTaskDtos(db, {
      view: 'in_progress',
      projectId,
      isLive: () => false,
    });
    for (const t of tasks) {
      if (!isTaskStale(t, now, staleHours)) continue;
      items.push({
        kind: 'stale_task',
        refId: t.id,
        projectId: t.projectId,
        conversationId: t.conversationId ?? null,
        title: t.title,
        since: t.updatedAt,
        action: 'Update or close task',
        detail: `No update for ${Math.floor((now - t.updatedAt) / 3_600_000)}h`,
      });
    }
  }
  return items;
}

function p4Items(db: Database, superId: string, _now: number): NeedsYouItem[] {
  if (!tableExists(db, 'super_cards')) return [];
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
      conversationId: c.conversation_id,
      title: c.goal ?? 'Card awaiting approval',
      since: c.created_at,
      action: 'Approve or reject card',
      detail: cardDetail ? truncate(cardDetail, DETAIL_MAX) : null,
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
      conversationId: c.conversation_id,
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
  ).all(superId) as { id: string; project_id: string; requesting_conversation_id: string; goal: string; decided_at: number | null; created_at: number }[];
  for (const r of stuck) {
    items.push({
      kind: 'stuck_request',
      refId: r.id,
      projectId: r.project_id,
      conversationId: r.requesting_conversation_id,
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
      conversationId: r.requesting_conversation_id,
      title: r.goal,
      since: r.settled_at ?? r.created_at,
      action: 'Deliver or dismiss result',
      detail: r.result_summary?.trim()
        ? truncate(`Finished while Coordinator was disabled: ${r.result_summary.trim()}`, DETAIL_MAX)
        : 'Finished while Coordinator was disabled',
    });
  }
  return items;
}

export function computeNeedsYou(
  db: Database,
  superId: string,
  now: number,
  isLiveSession: (sessionId: string) => boolean,
): NeedsYouDto {
  const row = getSuper(db, superId);
  if (!row) return emptyDto(superId);
  const grantedIds = grantedProjects(db, superId, 'observe').map((g) => g.project.id);
  const waitScope = row.projectId && !grantedIds.includes(row.projectId)
    ? [...grantedIds, row.projectId]
    : grantedIds.length ? grantedIds : row.projectId ? [row.projectId] : [];

  const items: NeedsYouItem[] = filterDismissed(db, [
    ...p4Items(db, superId, now),
    ...waitingInteractions(db, waitScope, isLiveSession),
    ...erroredChildren(db, grantedIds, now),
    ...staleTasks(db, grantedIds, now),
  ]);
  items.sort((a, b) => {
    const d = NEEDS_YOU_ORDER.indexOf(a.kind) - NEEDS_YOU_ORDER.indexOf(b.kind);
    return d !== 0 ? d : a.since - b.since;
  });
  const counts = emptyCounts();
  for (const item of items) counts[item.kind]++;
  return { superId, items, counts };
}

function mergeChanged(
  a: SuperUpdatedFrame['changed'] | undefined,
  b: SuperUpdatedFrame['changed'] | undefined,
): SuperUpdatedFrame['changed'] | undefined {
  if (!a && !b) return undefined;
  const cardIds = [...new Set([...(a?.cardIds ?? []), ...(b?.cardIds ?? [])])];
  const requestIds = [...new Set([...(a?.requestIds ?? []), ...(b?.requestIds ?? [])])];
  const out: NonNullable<SuperUpdatedFrame['changed']> = {};
  if (cardIds.length) out.cardIds = cardIds;
  if (requestIds.length) out.requestIds = requestIds;
  return Object.keys(out).length ? out : undefined;
}

export function createSuperUpdateScheduler(i: {
  getDb(): Database;
  broadcastAll(f: ServerFrame): void;
  debounceMs?: number;
  isLiveSession?: (sessionId: string) => boolean;
}): { poke(changed?: SuperUpdatedFrame['changed']): void; stop(): void } {
  const debounceMs = i.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const isLiveSession = i.isLiveSession ?? (() => false);
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pendingChanged: SuperUpdatedFrame['changed'] | undefined;
  const lastKeys = new Map<string, string>();

  function flush(): void {
    timer = null;
    const changed = pendingChanged;
    pendingChanged = undefined;
    const db = i.getDb();
    const supers = listSupers(db);
    const activeIds = new Set(supers.map((s) => s.id));
    for (const k of lastKeys.keys()) {
      if (!activeIds.has(k)) lastKeys.delete(k);
    }
    const now = Date.now();
    for (const row of supers) {
      const dto = computeNeedsYou(db, row.id, now, isLiveSession);
      const key = `${dto.items.length}:${JSON.stringify(changed ?? null)}`;
      // A repeated poke about the same card is a real change (a plan moving on).
      if (!changed && key === lastKeys.get(row.id)) continue;
      lastKeys.set(row.id, key);
      const frame: SuperUpdatedFrame = {
        type: 'super_updated',
        superId: row.id,
        needsYou: dto.items.length,
      };
      if (changed) frame.changed = changed;
      i.broadcastAll(frame);
    }
  }

  return {
    poke(changed) {
      pendingChanged = mergeChanged(pendingChanged, changed);
      if (timer) return;
      timer = setTimeout(flush, debounceMs);
    },
    stop() {
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}
