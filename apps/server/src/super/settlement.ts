import type { Database } from 'better-sqlite3';
import {
  PAUSE_REASON_TEXT,
  stepReport,
  type NotificationInput,
  type SuperUpdatedFrame,
  type WorkRequestDto,
} from '@tierwyn/shared';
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
  getCard,
  getRequest,
  listCards,
  listRequests,
  markSteppedIn,
  recordDecision,
  transitionRequest,
} from '../repositories/superRequests.js';
import { sweepExpiredCards } from './cards.js';
import { superWakeAllowed } from './lifecycle.js';
import { dispatchWorkRequest, isDispatching, outcomeUrl, type SuperDispatchDeps } from './dispatch.js';
import {
  pauseAllPlans,
  releaseCheck,
  settleStep,
  stepFacts,
  stepVerdict,
  type PlanEffect,
} from './plan.js';
import { loadQuotaPct, stripHiddenText, type ValidateDeps } from './validate.js';
import type { AgentUsageDeps } from '../routes/agentUsage.js';
import { proseFromEvents, frameSubagentProse } from '../spawn/prose.js';
import { redactAll } from '../secrets/redactAll.js';

export interface SettleProbe {
  isLive(conversationId: string): boolean;
  hasPendingSteerWork(conversationId: string): boolean;
  /** Usage-limit recovery armed or being probed. */
  usagePending?(conversationId: string): boolean;
}

export const SETTLE_DEBOUNCE_MS = 5_000;
export const RECONCILE_INTERVAL_MS = 60_000;
export const SPAWN_GRACE_MS = 120_000;

export interface SuperDeliverDeps {
  sessionManager: Pick<SessionManager, 'messageDescendant' | 'handlePrompt' | 'inFlightSessionForConversation' | 'steerSession' | 'recordSpawnMarker'>;
  poke(changed?: SuperUpdatedFrame['changed']): void;
  notify?: (input: NotificationInput) => void;
}

