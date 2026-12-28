import type { Database } from 'better-sqlite3';
import { redactAll } from '../secrets/redactAll.js';
import type { AgentProfile, SuperUpdatedFrame, WorkRequestDto } from '@tierwyn/shared';
import type { SessionManager } from '../sessionManager.js';
import { DEFAULT_SUPER_NAME, stepReport } from '@tierwyn/shared';
import { createConversation, getConversation } from '../repositories/conversations.js';
import { lastSessionForConversation } from '../repositories/sessions.js';
import { getSuper } from '../repositories/super.js';
import { superWakeAllowed } from './lifecycle.js';
import { requireGrant } from './access.js';
import { getCard, getRequest, recordDecision, stampDispatched, transitionRequest } from '../repositories/superRequests.js';
import { settleStep, type PlanEffect } from './plan.js';
import { stripHiddenText } from './validate.js';
import { frameSubagentProse } from '../spawn/prose.js';

export interface SuperDispatchDeps {
  sessionManager: Pick<SessionManager, 'handlePrompt' | 'inFlightSessionForConversation' | 'hasPendingSteerWork' | 'recordSpawnMarker'>;
  catalogue: { getProfile(id: string): AgentProfile | undefined };
  poke(changed?: SuperUpdatedFrame['changed']): void;
  noteActivity(conversationId: string): void;
  /** Loopback port the project's agent reaches the hub on (a node's listener for remote projects). */
  hubPortFor?: (projectId: string) => number;
  /** A step failed to start: tell the operator and the Coordinator. */
  announcePlan?: (cardId: string, effect: PlanEffect) => void;
}

export function outcomeUrl(deps: Pick<SuperDispatchDeps, 'hubPortFor'>, req: WorkRequestDto): string {
  const port = deps.hubPortFor?.(req.projectId) ?? Number(process.env.PORT ?? 8787);
  return `http://127.0.0.1:${port}/agent/work-requests/${req.id}/outcome`;
}

export interface StepContext {
  n: number;
  total: number;
  earlier: { n: number; summary: string; conversationId: string; acceptedByOperator: boolean }[];
  reportUrl: string;
}

export function buildWorkPrompt(
  req: WorkRequestDto,
  superName: string,
  sharedNotes = '',
  step?: StepContext,
  autoApproved = false,
): string {
  const approval = autoApproved ? 'approved automatically under a setting the operator turned on' : 'approved by the operator';
  const lines = [`Requested by ${superName} (${approval}).`];
  if (step) lines.push(`This is step ${step.n} of ${step.total} in a plan. Do only this step.`);
  if (req.attempt > 1) {
    lines.push('This step is being tried again. Check the current state before repeating anything.');
  }
  const quote = stripHiddenText(req.intentQuote).trim();
  if (quote) lines.push(`Operator's words: "${quote}"`);
  lines.push(`Goal: ${req.goal}`);
  if (req.doneWhen) lines.push(`Done when: ${req.doneWhen}`);
  if (req.notes) {
    lines.push('', autoApproved
      ? 'Notes drafted by the Coordinator, approved automatically (the operator did not review them):'
      : 'Notes drafted by the Coordinator and approved by the operator:', req.notes);
  }
  if (sharedNotes) {
    lines.push('', `Shared with every project in this ${step ? 'plan' : 'request'}:`, sharedNotes);
  }
  if (step?.earlier.length) {
    lines.push('', 'Reports from earlier steps:');
    for (const e of step.earlier) {
      if (e.acceptedByOperator) lines.push(`The operator accepted step ${e.n} without a "done" report.`);
      lines.push(frameSubagentProse(e.summary, {
        role: `step ${e.n} report`,
        childConversationId: e.conversationId,
      }));
    }
  }
  if (req.doneWhen || req.notes || sharedNotes) lines.push('');
  if (req.pointers.length > 0) {
    lines.push('Pointers:');
    for (const p of req.pointers) {
      if (p.kind === 'file') lines.push(`- file ${p.path} in ${p.projectId}`);
      else if (p.kind === 'conversation') lines.push(`- conversation ${p.id}`);
      else lines.push(`- memory ${p.id}`);
    }
  }
  if (!step) {
    lines.push('Plan this yourself; delegate only if your template allows it. Report the outcome in your final message.');
    return lines.join('\n');
  }
  lines.push(
    'Plan this step yourself; delegate only if your template allows it.',
    'Your project\'s own rules take priority over these notes.',
    'When everything, including delegated work, is finished, report the result:',
    `POST ${step.reportUrl}`,
    'JSON body: {"outcome":"done"|"blocked","summary":"<at most 2000 characters>"}',
    'Use the Bearer from your Tierwyn instructions. Send "done" only if',
    '"Done when" is met; otherwise send "blocked" and say why.',
  );
  return lines.join('\n');
}

function stepContext(db: Database, deps: SuperDispatchDeps, req: WorkRequestDto): StepContext {
  const steps = getCard(db, req.cardId)!.requests;
  const at = steps.findIndex((r) => r.id === req.id);
  return {
    n: at + 1,
    total: steps.length,
    reportUrl: outcomeUrl(deps, req),
    earlier: steps.slice(0, at).map((r, i) => ({
      n: i + 1,
      summary: (stepReport(r) ?? '').slice(-2000),
      conversationId: r.targetConversationId ?? '',
      acceptedByOperator: r.outcomeBy === 'operator',
    })),
  };
}

function superNameOf(db: Database, superId: string): string {
  return getSuper(db, superId)?.name ?? DEFAULT_SUPER_NAME;
}

const inFlight = new Set<string>();

export function isDispatching(requestId: string): boolean {
  return inFlight.has(requestId);
}

