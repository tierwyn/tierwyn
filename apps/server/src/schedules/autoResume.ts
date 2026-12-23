/**
 * Auto-resume after a CONFIRMED usage limit (model fallbacks, slice 3). The watcher probes and
 * classifies; this module picks an operator-approved (agent, model) pair and writes ONE
 * `conversation_timers` row (origin 'auto-resume') that the timer sweep delivers. It never
 * re-sends the failed prompt: the resumed turn gets fixed server text.
 */
import type { Database } from 'better-sqlite3';
import type {
  CompactionSettings, ContinueOption, Conversation, EffortLevel, Project, PromptOptions,
  RemoteHostView, SpawnMarker, SpawnTemplateRole, UsageLimitNotice,
} from '@tierwyn/shared';
import {
  BARE_PROMPT_ADAPTERS, findRoleForProfile, roleProfileIds, TIMER_MAX_DELAY_MS, TIMER_MIN_DELAY_MS,
} from '@tierwyn/shared';
import { catalogue } from '../catalogue.js';
import { profileEnabledForProject } from '../profileEnabled.js';
import {
  autoResumeAttempt, cancelPendingNonOperatorTimers, createTimer, getPendingNonOperatorTimer,
} from '../repositories/conversationTimers.js';
import { getConversation, getStoppedAt } from '../repositories/conversations.js';
import { getProject } from '../repositories/projects.js';
import { lastSessionForConversation } from '../repositories/sessions.js';
import { getCompactionSettings, getTemplate } from '../repositories/settings.js';
import { getEdgeByChild, type SpawnEdge } from '../repositories/spawnEdges.js';
import { getSuperByProjectId } from '../repositories/super.js';
import { redactAll } from '../secrets/redactAll.js';
import { MARKER_FRAGMENT, selectStartProfile, type SelectStartProfileInput } from '../startFallback.js';
import {
  AUTO_RESUME_JITTER_MS, DEFAULT_RESET_DELAY_MS, RESET_GRACE_MS,
  type LimitCandidate, type ProbeVerdict, type UsageCardInput, type UsageWatcherNotification,
} from './usageLimitWatcher.js';

/** Extra wait before attempts 1, 2, 3+ on the same pair. */
const WAIT_BACKOFF_MS = [0, 15 * 60_000, 45 * 60_000];
const SUPERSEDED = 'superseded by newer activity';
const NOT_RESUMED = 'watcher did NOT resume (notification only)';

export type ContinueResult =
  | { ok: true; timerId: string }
  | { ok: false; status: 400 | 404 | 409; error: string };

export interface AutoResumeDeps {
  getDb: () => Database;
  getSettings: () => CompactionSettings;
  now?: () => number;
  /** Test seam for jitter. */
  random?: () => number;
  probeUsageCard: (agentType: string, model: string) => Promise<UsageCardInput>;
  isAgentInstalled: (agentType: string) => boolean;
  remoteHostView: (hostId: string) => RemoteHostView | undefined;
  /** In-flight turn, queued steer or pending drain (NOT a parked session). */
  isBusy: (conversationId: string) => boolean;
  recordMarker: (conversationId: string, marker: SpawnMarker) => void;
  notify: (push: UsageWatcherNotification) => void;
}

interface Approved {
  conversation: Conversation;
  project: Project;
  edge?: SpawnEdge;
  role?: SpawnTemplateRole;
  ids: string[];
}

const labelOf = (profileId: string): string => catalogue.getProfile(profileId)?.label ?? profileId;
const agentOf = (profileId: string): string => catalogue.getProfile(profileId)?.agentType ?? '';
const isBare = (profileId: string): boolean => BARE_PROMPT_ADAPTERS.has(agentOf(profileId));

/**
 * The operator-approved list for a conversation. Undefined = the conversation is out of scope
 * (archived, system/isolated/Super project, bare-prompt agent): no timer and no notice.
 */
