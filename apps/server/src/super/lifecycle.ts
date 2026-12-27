import { rmSync } from 'fs';
import { join } from 'path';
import type { Database } from 'better-sqlite3';
import { superAgentAllowed, type PauseReason, type ServerFrame, type SuperAgentDto, type SuperGlobalSettings, type SuperGrantDto } from '@tierwyn/shared';
import type { SessionManager } from '../sessionManager.js';
import { catalogue } from '../catalogue.js';
import { createAdapterFor } from '../node/proxyAdapter.js';
import { listConversations } from '../repositories/conversations.js';
import { archiveConversation } from '../repositories/retention.js';
import { getSuperGlobalSettings, updateSuperGlobalSettings } from '../repositories/settings.js';
import {
  deleteGrant,
  deleteSuperRows,
  getSuper,
  listGrants,
  listSupers,
  superHomeDir,
  superWorkspaceDir,
  updateSuper,
} from '../repositories/super.js';
import { listRequests } from '../repositories/superRequests.js';
import { unlinkTtsWavPaths } from '../repositories/ttsRecordings.js';
import { grantedProjects } from './access.js';
import { expirePendingCards } from './cards.js';
import { SuperError } from './errors.js';
import { activePlanCount, pauseAllPlans, type PlanEffect } from './plan.js';
import { revokeSpawnTokensForConversation } from '../spawn/tokens.js';

export interface SuperLifecycleDeps {
  sessionManager: Pick<SessionManager, 'inFlightSessionForConversation' | 'stopSession' | 'reapParkedSessions'>;
  broadcastAll: (f: ServerFrame) => void;
  announcePlan?: (cardId: string, effect: PlanEffect) => Promise<void>;
  /** Test seam for archive-on-delete (defaults to archiveConversation). */
  archiveConversation?: typeof archiveConversation;
  /** Post-commit hook for native-session unlink (defaults to adapter.deleteNativeSession). */
  onNativeSessions?: (sessions: { agentId: string; nativeSessionId: string; projectId: string }[]) => Promise<void> | void;
}

export { superSandboxReady } from './launch.js';

export function superWakeAllowed(db: Database, superAgent: SuperAgentDto): boolean {
  return superAgent.enabled && !superAgent.settings.killSwitch && !getSuperGlobalSettings(db).killSwitch;
}

/** Call once the switch is already saved, so the announcement does not wake a halted Coordinator. */
export async function pausePlans(
  db: Database,
  deps: SuperLifecycleDeps,
  superId: string,
  reason: PauseReason,
): Promise<void> {
  for (const id of pauseAllPlans(db, superId, reason)) await deps.announcePlan?.(id, { kind: 'paused', reason });
}

export async function reapSuperSessions(
  db: Database,
  deps: SuperLifecycleDeps,
  superId: string,
): Promise<number> {
  const row = getSuper(db, superId);
  if (!row) return 0;
  const convs = listConversations(db, row.projectId, { includeArchived: true });
  let stopped = 0;
  for (const conv of convs) {
    const live = deps.sessionManager.inFlightSessionForConversation(conv.id);
    if (live) {
      await deps.sessionManager.stopSession(live.id, { initiatedBy: 'system' });
      stopped++;
    }
    await deps.sessionManager.reapParkedSessions(conv.id, { all: true });
    revokeSpawnTokensForConversation(conv.id);
  }
  return stopped;
}

export function requireSuperProfile(db: Database, profileId: string | null): void {
  if (!profileId) throw new SuperError('super_profile_required');
  const profile = catalogue.getProfile(profileId);
  if (!profile || !superAgentAllowed(profile.agentType, getSuperGlobalSettings(db))) {
    throw new SuperError('super_profile_required');
  }
}

export async function setSuperEnabled(
  db: Database,
  deps: SuperLifecycleDeps,
  superId: string,
  enabled: boolean,
): Promise<{ super: SuperAgentDto; droppedGrants: SuperGrantDto[] }> {
  const row = getSuper(db, superId);
  if (!row) throw new SuperError('not_found');
  if (!enabled) {
    await reapSuperSessions(db, deps, superId);
    expirePendingCards(db, superId);
    const updated = updateSuper(db, superId, { enabled: false });
    await pausePlans(db, deps, superId, 'disabled');
    return { super: updated, droppedGrants: [] };
  }
  requireSuperProfile(db, row.profileId);
  const keep = new Set(grantedProjects(db, superId).map((g) => g.project.id));
  const dropped: SuperGrantDto[] = [];
  for (const grant of listGrants(db, superId)) {
    if (keep.has(grant.targetId)) continue;
    deleteGrant(db, superId, grant.id);
    dropped.push(grant);
  }
  return { super: updateSuper(db, superId, { enabled: true }), droppedGrants: dropped };
}

