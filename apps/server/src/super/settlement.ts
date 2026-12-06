import type { Database } from 'better-sqlite3';
import type { SuperUpdatedFrame, WorkRequestDto } from '@tierwyn/shared';
import type { SessionManager } from '../sessionManager.js';
import { catalogue } from '../catalogue.js';
import { listDescendants, getConversation } from '../repositories/conversations.js';
import { listPendingTimers } from '../repositories/conversationTimers.js';
import { lastSessionForConversation } from '../repositories/sessions.js';
import { listEventsForSession } from '../repositories/events.js';
import { getEdgeByChild } from '../repositories/spawnEdges.js';
import { listPendingForConversation } from '../repositories/spawnRequests.js';
import { getSuper, listSupers } from '../repositories/super.js';
import { getProject } from '../repositories/projects.js';
import {
  getRequest,
  listRequests,
  markSteppedIn,
  recordDecision,
  transitionRequest,
} from '../repositories/superRequests.js';
import { sweepExpiredCards } from './cards.js';
import { superWakeAllowed } from './lifecycle.js';
import { dispatchWorkRequest, type SuperDispatchDeps } from './dispatch.js';
import { proseFromEvents, frameSubagentProse } from '../spawn/prose.js';
import { redactAll } from '../secrets/redactAll.js';

export interface SettleProbe {
  isLive(conversationId: string): boolean;
  hasPendingSteerWork(conversationId: string): boolean;
}

export const SETTLE_DEBOUNCE_MS = 5_000;
export const RECONCILE_INTERVAL_MS = 60_000;
export const SPAWN_GRACE_MS = 120_000;

export interface SuperDeliverDeps {
  sessionManager: Pick<SessionManager, 'messageDescendant' | 'handlePrompt' | 'inFlightSessionForConversation' | 'steerSession' | 'recordSpawnMarker'>;
  poke(changed?: SuperUpdatedFrame['changed']): void;
}

function busy(probe: SettleProbe, conversationId: string): boolean {
  return probe.isLive(conversationId) || probe.hasPendingSteerWork(conversationId);
}

function descendantsAfter(db: Database, rootId: string, decidedAt: number) {
  return listDescendants(db, rootId).filter((c) => c.createdAt >= decidedAt);
}

export function isSettled(
  db: Database,
  req: WorkRequestDto,
  probe: SettleProbe,
  now: number,
): boolean {
  if (req.dispatchedAt == null || !req.targetConversationId) return false;
  const root = req.targetConversationId;
  if (busy(probe, root)) return false;
  const decidedAt = req.decidedAt ?? 0;
  const descendants = descendantsAfter(db, root, decidedAt);
  for (const d of descendants) {
    if (busy(probe, d.id)) return false;
    const edge = getEdgeByChild(db, d.id);
    if (edge?.status === 'open' && edge.createdAt > now - SPAWN_GRACE_MS) return false;
  }
  const ids = [root, ...descendants.map((d) => d.id)];
  for (const id of ids) {
    if (listPendingTimers(db, id).length > 0) return false;
    if (listPendingForConversation(db, id).length > 0) return false;
  }
  return true;
}

function ancestorOrSelfIds(db: Database, conversationId: string): string[] {
  const ids = [conversationId];
  let cur = getConversation(db, conversationId);
  while (cur?.parentConversationId) {
    ids.push(cur.parentConversationId);
    cur = getConversation(db, cur.parentConversationId);
  }
  return ids;
}

export function superStepIn(db: Database, conversationId: string): string[] {
  return markSteppedIn(db, ancestorOrSelfIds(db, conversationId));
}

function claimColumn(db: Database, id: string, column: 'notified_at' | 'stuck_notified_at', now: number): boolean {
  return db.prepare(
    `UPDATE super_work_requests SET ${column} = ? WHERE id = ? AND ${column} IS NULL`,
  ).run(now, id).changes === 1;
}

function unclaimColumn(db: Database, id: string, column: 'notified_at' | 'stuck_notified_at'): void {
  db.prepare(`UPDATE super_work_requests SET ${column} = NULL WHERE id = ?`).run(id);
}

function resultSummaryFor(db: Database, rootId: string): string {
  const last = lastSessionForConversation(db, rootId);
  const events = last ? listEventsForSession(db, last.id) : [];
  return redactAll(proseFromEvents(events, { lastTurnOnly: true })).slice(-4000);
}

function notifyBody(db: Database, req: WorkRequestDto, kind: 'settled' | 'stuck'): string {
  const projectName = getProject(db, req.projectId)?.name ?? 'project';
  const header = `Work request ${req.id} ${kind} in ${projectName}. operatorSteppedIn=${req.operatorSteppedIn}.`;
  const root = req.targetConversationId ?? req.requestingConversationId;
  const framed = frameSubagentProse(req.resultSummary ?? '', {
    role: 'work request',
    childConversationId: root,
  });
  return `${header}\n${framed}`;
}

