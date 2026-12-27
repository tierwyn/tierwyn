import type { Database } from 'better-sqlite3';
import type { AgentProfile, SuperUpdatedFrame, WorkRequestDto } from '@tierwyn/shared';
import type { SessionManager } from '../sessionManager.js';
import { DEFAULT_SUPER_NAME } from '@tierwyn/shared';
import { createConversation, getConversation } from '../repositories/conversations.js';
import { lastSessionForConversation } from '../repositories/sessions.js';
import { getSuper } from '../repositories/super.js';
import { superWakeAllowed } from './lifecycle.js';
import { requireGrant } from './access.js';
import { getRequest, recordDecision, stampDispatched, transitionRequest } from '../repositories/superRequests.js';

export interface SuperDispatchDeps {
  sessionManager: Pick<SessionManager, 'handlePrompt' | 'inFlightSessionForConversation' | 'hasPendingSteerWork' | 'recordSpawnMarker'>;
  catalogue: { getProfile(id: string): AgentProfile | undefined };
  poke(changed?: SuperUpdatedFrame['changed']): void;
  noteActivity(conversationId: string): void;
}

export function buildWorkPrompt(req: WorkRequestDto, superName: string): string {
  const lines = [`Requested by ${superName} (approved by the operator).`];
  const quote = req.intentQuote.trim();
  if (quote) lines.push(`Operator's words: "${quote}"`);
  lines.push(`Goal: ${req.goal}`);
  if (req.pointers.length > 0) {
    lines.push('Pointers:');
    for (const p of req.pointers) {
      if (p.kind === 'file') lines.push(`- file ${p.path} in ${p.projectId}`);
      else if (p.kind === 'conversation') lines.push(`- conversation ${p.id}`);
      else lines.push(`- memory ${p.id}`);
    }
  }
  lines.push('Plan this yourself; delegate only if your template allows it. Report the outcome in your final message.');
  return lines.join('\n');
}

function superNameOf(db: Database, superId: string): string {
  return getSuper(db, superId)?.name ?? DEFAULT_SUPER_NAME;
}

const inFlight = new Set<string>();

export async function dispatchWorkRequest(
  db: Database,
  deps: SuperDispatchDeps,
  requestId: string,
  now: number,
): Promise<'dispatched' | 'queued' | 'skipped'> {
  const req = getRequest(db, requestId);
  if (!req || req.status !== 'open' || req.dispatchedAt != null) return 'skipped';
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
  const text = buildWorkPrompt(req, name);
  const superRequest = { workRequestId: req.id, superId: req.superId, superName: name };

  try {
    requireGrant(db, req.superId, req.projectId, 'request');
    if (req.mode === 'existing') {
      const targetId = req.targetConversationId;
      if (!targetId) throw new Error('missing target conversation');
      if (deps.sessionManager.inFlightSessionForConversation(targetId)
        || deps.sessionManager.hasPendingSteerWork(targetId)) {
        return 'queued';
      }
      const target = getConversation(db, targetId);
      if (!target) throw new Error('target conversation missing');
      const last = lastSessionForConversation(db, targetId);
      const profileId = req.profileId || last?.agentModelId;
      const profile = profileId ? deps.catalogue.getProfile(profileId) : undefined;
      if (!profile || !profileId) throw new Error(`unknown profile: ${req.profileId}`);
      await deps.sessionManager.handlePrompt({
        projectId: target.projectId,
        conversationId: targetId,
        agent: profile.agentType,
        model: profile.model,
        profileId,
        text,
        superRequest,
      });
      if (!stampDispatched(db, req.id, now, targetId)) return 'skipped';
      recordDecision(db, req.superId, 'dispatched', req.id, {});
      deps.sessionManager.recordSpawnMarker(req.requestingConversationId, {
        kind: 'spawned',
        childConversationId: targetId,
        childTitle: target.title,
        role: 'work request',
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
    await deps.sessionManager.handlePrompt({
      projectId: req.projectId,
      conversationId: conv.id,
      agent: profile.agentType,
      model: profile.model,
      profileId: req.profileId,
      text,
      superRequest,
    });
    if (!stampDispatched(db, req.id, now, conv.id)) return 'skipped';
    recordDecision(db, req.superId, 'dispatched', req.id, {});
    deps.sessionManager.recordSpawnMarker(req.requestingConversationId, {
      kind: 'spawned',
      childConversationId: conv.id,
      childTitle: title,
      role: 'work request',
      text: `⇪ approved → started "${title}" with ${profile.label}`,
    });
    deps.noteActivity(conv.id);
    deps.poke({ requestIds: [req.id] });
    return 'dispatched';
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    if (!transitionRequest(db, req.id, ['open'], 'settled', {
      settledAt: now,
      resultSummary: `dispatch failed: ${reason}`,
    })) return 'skipped';
    deps.sessionManager.recordSpawnMarker(req.requestingConversationId, {
      kind: 'stalled',
      childConversationId: req.targetConversationId ?? '',
      role: 'work request',
      text: `⚠ work request could not start: ${reason}`,
    });
    deps.poke({ requestIds: [req.id] });
    return 'skipped';
  }
}
