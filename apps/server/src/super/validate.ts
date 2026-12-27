import type { Database } from 'better-sqlite3';
import type {
  AgentProfile,
  AgentUsageAgentView,
  RemoteHostView,
  SuperAgentDto,
  WorkRequestDraft,
  WorkRequestOrigin,
} from '@tierwyn/shared';
import { agentSupportsPermissionMode } from '@tierwyn/shared';
import { SuperError } from './errors.js';
import { requireGrant } from './access.js';
import { cleanSuperRelPath } from './files.js';
import { getCompactionSettings, getTemplate } from '../repositories/settings.js';
import { getConversation } from '../repositories/conversations.js';
import { getSuperGlobalSettings } from '../repositories/settings.js';
import { listEventsForConversation } from '../repositories/events.js';
import { getMemory } from '../repositories/memories.js';
import { getProject } from '../repositories/projects.js';
import { listRequests, countSelfProposedSince } from '../repositories/superRequests.js';
import { profileEnabledForProject } from '../profileEnabled.js';
import { buildAgentUsageForAgent, type AgentUsageDeps } from '../routes/agentUsage.js';

export type SuperDecisionCode =
  | 'kill_switch' | 'super_disabled' | 'not_granted' | 'blocked_by_host' | 'insufficient_level'
  | 'limit_open_total' | 'limit_open_project' | 'limit_projects_per_card' | 'limit_self_per_day'
  | 'quota_floor' | 'unknown_template' | 'profile_not_in_template' | 'delegation_not_allowed'
  | 'profile_not_enabled' | 'bypass_only_in_safe_mode' | 'goal_too_long' | 'bad_pointer'
  | 'intent_not_operator' | 'target_not_in_project' | 'target_is_super' | 'stale_target' | 'bad_request';

export type ValidationFailure = { code: SuperDecisionCode; message: string; draftIndex?: number };

export const LIMIT_CODES: ReadonlySet<SuperDecisionCode> = new Set([
  'limit_open_total',
  'limit_open_project',
  'limit_projects_per_card',
  'limit_self_per_day',
  'quota_floor',
]);

export interface ValidateDeps {
  quotaPct(profileId: string): number | undefined;
  now(): number;
  catalogue: { getProfile(id: string): AgentProfile | undefined };
  remoteHostView?: (id: string) => RemoteHostView | undefined;
}

function fail(code: SuperDecisionCode, message: string, draftIndex?: number): ValidationFailure {
  return draftIndex === undefined ? { code, message } : { code, message, draftIndex };
}

function grantCode(e: unknown): SuperDecisionCode | null {
  if (!(e instanceof SuperError)) return null;
  if (e.code === 'not_granted' || e.code === 'blocked_by_host' || e.code === 'insufficient_level') {
    return e.code;
  }
  return null;
}

function isOperatorPrompt(ev: { type: string; sender?: string; payload: unknown }): boolean {
  if (ev.type !== 'prompt' || ev.sender !== 'user') return false;
  const p = (ev.payload && typeof ev.payload === 'object' ? ev.payload : {}) as Record<string, unknown>;
  const source = p.source;
  if (source !== undefined && source !== 'user') return false;
  if (p.schedule !== undefined || p.superRequest !== undefined) return false;
  return typeof p.text === 'string';
}

function isNonOperatorPrompt(ev: { type: string; sender?: string; payload: unknown }): boolean {
  if (ev.type !== 'prompt' && ev.type !== 'steer') return false;
  return !isOperatorPrompt(ev);
}