export async function deliverSuperNotify(
  db: Database,
  deps: SuperDeliverDeps,
  req: WorkRequestDto,
  kind: 'settled' | 'stuck',
): Promise<'delivered' | 'stored'> {
  const superAgent = getSuper(db, req.superId);
  if (!superAgent || !superWakeAllowed(db, superAgent)) return 'stored';
  const col = kind === 'stuck' ? 'stuck_notified_at' : 'notified_at';
  const now = Date.now();
  const fresh = getRequest(db, req.id) ?? req;
  const targetId = fresh.requestingConversationId;
  const live = deps.sessionManager.inFlightSessionForConversation(targetId);
  if (!live) {
    const conv = getConversation(db, targetId);
    const last = lastSessionForConversation(db, targetId);
    if (!conv || !last?.agentId || !last.agentModelId) return 'stored';
  }
  if (!claimColumn(db, req.id, col, now)) return 'stored';
  const text = notifyBody(db, getRequest(db, req.id) ?? fresh, kind);
  const subagent = {
    role: 'work request',
    childConversationId: fresh.targetConversationId ?? targetId,
    replyTo: targetId,
  };
  try {
    if (live) {
      await deps.sessionManager.steerSession(live.id, text, undefined, {
        source: 'subagent_notify',
        subagent,
      });
    } else {
      const conv = getConversation(db, targetId)!;
      const last = lastSessionForConversation(db, targetId)!;
      const profile = catalogue.getProfile(last.agentModelId!);
      await deps.sessionManager.handlePrompt({
        projectId: conv.projectId,
        conversationId: targetId,
        agent: last.agentId!, // guarded above
        model: profile?.model ?? last.agentModelId!,
        profileId: last.agentModelId!,
        text,
        source: 'subagent_notify',
        subagent,
      });
    }
    deps.poke({ requestIds: [fresh.id] });
    return 'delivered';
  } catch {
    unclaimColumn(db, req.id, col);
    return 'stored';
  }
}

export class SuperSettlementTracker {
  private reconciling = false;
  private debounceTimer: ReturnType<typeof setTimeout> | undefined;
  private intervalTimer: ReturnType<typeof setInterval> | undefined;
  private readonly debounceMs: number;
  private readonly intervalMs: number;
  private readonly now: () => number;

  constructor(
    private readonly deps: {
      getDb(): Database;
      probe: SettleProbe;
      dispatch: SuperDispatchDeps;
      deliver: SuperDeliverDeps;
      now?: () => number;
      debounceMs?: number;
      intervalMs?: number;
    },
  ) {
    this.debounceMs = deps.debounceMs ?? SETTLE_DEBOUNCE_MS;
    this.intervalMs = deps.intervalMs ?? RECONCILE_INTERVAL_MS;
    this.now = deps.now ?? (() => Date.now());
  }

  noteActivity(_conversationId?: string): void {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    if (this.debounceMs <= 0) {
      void this.reconcile();
      return;
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      void this.reconcile();
    }, this.debounceMs);
  }

  start(): void {
    void this.reconcile();
    this.intervalTimer = setInterval(() => void this.reconcile(), this.intervalMs);
  }

  stop(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = undefined;
    }
  }

  async reconcile(): Promise<void> {
    if (this.reconciling) return;
    this.reconciling = true;
    try {
      await this.run();
    } finally {
      this.reconciling = false;
    }
  }

  private async run(): Promise<void> {
    const db = this.deps.getDb();
    const now = this.now();
    sweepExpiredCards(db, now);

    for (const superAgent of listSupers(db)) {
      for (const req of listRequests(db, superAgent.id, { status: ['open'] })) {
        if (req.dispatchedAt == null) {
          await dispatchWorkRequest(db, this.deps.dispatch, req.id, now);
        }
      }

      for (const req of listRequests(db, superAgent.id, { status: ['open', 'stuck'] })) {
        const fresh = getRequest(db, req.id);
        if (!fresh || (fresh.status !== 'open' && fresh.status !== 'stuck')) continue;
        if (!isSettled(db, fresh, this.deps.probe, now)) continue;
        const summary = fresh.targetConversationId
          ? resultSummaryFor(db, fresh.targetConversationId)
          : '';
        if (!transitionRequest(db, fresh.id, [fresh.status], 'settled', {
          settledAt: now,
          resultSummary: summary,
        })) continue;
        recordDecision(db, superAgent.id, 'settled', fresh.id, {});
        const settled = getRequest(db, fresh.id)!;
        const childTitle = settled.targetConversationId
          ? getConversation(db, settled.targetConversationId)?.title
          : undefined;
        this.deps.deliver.sessionManager.recordSpawnMarker(settled.requestingConversationId, {
          kind: 'result',
          childConversationId: settled.targetConversationId ?? '',
          childTitle,
          role: 'work request',
          text: `◀ work request settled: ${settled.goal.slice(0, 80)}`
            + (summary ? `\n${summary.slice(-600)}` : ' (no output)'),
        });
        try {
          await deliverSuperNotify(db, this.deps.deliver, settled, 'settled');
        } catch { /* per-request: never abort the reconcile loop */ }
        this.deps.deliver.poke({ requestIds: [fresh.id] });
      }

      const hours = superAgent.settings.stuckTimeoutHours;
      if (hours > 0) {
        const cutoff = hours * 3_600_000;
        for (const req of listRequests(db, superAgent.id, { status: ['open'] })) {
          if (req.decidedAt == null || now - req.decidedAt <= cutoff) continue;
          if (!transitionRequest(db, req.id, ['open'], 'stuck', {})) continue;
          recordDecision(db, superAgent.id, 'stuck', req.id, {});
          this.deps.deliver.sessionManager.recordSpawnMarker(req.requestingConversationId, {
            kind: 'stalled',
            childConversationId: req.targetConversationId ?? '',
            childTitle: req.targetConversationId
              ? getConversation(db, req.targetConversationId)?.title
              : undefined,
            role: 'work request',
            text: `⚠ work request stuck: ${req.goal.slice(0, 80)}`,
          });
          this.deps.deliver.poke({ requestIds: [req.id] });
        }
        for (const req of listRequests(db, superAgent.id, { status: ['stuck'] })) {
          const row = db.prepare(
            'SELECT stuck_notified_at AS t FROM super_work_requests WHERE id = ?',
          ).get(req.id) as { t: number | null } | undefined;
          if (row?.t != null) continue;
          try {
            await deliverSuperNotify(db, this.deps.deliver, req, 'stuck');
          } catch { /* per-request: never abort the reconcile loop */ }
        }
      }
    }
  }
}