export async function onSuperExposureChanged(
  db: Database,
  deps: SuperLifecycleDeps,
  superId?: string,
): Promise<void> {
  if (superId) {
    await reapSuperSessions(db, deps, superId);
    return;
  }
  for (const row of listSupers(db)) {
    await reapSuperSessions(db, deps, row.id);
  }
}

export async function setSuperGlobalKillSwitch(
  db: Database,
  deps: SuperLifecycleDeps,
  killSwitch: boolean,
): Promise<SuperGlobalSettings> {
  const prev = getSuperGlobalSettings(db);
  const next = updateSuperGlobalSettings(db, { killSwitch });
  if (!prev.killSwitch && next.killSwitch) {
    for (const row of listSupers(db)) {
      await reapSuperSessions(db, deps, row.id);
      expirePendingCards(db, row.id);
      await pausePlans(db, deps, row.id, 'kill_switch');
    }
  }
  return next;
}

export async function setSuperAllowOtherAgents(
  db: Database,
  deps: SuperLifecycleDeps,
  allow: boolean,
): Promise<{ global: SuperGlobalSettings; disabledIds: string[] }> {
  const next = updateSuperGlobalSettings(db, {
    allowOtherAgents: allow,
    ackAt: allow ? Date.now() : null,
  });
  const disabledIds: string[] = [];
  if (!allow) {
    for (const row of listSupers(db)) {
      const agentType = row.profileId ? catalogue.getProfile(row.profileId)?.agentType : undefined;
      if (agentType !== 'claude-code' && row.enabled) {
        await setSuperEnabled(db, deps, row.id, false);
        disabledIds.push(row.id);
      }
    }
  }
  return { global: next, disabledIds };
}

export async function deleteSuper(
  db: Database,
  deps: SuperLifecycleDeps,
  dataDir: string,
  superId: string,
  opts?: { force?: boolean },
): Promise<{ deletedIds: string[] }> {
  const row = getSuper(db, superId);
  if (!row) throw new SuperError('not_found');

  const openWork = listRequests(db, superId, { status: ['open', 'stuck'] });
  const plans = activePlanCount(db, superId);
  if ((openWork.length > 0 || plans > 0) && !opts?.force) {
    throw new SuperError('super_has_open_work', 'Coordinator has open or stuck work requests', {
      count: openWork.length || plans,
    });
  }

  // Disable first so no new wake races the delete.
  updateSuper(db, superId, { enabled: false });
  await reapSuperSessions(db, deps, superId);

  // Archive every root conversation in the Super project (inbox + archived side threads).
  const archiveFn = deps.archiveConversation ?? archiveConversation;
  const convs = listConversations(db, row.projectId, { includeArchived: true });
  const roots = convs.filter((c) => !c.parentConversationId);
  for (const conv of roots) {
    const ok = await archiveFn(db, dataDir, conv.id);
    if (!ok) {
      throw new SuperError('archive_failed', `failed to archive conversation ${conv.id}`);
    }
  }

  const res = deleteSuperRows(db, superId);

  // Best-effort workspace + dummy home (+ legacy super-claude) cleanup; DB is already consistent.
  for (const dir of [
    superWorkspaceDir(dataDir, superId),
    superHomeDir(dataDir, superId),
    join(dataDir, 'super-claude', superId),
  ]) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      console.error(`[super] failed to remove ${dir}:`, err);
    }
  }

  unlinkTtsWavPaths(res.ttsWavPaths);

  if (res.nativeSessions.length > 0) {
    if (deps.onNativeSessions) {
      try {
        await deps.onNativeSessions(res.nativeSessions);
      } catch (err) {
        console.error('[super] native session cleanup hook failed:', err);
      }
    } else {
      for (const { agentId, nativeSessionId, projectId } of res.nativeSessions) {
        try {
          const adapter = createAdapterFor(db, agentId, { projectId });
          await adapter.deleteNativeSession?.(nativeSessionId);
        } catch (err) {
          console.error(`[super] native unlink failed for ${agentId}/${nativeSessionId}:`, err);
        }
      }
    }
  }

  deps.broadcastAll({
    type: 'conversations_changed',
    projectIds: [row.projectId],
    deletedIds: res.deletedConvIds,
  });
  deps.broadcastAll({
    type: 'super_updated',
    superId,
    needsYou: 0,
    deleted: true,
  });

  return { deletedIds: res.deletedConvIds };
}