function normaliseWs(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

function minQuoteSlice(latestLen: number): number {
  return Math.min(80, Math.max(12, Math.ceil(0.3 * latestLen)));
}

function quoteIsOperatorIntent(db: Database, conversationId: string, quote: string): boolean {
  const events = listEventsForConversation(db, conversationId);
  let latestIdx = -1;
  for (let i = 0; i < events.length; i++) {
    if (isOperatorPrompt(events[i]!)) latestIdx = i;
  }
  if (latestIdx < 0) return false;
  for (let i = latestIdx + 1; i < events.length; i++) {
    if (isNonOperatorPrompt(events[i]!)) return false;
  }
  const latest = normaliseWs((events[latestIdx]!.payload as { text: string }).text);
  const q = normaliseWs(quote);
  if (!q || !latest) return false;
  if (q === latest) return true;
  if (q.length < minQuoteSlice(latest.length)) return false;
  return latest.includes(q);
}

function wordCount(s: string): number {
  return s.trim() === '' ? 0 : s.trim().split(/\s+/).length;
}

const FIELD_MAX = 4096;

function tooLong(...fields: string[]): boolean {
  return fields.some((s) => s.length > FIELD_MAX);
}

export function maxUsedPct(view: AgentUsageAgentView | undefined): number | undefined {
  if (!view?.groups?.length) return undefined;
  let max: number | undefined;
  for (const g of view.groups) {
    for (const n of [g.fiveHourPct, g.sevenDayPct, g.monthlyPct]) {
      if (typeof n === 'number' && Number.isFinite(n) && (max === undefined || n > max)) max = n;
    }
  }
  return max;
}

/** Cached usage snapshot → per-profile pct. Probe failure / missing data → undefined (pass). */
export async function loadQuotaPct(
  usage: AgentUsageDeps | undefined,
  getProfile: (id: string) => AgentProfile | undefined,
): Promise<(profileId: string) => number | undefined> {
  if (!usage) return () => undefined;
  try {
    const views = await buildAgentUsageForAgent(usage);
    return (profileId) => {
      const p = getProfile(profileId);
      if (!p) return undefined;
      return maxUsedPct(views.find((v) => v.agentType === p.agentType));
    };
  } catch {
    return () => undefined;
  }
}

export function validateProposal(
  db: Database,
  superAgent: SuperAgentDto,
  i: { conversationId: string; origin: WorkRequestOrigin; drafts: WorkRequestDraft[] },
  deps: ValidateDeps,
  opts?: { atApproval?: boolean; excludeCardId?: string },
): ValidationFailure | null {
  if (getSuperGlobalSettings(db).killSwitch || superAgent.settings.killSwitch) {
    return fail('kill_switch', 'kill switch is on');
  }
  if (!superAgent.enabled) return fail('super_disabled', 'Coordinator is disabled');

  const drafts = i.drafts;
  if (drafts.length === 0) return fail('bad_request', 'at least one request is required');

  const projectIds = drafts.map((d) => d.projectId);
  const distinct = new Set(projectIds);
  if (distinct.size !== drafts.length || distinct.size > superAgent.settings.limits.maxProjectsPerCard) {
    return fail('limit_projects_per_card', 'too many or duplicate projects on this card');
  }

  for (let idx = 0; idx < drafts.length; idx++) {
    const d = drafts[idx]!;
    try {
      requireGrant(db, superAgent.id, d.projectId, 'request');
    } catch (e) {
      const code = grantCode(e);
      if (code) return fail(code, code, idx);
      throw e;
    }
  }

  const exclude = opts?.excludeCardId;
  const occupying = listRequests(db, superAgent.id, { status: ['open', 'stuck', 'proposed'] })
    .filter((r) => r.cardId !== exclude);
  const openTotal = occupying.length + drafts.length;
  if (openTotal > superAgent.settings.limits.maxOpenRequests) {
    return fail('limit_open_total', 'open request cap reached');
  }
  for (let idx = 0; idx < drafts.length; idx++) {
    const d = drafts[idx]!;
    const existing = occupying.filter((r) => r.projectId === d.projectId).length;
    const incoming = drafts.filter((x) => x.projectId === d.projectId).length;
    if (existing + incoming > superAgent.settings.limits.maxOpenPerProject) {
      return fail('limit_open_project', 'per-project open cap reached', idx);
    }
  }

  for (let idx = 0; idx < drafts.length; idx++) {
    const d = drafts[idx]!;
    if (d.goal.trim() === '') return fail('bad_request', 'goal is required', idx);
    if (tooLong(d.goal, d.rationale ?? '', d.intentQuote ?? '')) {
      return fail('bad_request', 'goal, rationale, or intent quote exceeds 4 KiB', idx);
    }
  }

  if (i.origin === 'super_proposed' && !opts?.atApproval) {
    const since = deps.now() - 24 * 60 * 60 * 1000;
    if (countSelfProposedSince(db, superAgent.id, since, opts?.excludeCardId) >= superAgent.settings.limits.maxSelfProposedPerDay) {
      return fail('limit_self_per_day', 'daily self-proposal cap reached');
    }
    for (let idx = 0; idx < drafts.length; idx++) {
      if (drafts[idx]!.intentQuote.trim() !== '') {
        return fail('bad_request', 'self-proposed requests must not carry an intent quote', idx);
      }
    }
  }

  if (i.origin === 'operator_asked' && !opts?.atApproval) {
    for (let idx = 0; idx < drafts.length; idx++) {
      if (!quoteIsOperatorIntent(db, i.conversationId, drafts[idx]!.intentQuote)) {
        return fail(
          'intent_not_operator',
          'intentQuote must be copied verbatim from the operator\'s LATEST message (even if it is a short reply like "1" or "yes"); keep the full ask in goal',
          idx,
        );
      }
    }
  }

  for (let idx = 0; idx < drafts.length; idx++) {
    const d = drafts[idx]!;
    if (wordCount(d.goal) > 40) return fail('goal_too_long', 'goal exceeds 40 words', idx);

    if (d.templateName) {
      const tmpl = getTemplate(db, d.templateName);
      if (!tmpl) return fail('unknown_template', 'unknown template', idx);
      if (!tmpl.roles.some((r) => r.profileId === d.profileId)) {
        return fail('profile_not_in_template', 'profile is not in the template roster', idx);
      }
      if (d.delegation && tmpl.roles.length === 0) {
        return fail('delegation_not_allowed', 'template does not allow spawn', idx);
      }
    } else if (d.delegation) {
      return fail('delegation_not_allowed', 'delegation requires a template', idx);
    }

    const profile = deps.catalogue.getProfile(d.profileId);
    const project = getProject(db, d.projectId);
    if (!profile || !profileEnabledForProject(profile, project, deps.remoteHostView)) {
      return fail('profile_not_enabled', 'profile is not enabled for this project', idx);
    }

    const used = deps.quotaPct(d.profileId);
    if (typeof used === 'number' && used >= superAgent.settings.limits.quotaFloorPct) {
      return fail('quota_floor', 'quota is at or above the floor', idx);
    }

    const mode = getCompactionSettings(db).interactionMode;
    if (mode !== 'bypass' && !agentSupportsPermissionMode(profile.agentType)) {
      return fail('bypass_only_in_safe_mode', 'bypass-only agent blocked by safe mode', idx);
    }

    if (d.mode === 'existing') {
      const target = d.targetConversationId ? getConversation(db, d.targetConversationId) : undefined;
      if (!target) return fail('target_not_in_project', 'target conversation missing', idx);
      if (target.projectId === superAgent.projectId) return fail('target_is_super', 'cannot continue the Coordinator conversation', idx);
      if (target.projectId !== d.projectId) return fail('target_not_in_project', 'target is not in the project', idx);
      if (target.parentConversationId) return fail('bad_request', 'cannot continue a child conversation', idx);
      if (target.kind === 'schedule_home') return fail('bad_request', 'cannot continue a schedule home', idx);
      if (getProject(db, target.projectId)?.system) return fail('target_is_super', 'cannot continue a system conversation', idx);
      const days = superAgent.settings.continueWithinDays;
      if (days > 0 && target.updatedAt < deps.now() - days * 24 * 60 * 60 * 1000) {
        return fail('stale_target', 'target conversation is stale', idx);
      }
    }

    const pointers = d.pointers ?? [];
    if (pointers.length > 20) return fail('bad_pointer', 'too many pointers', idx);
    for (const p of pointers) {
      if (!p || typeof p !== 'object') return fail('bad_pointer', 'pointer must be an object', idx);
      if (p.kind === 'file') {
        try {
          requireGrant(db, superAgent.id, p.projectId, 'observe');
          cleanSuperRelPath(p.path);
        } catch {
          return fail('bad_pointer', 'file pointer is not readable', idx);
        }
      } else if (p.kind === 'conversation') {
        const conv = getConversation(db, p.id);
        if (!conv) return fail('bad_pointer', 'conversation pointer missing', idx);
        try {
          requireGrant(db, superAgent.id, conv.projectId, 'observe');
        } catch {
          return fail('bad_pointer', 'conversation is not in a granted project', idx);
        }
      } else if (p.kind === 'memory') {
        const mem = getMemory(db, p.id);
        if (!mem) return fail('bad_pointer', 'memory pointer missing', idx);
        try {
          requireGrant(db, superAgent.id, mem.projectId, 'observe');
        } catch {
          return fail('bad_pointer', 'memory is not in a granted project', idx);
        }
      } else {
        return fail('bad_pointer', 'unknown pointer kind', idx);
      }
    }
  }

  return null;
}