function busy(probe: SettleProbe, conversationId: string): boolean {
  return probe.isLive(conversationId) || probe.hasPendingSteerWork(conversationId)
    || probe.usagePending?.(conversationId) === true;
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
  if (req.dispatchedAt == null || !req.targetConversationId || isDispatching(req.id)) return false;
  const root = req.targetConversationId;
  if (busy(probe, root)) return false;
  // Plan steps count descendants from their own dispatch, not from plan approval.
  const since = req.releasedAt != null ? req.dispatchedAt : req.decidedAt ?? 0;
  const descendants = descendantsAfter(db, root, since);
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
  return redactAll(stripHiddenText(proseFromEvents(events, { lastTurnOnly: true }))).slice(-4000);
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

function canWake(db: Database, deps: SuperDeliverDeps, targetId: string): boolean {
  if (deps.sessionManager.inFlightSessionForConversation(targetId)) return true;
  const last = lastSessionForConversation(db, targetId);
  return !!getConversation(db, targetId) && !!last?.agentId && !!last.agentModelId;
}

/** Steer the Coordinator if it is live, else prompt it. Call canWake() first. */
async function wake(
  db: Database,
  deps: SuperDeliverDeps,
  targetId: string,
  childId: string,
  text: string,
): Promise<void> {
  const subagent = { role: 'work request', childConversationId: childId, replyTo: targetId };
  const live = deps.sessionManager.inFlightSessionForConversation(targetId);
  if (live) {
    await deps.sessionManager.steerSession(live.id, text, undefined, { source: 'subagent_notify', subagent });
    return;
  }
  const conv = getConversation(db, targetId)!;
  const last = lastSessionForConversation(db, targetId)!;
  const profile = catalogue.getProfile(last.agentModelId!);
  await deps.sessionManager.handlePrompt({
    projectId: conv.projectId,
    conversationId: targetId,
    agent: last.agentId!, // guarded by canWake
    model: profile?.model ?? last.agentModelId!,
    profileId: last.agentModelId!,
    text,
    source: 'subagent_notify',
    subagent,
  });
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
  if (!canWake(db, deps, targetId)) return 'stored';
  if (!claimColumn(db, req.id, col, now)) return 'stored';
  try {
    await wake(db, deps, targetId, fresh.targetConversationId ?? targetId,
      notifyBody(db, getRequest(db, req.id) ?? fresh, kind));
    deps.poke({ requestIds: [fresh.id] });
    return 'delivered';
  } catch {
    unclaimColumn(db, req.id, col);
    return 'stored';
  }
}

/** After a plan pauses or ends: chat marker, one push on pause, and one Coordinator wake. */
export async function announcePlan(
  db: Database,
  deps: SuperDeliverDeps,
  cardId: string,
  effect: PlanEffect,
): Promise<void> {
  if (effect.kind === 'none' || effect.kind === 'released') return;
  const card = getCard(db, cardId);
  if (!card) return;
  const superAgent = getSuper(db, card.superId);
  const what = effect.kind === 'paused'
    ? `paused: ${PAUSE_REASON_TEXT[effect.reason]}`
    : effect.kind;
  deps.sessionManager.recordSpawnMarker(card.conversationId, {
    kind: effect.kind === 'paused' ? 'stalled' : 'result',
    childConversationId: '',
    role: 'work request',
    text: `${effect.kind === 'paused' ? '⚠' : '◀'} plan ${what}`,
  });
  deps.poke({ cardIds: [cardId], requestIds: card.requests.map((r) => r.id) });
  if (!superAgent) return;
  if (effect.kind === 'paused') {
    deps.notify?.({
      category: 'superApproval',
      conversationId: card.conversationId,
      superName: superAgent.name,
      planPaused: PAUSE_REASON_TEXT[effect.reason],
    });
  }
  // ponytail: a wake missed while the Coordinator is disabled is not replayed; the card still shows it.
  if (!superWakeAllowed(db, superAgent) || !canWake(db, deps, card.conversationId)) return;
  const lines = card.requests.map((r, i) =>
    `step ${i + 1}: ${r.status === 'settled' ? r.outcome : r.status} — ${r.goal}`
    + (stepReport(r) ? `\n${stepReport(r)!.slice(-1000)}` : ''));
  const childId = card.requests.find((r) => r.targetConversationId)?.targetConversationId ?? card.conversationId;
  try {
    await wake(db, deps, card.conversationId, childId,
      `Plan ${card.id} ${what}. Only the operator can resume, retry or edit it.\n`
      + frameSubagentProse(redactAll(lines.join('\n')), { role: 'plan', childConversationId: childId }));
  } catch { /* the card and Needs you still show it */ }
}

/** Newest event across a step's chats: any activity changes it. */
function activitySignature(db: Database, req: WorkRequestDto): string {
  const root = req.targetConversationId!;
  const ids = [root, ...descendantsAfter(db, root, req.dispatchedAt ?? 0).map((d) => d.id)];
  const { n } = db.prepare(
    `SELECT MAX(e.rowid) AS n FROM events e JOIN sessions s ON s.id = e.session_id
      WHERE s.conversation_id IN (${ids.map(() => '?').join(',')})`,
  ).get(...ids) as { n: number | null };
  return `${req.attempt}:${req.dispatchedAt}:${n}`;
}

const NUDGE_TEXT = 'Tierwyn needs a result for this step. Do not start new work. Report `done` only if the '
  + '"Done when" condition is met, otherwise `blocked`.';

export class SuperSettlementTracker {
  private reconciling = false;
  private debounceTimer: ReturnType<typeof setTimeout> | undefined;
  private intervalTimer: ReturnType<typeof setInterval> | undefined;
  private readonly debounceMs: number;
  private readonly intervalMs: number;
  private readonly now: () => number;
  private recheckTimer: ReturnType<typeof setTimeout> | undefined;
  /** First settled sighting of a step. In memory: a restart just looks again. */
  private readonly seen = new Map<string, { sig: string; at: number }>();

  constructor(
    private readonly deps: {
      getDb(): Database;
      probe: SettleProbe;
      dispatch: SuperDispatchDeps;
      deliver: SuperDeliverDeps;
      now?: () => number;
      debounceMs?: number;
      intervalMs?: number;
      release?: {
        usage?: AgentUsageDeps;
        remoteHostView?: ValidateDeps['remoteHostView'];
      };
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
    if (this.recheckTimer) {
      clearTimeout(this.recheckTimer);
      this.recheckTimer = undefined;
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

  private scheduleRecheck(): void {
    if (!this.intervalTimer || this.recheckTimer) return;
    this.recheckTimer = setTimeout(() => {
      this.recheckTimer = undefined;
      void this.reconcile();
    }, SETTLE_DEBOUNCE_MS + 100);
  }

  private async releaseDeps(): Promise<ValidateDeps> {
    const profiles = this.deps.dispatch.catalogue;
    return {
      catalogue: profiles,
      remoteHostView: this.deps.release?.remoteHostView,
      now: this.now,
      quotaPct: await loadQuotaPct(this.deps.release?.usage, (id) => profiles.getProfile(id)),
    };
  }

  /** True once the same settled activity has been seen for SETTLE_DEBOUNCE_MS (an interim message is followed by more activity). */
  private stable(db: Database, req: WorkRequestDto, now: number): boolean {
    const sig = activitySignature(db, req);
    const first = this.seen.get(req.id);
    if (first?.sig !== sig) {
      this.seen.set(req.id, { sig, at: now });
      this.scheduleRecheck();
      return false;
    }
    if (now - first.at < SETTLE_DEBOUNCE_MS) {
      this.scheduleRecheck();
      return false;
    }
    this.seen.delete(req.id);
    return true;
  }

  /** A plan step needs two settled sightings, then a verdict. */
  private async judgeStep(db: Database, req: WorkRequestDto, now: number): Promise<void> {
    if (!this.stable(db, req, now)) return;
    let verdict = stepVerdict(stepFacts(db, req));
    if (verdict === 'nudge') {
      if (await this.nudge(db, req, now)) return;
      verdict = 'unconfirmed';
    }
    const check = releaseCheck(db, await this.releaseDeps());
    // Only a current report gives 'done' or 'blocked'; for any other verdict the stored one is stale.
    const reported = verdict === 'done' || verdict === 'blocked' ? req.reportedSummary : null;
    const summary = reported ?? resultSummaryFor(db, req.targetConversationId!);
    const effect = settleStep(db, req.id, {
      outcome: verdict,
      by: req.reportedOutcome === verdict ? 'agent' : 'server',
      summary,
      now,
      check,
    });
    const card = getCard(db, req.cardId)!;
    if (verdict === 'done') {
      this.deps.deliver.sessionManager.recordSpawnMarker(card.conversationId, {
        kind: 'result',
        childConversationId: req.targetConversationId!,
        childTitle: getConversation(db, req.targetConversationId!)?.title,
        role: 'work request',
        text: `◀ step ${card.requests.findIndex((r) => r.id === req.id) + 1} of ${card.requests.length} done: ${req.goal.slice(0, 80)}`,
      });
    }
    this.deps.deliver.poke({ cardIds: [card.id], requestIds: [req.id] });
    if (effect.kind === 'released') {
      await dispatchWorkRequest(db, this.deps.dispatch, effect.requestId, now);
    }
    await announcePlan(db, this.deps.deliver, card.id, effect);
  }

  /** One reminder, claimed before sending so a restart cannot repeat it. */
  private async nudge(db: Database, req: WorkRequestDto, now: number): Promise<boolean> {
    const superAgent = getSuper(db, req.superId);
    if (getCard(db, req.cardId)?.planState !== 'running' || !superAgent || !superWakeAllowed(db, superAgent)) {
      return false;
    }
    const root = req.targetConversationId!;
    const conv = getConversation(db, root);
    const profileId = lastSessionForConversation(db, root)?.agentModelId ?? req.profileId;
    const profile = this.deps.dispatch.catalogue.getProfile(profileId);
    if (!conv || !profile) return false;
    const claimed = db.prepare(
      'UPDATE super_work_requests SET outcome_nudged_at = ? WHERE id = ? AND outcome_nudged_at IS NULL',
    ).run(now, req.id).changes === 1;
    if (!claimed) return false;
    try {
      await this.deps.dispatch.sessionManager.handlePrompt({
        projectId: conv.projectId,
        conversationId: root,
        agent: profile.agentType,
        model: profile.model,
        profileId,
        text: `${NUDGE_TEXT}\nPOST ${outcomeUrl(this.deps.dispatch, req)}`,
        superRequest: { workRequestId: req.id, superId: req.superId, superName: superAgent.name },
      });
      return true;
    } catch {
      return false;
    }
  }

  private async run(): Promise<void> {
    const db = this.deps.getDb();
    const now = this.now();
    sweepExpiredCards(db, now);

    for (const superAgent of listSupers(db)) {
      // Backstop: disabling or the emergency stop pause plans at once in lifecycle.ts.
      if (!superWakeAllowed(db, superAgent)) {
        const reason = superAgent.enabled ? 'kill_switch' : 'disabled';
        for (const cardId of pauseAllPlans(db, superAgent.id, reason)) {
          await announcePlan(db, this.deps.deliver, cardId, { kind: 'paused', reason });
        }
      }

      for (const req of listRequests(db, superAgent.id, { status: ['open', 'stuck'] })) {
        if (req.dispatchedAt == null) {
          await dispatchWorkRequest(db, this.deps.dispatch, req.id, now);
        }
      }

      for (const req of listRequests(db, superAgent.id, { status: ['open', 'stuck'] })) {
        const fresh = getRequest(db, req.id);
        if (!fresh || (fresh.status !== 'open' && fresh.status !== 'stuck')) continue;
        if (!isSettled(db, fresh, this.deps.probe, now)) {
          this.seen.delete(fresh.id);
          continue;
        }
        if (fresh.releasedAt != null) {
          try {
            await this.judgeStep(db, fresh, now);
          } catch (e) {
            console.warn('[super] plan step check failed:', e instanceof Error ? e.message : e);
          }
          continue;
        }
        if (!this.stable(db, fresh, now)) continue;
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
          const startedAt = req.releasedAt != null ? req.dispatchedAt ?? req.releasedAt : req.decidedAt;
          if (startedAt == null || now - startedAt <= cutoff) continue;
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
          if (req.releasedAt != null) continue; // plans wake the Coordinator only on pause or end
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