export async function dispatchWorkRequest(
  db: Database,
  deps: SuperDispatchDeps,
  requestId: string,
  now: number,
): Promise<'dispatched' | 'queued' | 'skipped'> {
  const req = getRequest(db, requestId);
  if (!req || req.dispatchedAt != null) return 'skipped';
  // A step can go stuck before its target chat is free; it still has to start.
  if (req.status !== 'open' && !(req.status === 'stuck' && req.releasedAt != null)) return 'skipped';
  const card = getCard(db, req.cardId);
  if (!card || (card.ordered && card.planState !== 'running')) return 'skipped';
  if (inFlight.has(requestId)) return 'skipped';
  inFlight.add(requestId);
  try {
    return await dispatchClaimed(db, deps, req, now);
  } finally {
    inFlight.delete(requestId);
  }
}

async function dispatchClaimed(
  db: Database,
  deps: SuperDispatchDeps,
  req: WorkRequestDto,
  now: number,
): Promise<'dispatched' | 'queued' | 'skipped'> {
  const superAgent = getSuper(db, req.superId);
  if (!superAgent || !superWakeAllowed(db, superAgent)) return 'skipped';

  const name = superNameOf(db, req.superId);
  const card = getCard(db, req.cardId)!;
  const step = card.ordered ? stepContext(db, deps, req) : undefined;
  const text = buildWorkPrompt(req, name, card.sharedNotes, step, card.autoApproved);
  const superRequest = { workRequestId: req.id, superId: req.superId, superName: name };

  try {
    requireGrant(db, req.superId, req.projectId, 'request');
    // A retried step continues in the chat its first attempt used.
    if (req.mode === 'existing' || (step && req.targetConversationId)) {
      const targetId = req.targetConversationId;
      if (!targetId) throw new Error('missing target conversation');
      if (deps.sessionManager.inFlightSessionForConversation(targetId)
        || deps.sessionManager.hasPendingSteerWork(targetId)) {
        return 'queued';
      }
      const target = getConversation(db, targetId);
      if (!target) throw new Error('target conversation missing');
      // The grant above is for req.projectId; the chat may have been moved since.
      if (target.projectId !== req.projectId) throw new Error('target conversation is in another project');
      const last = lastSessionForConversation(db, targetId);
      const profileId = req.profileId || last?.agentModelId;
      const profile = profileId ? deps.catalogue.getProfile(profileId) : undefined;
      if (!profile || !profileId) throw new Error(`unknown profile: ${req.profileId}`);
      // Steps claim before prompting: a crash in between pauses the plan, never runs it twice.
      if (step && !stampDispatched(db, req.id, now, targetId)) return 'skipped';
      await deps.sessionManager.handlePrompt({
        projectId: target.projectId,
        conversationId: targetId,
        agent: profile.agentType,
        model: profile.model,
        profileId,
        text,
        superRequest,
      });
      if (!step && !stampDispatched(db, req.id, now, targetId)) return 'skipped';
      recordDecision(db, req.superId, 'dispatched', req.id, {});
      deps.sessionManager.recordSpawnMarker(req.requestingConversationId, {
        kind: 'spawned',
        childConversationId: targetId,
        childTitle: target.title,
        role: 'work request',
        profileId,
        task: redactAll(req.goal).trim().slice(0, 300),
        text: `⇪ approved → prompted "${target.title}" with ${profile.label}`,
      });
      deps.noteActivity(targetId);
      deps.poke({ requestIds: [req.id] });
      return 'dispatched';
    }

    const profile = deps.catalogue.getProfile(req.profileId);
    if (!profile) throw new Error(`unknown profile: ${req.profileId}`);
    const title = `Coordinator: ${req.goal.slice(0, 60)}`;
    const conv = createConversation(db, {
      projectId: req.projectId,
      title,
      templateName: req.delegation ? req.templateName : undefined,
      designation: req.designation,
    });
    if (step && !stampDispatched(db, req.id, now, conv.id)) return 'skipped';
    await deps.sessionManager.handlePrompt({
      projectId: req.projectId,
      conversationId: conv.id,
      agent: profile.agentType,
      model: profile.model,
      profileId: req.profileId,
      text,
      superRequest,
    });
    if (!step && !stampDispatched(db, req.id, now, conv.id)) return 'skipped';
    recordDecision(db, req.superId, 'dispatched', req.id, {});
    deps.sessionManager.recordSpawnMarker(req.requestingConversationId, {
      kind: 'spawned',
      childConversationId: conv.id,
      childTitle: title,
      role: 'work request',
      profileId: req.profileId,
      task: redactAll(req.goal).trim().slice(0, 300),
      text: `⇪ approved → started "${title}" with ${profile.label}`,
    });
    deps.noteActivity(conv.id);
    deps.poke({ requestIds: [req.id] });
    return 'dispatched';
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    const summary = `dispatch failed: ${reason}`;
    let effect: PlanEffect = { kind: 'none' };
    if (step) {
      // An error pauses the plan, so nothing is released here.
      effect = settleStep(db, req.id, { outcome: 'failed', by: 'server', summary, now, check: () => 'cannot_start' });
      if (getRequest(db, req.id)?.status !== 'settled') return 'skipped';
    } else if (!transitionRequest(db, req.id, ['open'], 'settled', { settledAt: now, resultSummary: summary })) {
      return 'skipped';
    }
    deps.sessionManager.recordSpawnMarker(req.requestingConversationId, {
      kind: 'stalled',
      childConversationId: req.targetConversationId ?? '',
      role: 'work request',
      text: `⚠ work request could not start: ${reason}`,
    });
    deps.announcePlan?.(req.cardId, effect);
    deps.poke({ cardIds: [req.cardId], requestIds: [req.id] });
    return 'skipped';
  }
}
