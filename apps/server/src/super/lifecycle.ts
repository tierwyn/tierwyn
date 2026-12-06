import type { Database } from 'better-sqlite3';
import type { ServerFrame, SuperAgentDto, SuperGrantDto } from '@tierwyn/shared';
import type { SessionManager } from '../sessionManager.js';
import { catalogue } from '../catalogue.js';
import { listConversations } from '../repositories/conversations.js';
import {
  deleteGrant,
  getDefaultSuper,
  getSuper,
  listGrants,
  updateSuper,
} from '../repositories/super.js';
import { grantedProjects } from './access.js';
import { expirePendingCards } from './cards.js';
import { SuperError } from './errors.js';
import { revokeSpawnTokensForConversation } from '../spawn/tokens.js';

export interface SuperLifecycleDeps {
  sessionManager: Pick<SessionManager, 'inFlightSessionForConversation' | 'stopSession' | 'reapParkedSessions'>;
  broadcastAll: (f: ServerFrame) => void;
}

export { superSandboxReady } from './launch.js';

export function superWakeAllowed(superAgent: SuperAgentDto): boolean {
  return superAgent.enabled && !superAgent.settings.killSwitch;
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

export function requireClaudeProfile(profileId: string | null): void {
  if (!profileId) throw new SuperError('super_profile_required');
  const profile = catalogue.getProfile(profileId);
  if (!profile || profile.agentType !== 'claude-code') throw new SuperError('super_profile_required');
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
    return { super: updateSuper(db, superId, { enabled: false }), droppedGrants: [] };
  }
  requireClaudeProfile(row.profileId);
  const keep = new Set(grantedProjects(db, superId).map((g) => g.project.id));
  const dropped: SuperGrantDto[] = [];
  for (const grant of listGrants(db, superId)) {
    if (keep.has(grant.targetId)) continue;
    deleteGrant(db, superId, grant.id);
    dropped.push(grant);
  }
  return { super: updateSuper(db, superId, { enabled: true }), droppedGrants: dropped };
}

export async function onSuperExposureChanged(db: Database, deps: SuperLifecycleDeps): Promise<void> {
  const row = getDefaultSuper(db);
  if (!row) return;
  await reapSuperSessions(db, deps, row.id);
}
