import type { Database } from 'better-sqlite3';
import type { AgentProfile, Project, RemoteHostView, ScheduleJob } from '@tierwyn/shared';
import { SCHEDULE_INHERIT_PROFILE_ID, profileEnabledForHost } from '@tierwyn/shared';
import { catalogue } from '../catalogue.js';
import { lastSessionForConversation } from '../repositories/sessions.js';
import { selectStartProfile, type StartSkip } from '../startFallback.js';
import type { UsageCardInput } from './usageLimitWatcher.js';

/** Resolve the profile a tick will run with. 'inherit' → bound conversation's last session agentModelId.
 *  `hostView` is the job project's Remote Host view (remote projects only): a hub-disabled row the
 *  host explicitly selected resolves here instead of failing the job (per-host selection, Phase B). */
export function resolveJobProfile(db: Database, job: ScheduleJob, hostView?: RemoteHostView):
  | { ok: true; profile: AgentProfile }
  | { ok: false; error: string } {
  if (job.profileId === SCHEDULE_INHERIT_PROFILE_ID) {
    if (!job.boundConversationId) {
      return { ok: false, error: 'bound conversation has no previous agent to inherit' };
    }
    const last = lastSessionForConversation(db, job.boundConversationId);
    const inheritedId = last?.agentModelId;
    if (!inheritedId) {
      return { ok: false, error: 'bound conversation has no previous agent to inherit' };
    }
    const profile = catalogue.getProfile(inheritedId);
    if (!profile || !profileEnabledForHost(profile, hostView)) {
      return { ok: false, error: `unknown or disabled profile: ${inheritedId}` };
    }
    return { ok: true, profile };
  }

  const profile = catalogue.getProfile(job.profileId);
  if (!profile || !profileEnabledForHost(profile, hostView)) {
    return { ok: false, error: `unknown or disabled profile: ${job.profileId}` };
  }
  return { ok: true, profile };
}

export async function selectJobStartProfile(
  db: Database,
  job: ScheduleJob,
  hostView: RemoteHostView | undefined,
  opts: {
    project: Project;
    interactionMode: 'bypass' | 'questions' | 'prompt';
    probeUsageCard?: (agentType: string, model: string) => Promise<UsageCardInput>;
    grokBotBusy?: boolean;
    grokBotUsable?: boolean;
    isAgentInstalled?: (agentType: string) => boolean;
  },
): Promise<
  | { ok: true; profile: AgentProfile; fallbackIndex: number; marker?: string; skipped: StartSkip[] }
  | { ok: false; error: string }
> {
  const inheritOrResume = job.profileId === SCHEDULE_INHERIT_PROFILE_ID
    || job.executionMode === 'resume_conversation';
  const fallbacks = job.fallbackProfileIds ?? [];
  if (inheritOrResume || fallbacks.length === 0) {
    const resolved = resolveJobProfile(db, job, hostView);
    if (!resolved.ok) return resolved;
    return { ok: true, profile: resolved.profile, fallbackIndex: 0, skipped: [] };
  }

  const selected = await selectStartProfile({
    db,
    profileIds: [job.profileId, ...fallbacks],
    project: opts.project,
    hostView,
    parentInteractionMode: opts.interactionMode,
    probeUsageCard: opts.probeUsageCard,
    grokBotBusy: opts.grokBotBusy,
    grokBotUsable: opts.grokBotUsable,
    isAgentInstalled: opts.isAgentInstalled,
  });
  if (!selected.ok) {
    // Scheduler auto-disable matches the `host_disconnected` prefix.
    const miss = selected.skipped.find((s) => s.reason === 'host_disconnected');
    return {
      ok: false,
      error: miss
        ? `host_disconnected: profile ${miss.profileId} not available on host`
        : selected.error,
    };
  }
  return selected;
}