function approved(db: Database, conversationId: string, currentId: string): Approved | undefined {
  const conversation = getConversation(db, conversationId);
  if (!conversation || conversation.archived || isBare(currentId)) return undefined;
  const project = getProject(db, conversation.projectId);
  if (!project || project.system || project.kind === 'isolated' || getSuperByProjectId(db, project.id)) {
    return undefined;
  }
  const edge = getEdgeByChild(db, conversationId);
  if (edge) {
    const templateName = getConversation(db, edge.parentConversationId)?.templateName;
    const roles = (templateName ? getTemplate(db, templateName)?.roles : undefined) ?? [];
    const role = edge.role
      ? roles.find((r) => r.role === edge.role)
      : edge.profileId ? findRoleForProfile(roles, edge.profileId) : undefined;
    return { conversation, project, edge, role, ids: role ? roleProfileIds(role) : [] };
  }
  // A parent without a spawn edge is a schedule run: notify only.
  const ids = conversation.parentConversationId ? [] : getCompactionSettings(db).chatFallbackProfileIds;
  return { conversation, project, ids };
}

/** Entries after the current pair, then those before it; from the top if it is not listed. */
function rotate(ids: readonly string[], currentId: string): string[] {
  const i = ids.indexOf(currentId);
  const ordered = i < 0 ? ids : [...ids.slice(i + 1), ...ids.slice(0, i)];
  return ordered.filter((id) => id !== currentId && !isBare(id));
}

function resumeText(label: string): string {
  return `The previous turn stopped because ${label} reached its usage limit. Continue the task from `
    + 'where it stopped. Part of that turn may already have taken effect, so check the current state '
    + 'before you repeat any step. If the task was already finished, restate the result and stop.';
}

function noticeText(n: UsageLimitNotice): string {
  const head = `${n.label} reached its usage limit`;
  const at = n.fireAtMs !== undefined ? new Date(n.fireAtMs).toISOString() : '';
  switch (n.outcome) {
    case 'switching': return `${head}. Continuing on ${n.nextLabel} at ${at} (attempt ${n.attempt} of ${n.maxAttempts}).`;
    case 'waiting': return `${head} and no fallback can start now. Resuming at ${at} (attempt ${n.attempt} of ${n.maxAttempts}).`;
    case 'gave_up': return `${head}. Automatic attempts are used up (${n.maxAttempts} of ${n.maxAttempts}).`;
    default: return `${head}. This chat was not resumed automatically.`;
  }
}

function selectionInput(
  deps: AutoResumeDeps, a: Approved, profileId: string[] | string,
): SelectStartProfileInput {
  const db = deps.getDb();
  const modeSource = a.edge ? a.edge.parentConversationId : a.conversation.id;
  return {
    db,
    profileIds: Array.isArray(profileId) ? profileId : [profileId],
    project: a.project,
    hostView: a.project.remoteHostId ? deps.remoteHostView(a.project.remoteHostId) : undefined,
    parentInteractionMode: getConversation(db, modeSource)?.permissionMode
      ?? getCompactionSettings(db).interactionMode,
    mcpServers: a.role?.mcpServers ?? a.conversation.mcpServers ?? undefined,
    isAgentInstalled: deps.isAgentInstalled,
  };
}

/** Newest `usage_limit` notice; with `currentOnly`, only if no prompt or steer is newer. */
function latestNotice(db: Database, conversationId: string, currentOnly: boolean): UsageLimitNotice | undefined {
  const isNotice = `e.type = 'message'
    AND json_extract(e.payload, '$.spawnMarker.kind') = 'usage_limit'
    AND json_extract(e.payload, '$.spawnMarker.usageLimit') IS NOT NULL`;
  const row = db.prepare(
    `SELECT e.type, e.payload FROM events e JOIN sessions s ON s.id = e.session_id
      WHERE s.conversation_id = ? AND ((${isNotice})${currentOnly ? " OR e.type IN ('prompt','steer')" : ''})
      ORDER BY e.ts DESC, e.seq DESC, (e.type = 'message') ASC LIMIT 1`,
  ).get(conversationId) as { type: string; payload: string } | undefined;
  if (!row || row.type !== 'message') return undefined;
  return (JSON.parse(row.payload) as { spawnMarker: SpawnMarker }).spawnMarker.usageLimit;
}

/** Cheap, probe-free: could the server continue this child on another pair? For the parent's hint. */
export function mayAutoResume(db: Database, childId: string, profileId: string): boolean {
  const settings = getCompactionSettings(db);
  if (settings.usageAutoResume === 'off') return false;
  const a = approved(db, childId, profileId);
  return !!a && rotate(a.ids, profileId).length > 0
    && autoResumeAttempt(db, childId) < settings.usageAutoResumeMaxAttempts;
}

export function createAutoResume(deps: AutoResumeDeps) {
  const clock = deps.now ?? Date.now;
  const random = deps.random ?? Math.random;

  function record(conversationId: string, notice: UsageLimitNotice): void {
    deps.recordMarker(conversationId, {
      kind: 'usage_limit', childConversationId: '', text: noticeText(notice), usageLimit: notice,
    });
  }

  /** A child's parent gets a plain copy (no button). Transcript row only. */
  function recordParent(a: Approved, notice: UsageLimitNotice): void {
    if (!a.edge || notice.outcome === 'manual') return;
    deps.recordMarker(a.edge.parentConversationId, {
      kind: 'usage_limit',
      childConversationId: a.conversation.id,
      childTitle: a.conversation.title,
      text: noticeText(notice),
    });
  }

  async function onLimited(
    c: LimitCandidate,
    verdict: Extract<ProbeVerdict, { kind: 'limited' }>,
    now: number,
  ): Promise<string> {
    const db = deps.getDb();
    const row = db.prepare('SELECT agent_model_id AS id FROM sessions WHERE id = ?').get(c.sessionId) as
      | { id: string | null } | undefined;
    const currentId = row?.id;
    if (!currentId) return NOT_RESUMED;
    const a = approved(db, c.conversationId, currentId);
    if (!a) return NOT_RESUMED;

    const settings = deps.getSettings();
    const allowed = (s: CompactionSettings) =>
      s.usageAutoResume === 'all' || (s.usageAutoResume === 'delegates' && !!a.edge);
    const max = settings.usageAutoResumeMaxAttempts;
    const attempt = autoResumeAttempt(db, c.conversationId) + 1;
    const candidates = rotate(a.ids, currentId);

    let outcome: UsageLimitNotice['outcome'] = 'manual';
    let target = currentId;
    let fireAtMs: number | undefined;
    const jitter = () => Math.floor(random() * AUTO_RESUME_JITTER_MS);

    if (candidates.length > 0 && allowed(settings)) {
      if (attempt > max) {
        outcome = 'gave_up';
      } else {
        // Options do not map across agents: never drop a restriction automatically.
        const hasOptions = !!c.options && Object.keys(c.options).length > 0;
        const auto = hasOptions ? candidates.filter((id) => agentOf(id) === agentOf(currentId)) : candidates;
        const picked = auto.length > 0
          ? await selectStartProfile({
            ...selectionInput(deps, a, auto), probeUsageCard: deps.probeUsageCard, alwaysProbeUsage: true,
          })
          : undefined;
        const current = catalogue.getProfile(currentId);
        if (picked?.ok) {
          outcome = 'switching';
          target = picked.profile.id;
          fireAtMs = now + TIMER_MIN_DELAY_MS + jitter();
        } else if (current && profileEnabledForProject(current, a.project, deps.remoteHostView)) {
          const base = verdict.resetsAt === null ? now + DEFAULT_RESET_DELAY_MS : verdict.resetsAt + RESET_GRACE_MS;
          const at = Math.max(now + TIMER_MIN_DELAY_MS, base)
            + WAIT_BACKOFF_MS[Math.min(attempt - 1, WAIT_BACKOFF_MS.length - 1)]! + jitter();
          if (at - now <= Math.min(settings.usageAutoResumeMaxDeferMs, TIMER_MAX_DELAY_MS)) {
            outcome = 'waiting';
            fireAtMs = at;
          }
        }
      }
    }

    // Final re-check. No `await` from here to the insert.
    const fresh = approved(db, c.conversationId, currentId);
    const stoppedAt = fresh ? getStoppedAt(db, c.conversationId) : null;
    const schedules = outcome === 'switching' || outcome === 'waiting';
    if (
      !fresh
      || lastSessionForConversation(db, c.conversationId)?.id !== c.sessionId
      || deps.isBusy(c.conversationId)
      || (stoppedAt != null && stoppedAt >= c.at)
      || db.prepare(
        `SELECT 1 FROM events e JOIN sessions s ON s.id = e.session_id
          WHERE s.conversation_id = ? AND e.type IN ('prompt','steer') AND e.ts > ? LIMIT 1`,
      ).get(c.conversationId, c.at)
      // Roster lock. A target that was never listed (waiting on an off-list main-chat model) is fine.
      || (schedules && (!allowed(deps.getSettings())
        || (!fresh.ids.includes(target) && (target !== currentId || a.ids.includes(target)))))
    ) {
      return SUPERSEDED;
    }

    const snapshot = {
      ...(c.effort ? { effort: c.effort } : {}),
      ...(c.options ? { options: c.options } : {}),
    };
    if (schedules) {
      // Someone already planned a resume: leave it alone.
      let created = false;
      if (!getPendingNonOperatorTimer(db, c.conversationId)) {
        try {
          createTimer(db, {
            conversationId: c.conversationId, origin: 'auto-resume', attempt, profileId: target,
            prompt: resumeText(labelOf(currentId)), fireAtMs: fireAtMs!, ...snapshot,
          });
          created = true;
        } catch (err) {
          if (!/UNIQUE/.test(err instanceof Error ? err.message : '')) throw err;
        }
      }
      if (!created) outcome = 'manual';
    }

    const scheduled = outcome === 'switching' || outcome === 'waiting';
    const notice: UsageLimitNotice = {
      profileId: currentId,
      label: labelOf(currentId),
      outcome,
      ...(verdict.resetsAt !== null ? { resetsAt: verdict.resetsAt } : {}),
      ...(outcome === 'switching' ? { nextLabel: labelOf(target) } : {}),
      ...(scheduled ? { fireAtMs, attempt } : {}),
      ...(scheduled || outcome === 'gave_up' ? { maxAttempts: max } : {}),
      ...snapshot,
    };
    record(c.conversationId, notice);
    recordParent(fresh, notice);
    switch (outcome) {
      case 'switching': return `continuing on ${notice.nextLabel} in about a minute`;
      case 'waiting': return `resuming on ${notice.label} at ${new Date(fireAtMs!).toISOString()}`;
      case 'gave_up': return 'automatic resume attempts are used up';
      default: return NOT_RESUMED;
    }
  }

  /** The current notice and its approved list; undefined when there is nothing to continue. */
  function continuable(conversationId: string) {
    const db = deps.getDb();
    const notice = latestNotice(db, conversationId, true);
    if (!notice) return undefined;
    const a = approved(db, conversationId, notice.profileId);
    return a ? { notice, a, ids: rotate(a.ids, notice.profileId) } : undefined;
  }

  async function options(conversationId: string): Promise<ContinueOption[]> {
    const c = continuable(conversationId);
    if (!c) return [];
    const hasOptions = !!c.notice.options && Object.keys(c.notice.options).length > 0;
    return Promise.all(c.ids.map(async (profileId): Promise<ContinueOption> => {
      const profile = catalogue.getProfile(profileId);
      const result = await selectStartProfile({
        ...selectionInput(deps, c.a, profileId), probeUsageCard: deps.probeUsageCard, alwaysProbeUsage: true,
      });
      const reason = result.ok ? undefined : result.skipped[0]?.reason;
      return {
        profileId,
        label: labelOf(profileId),
        agentType: profile?.agentType ?? '',
        model: profile?.model ?? '',
        ...(reason === 'limited' ? { limited: true } : {}),
        ...(reason && reason !== 'limited' ? { unavailable: MARKER_FRAGMENT[reason] } : {}),
        ...(hasOptions && agentOf(profileId) !== agentOf(c.notice.profileId) ? { dropsOptions: true } : {}),
      };
    }));
  }

  async function continueOn(conversationId: string, profileId: string): Promise<ContinueResult> {
    const db = deps.getDb();
    if (!getConversation(db, conversationId)) return { ok: false, status: 404, error: 'conversation not found' };
    const stale: ContinueResult = { ok: false, status: 409, error: 'this usage-limit notice is no longer current' };
    const busy: ContinueResult = { ok: false, status: 409, error: 'the conversation is busy' };
    if (deps.isBusy(conversationId)) return busy;
    const c = continuable(conversationId);
    if (!c) return stale;
    if (!c.ids.includes(profileId)) return { ok: false, status: 400, error: 'profile is not on the fallback list' };
    // No usage probe: the operator may override a "limited" hint.
    const result = await selectStartProfile(selectionInput(deps, c.a, profileId));
    if (!result.ok) {
      const reason = result.skipped[0]?.reason;
      return { ok: false, status: 400, error: `${labelOf(profileId)} cannot start: ${reason ? MARKER_FRAGMENT[reason] : 'unavailable'}` };
    }
    if (deps.isBusy(conversationId)) return busy;
    const after = continuable(conversationId);
    if (!after) return stale;
    if (!after.ids.includes(profileId)) return { ok: false, status: 400, error: 'profile is not on the fallback list' };
    const { notice } = after;
    const now = clock();
    const sameAgent = agentOf(profileId) === agentOf(notice.profileId);
    const timer = db.transaction(() => {
      cancelPendingNonOperatorTimers(db, conversationId, now);
      return createTimer(db, {
        conversationId, origin: 'auto-resume', attempt: 0, profileId,
        prompt: resumeText(notice.label), fireAtMs: now,
        effort: notice.effort as EffortLevel | undefined,
        options: sameAgent ? notice.options as PromptOptions | undefined : undefined,
      });
    })();
    return { ok: true, timerId: timer.id };
  }

  /** A delivered auto-resume could not start. No raw error text reaches the chat or the push. */
  function deliveryFailed(conversationId: string, profileId: string): void {
    const db = deps.getDb();
    const conversation = getConversation(db, conversationId);
    if (!conversation) return;
    const label = labelOf(profileId);
    try {
      // Keep the failed turn's snapshot so a manual continue can still carry its restrictions.
      const previous = latestNotice(db, conversationId, false);
      // The notice names the model that hit the limit; Continue with … rotates around it.
      const limited = previous?.profileId ?? profileId;
      record(conversationId, {
        profileId: limited, label: labelOf(limited), outcome: 'manual',
        ...(previous?.effort ? { effort: previous.effort } : {}),
        ...(previous?.options ? { options: previous.options } : {}),
      });
    } catch (err) {
      console.warn('[auto-resume] could not record a notice:', redactAll(err instanceof Error ? err.message : String(err)));
    }
    deps.notify({
      tag: `tierwyn:usage:${conversationId}`,
      title: `[usage-watcher] ${conversation.title || conversationId}`,
      body: `[usage-watcher] could not start on ${label}`,
      conversationId,
    });
  }

  return { onLimited, options, continueOn, deliveryFailed };
}

export type AutoResume = ReturnType<typeof createAutoResume>;
