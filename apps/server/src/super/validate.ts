import type { Database } from 'better-sqlite3';
import type {
  AgentProfile,
  AgentUsageAgentView,
  RemoteHostView,
  SuperAgentDto,
  WorkRequestDraft,
  WorkRequestOrigin,
} from '@tierwyn/shared';
import {
  agentSupportsPermissionMode,
  BARE_PROMPT_ADAPTERS,
  DONE_WHEN_MAX_CHARS,
  MAX_PLAN_STEPS,
  NOTES_MAX_CHARS,
} from '@tierwyn/shared';
import { SuperError } from './errors.js';
import { requireGrant } from './access.js';
import { cleanSuperRelPath } from './files.js';
import { getCompactionSettings, getTemplate } from '../repositories/settings.js';
import { getConversation } from '../repositories/conversations.js';
import { getSuperGlobalSettings } from '../repositories/settings.js';
import { listEventsForConversation } from '../repositories/events.js';
import { getMemory } from '../repositories/memories.js';
import { getProject } from '../repositories/projects.js';
import { countSelfProposedSince } from '../repositories/superRequests.js';
import { profileEnabledForProject } from '../profileEnabled.js';
import { buildAgentUsageForAgent, type AgentUsageDeps } from '../routes/agentUsage.js';

export type SuperDecisionCode =
  | 'kill_switch' | 'super_disabled' | 'not_granted' | 'blocked_by_host' | 'insufficient_level'
  | 'limit_open_total' | 'limit_open_project' | 'limit_projects_per_card' | 'limit_self_per_day'
  | 'quota_floor' | 'unknown_template' | 'profile_not_in_template' | 'delegation_not_allowed'
  | 'profile_not_enabled' | 'bypass_only_in_safe_mode' | 'goal_too_long' | 'bad_pointer'
  | 'intent_not_operator' | 'target_not_in_project' | 'target_is_super' | 'stale_target' | 'bad_request'
  | 'too_few_steps' | 'too_many_steps' | 'done_when_required' | 'notes_too_long' | 'hidden_text'
  | 'step_agent_cannot_report';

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

// Anything that renders as nothing: controls except \n and \t, all format characters (bidi, zero-width,
// tags, interlinear anchors), line separators, variation selectors, and blank "letters" such as
// Hangul fillers and the empty braille cell.
const HIDDEN_RE =
  /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\p{Cf}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180F\u2028\u2029\u2060-\u206F\u2800\u3164\uFE00-\uFE0F\uFFA0\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/u;
// The two legitimate uses: emoji joiners, and one presentation selector on an emoji or keycap.
const EMOJI_ZWJ_RE = /(?<=\p{Extended_Pictographic}[\uFE0F\p{Emoji_Modifier}]{0,2})\u200D(?=\p{Extended_Pictographic})/gu;
const EMOJI_VS_RE = /(?<=\p{Extended_Pictographic})[\uFE0E\uFE0F]|(?<=[0-9#*])\uFE0F(?=\u20E3)/gu;

export function hasHiddenText(s: string): boolean {
  return HIDDEN_RE.test(s.replace(EMOJI_ZWJ_RE, '').replace(EMOJI_VS_RE, ''));
}

const STRIP_RE = new RegExp(`${EMOJI_ZWJ_RE.source}|${EMOJI_VS_RE.source}|(${HIDDEN_RE.source})`, 'gu');

/** For text that is passed on rather than refused: agent reports and operator quotes. */
export function stripHiddenText(s: string): string {
  return s.replace(STRIP_RE, (kept: string, hidden?: string) => (hidden === undefined ? kept : ''));
}

/** Content rules for one request: used at proposal, approval and operator edits. */
export function checkText(d: WorkRequestDraft, ordered: boolean, idx?: number): ValidationFailure | null {
  const notes = d.notes ?? '';
  const doneWhen = d.doneWhen ?? '';
  if (d.goal.trim() === '') return fail('bad_request', 'goal is required', idx);
  if (wordCount(d.goal) > 40) return fail('goal_too_long', 'goal exceeds 40 words', idx);
  if (notes.length > NOTES_MAX_CHARS) return fail('notes_too_long', `notes exceed ${NOTES_MAX_CHARS} characters`, idx);
  if (doneWhen.length > DONE_WHEN_MAX_CHARS) {
    return fail('notes_too_long', `doneWhen exceeds ${DONE_WHEN_MAX_CHARS} characters`, idx);
  }
  if (ordered && doneWhen.trim() === '') return fail('done_when_required', 'every plan step needs doneWhen', idx);
  if ([d.goal, doneWhen, notes, d.rationale ?? ''].some(hasHiddenText)) {
    return fail('hidden_text', 'text contains hidden or control characters', idx);
  }
  return null;
}

export function checkSharedNotes(s: string): ValidationFailure | null {
  if (s.length > NOTES_MAX_CHARS) return fail('notes_too_long', `shared notes exceed ${NOTES_MAX_CHARS} characters`);
  if (hasHiddenText(s)) return fail('hidden_text', 'shared notes contain hidden or control characters');
  return null;
}

/** Template, model, usage, safe-mode and target rules: shared by proposal, approval and step release. */
function checkRouting(
  db: Database,
  superAgent: SuperAgentDto,
  d: WorkRequestDraft,
  deps: ValidateDeps,
  ordered: boolean,
  idx?: number,
): ValidationFailure | null {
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
  if (ordered && BARE_PROMPT_ADAPTERS.has(profile.agentType)) {
    return fail('step_agent_cannot_report', 'this agent cannot report a step result', idx);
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
  return null;
}

/** Re-check a waiting step just before it starts. Open-request caps are not rechecked. */
export function checkRelease(
  db: Database,
  superAgent: SuperAgentDto,
  d: WorkRequestDraft,
  deps: ValidateDeps,
): ValidationFailure | null {
  if (getSuperGlobalSettings(db).killSwitch || superAgent.settings.killSwitch) {
    return fail('kill_switch', 'kill switch is on');
  }
  if (!superAgent.enabled) return fail('super_disabled', 'Coordinator is disabled');
  try {
    requireGrant(db, superAgent.id, d.projectId, 'request');
  } catch (e) {
    const code = grantCode(e);
    if (code) return fail(code, code);
    throw e;
  }
  return checkRouting(db, superAgent, d, deps, true);
}

/** Open-request slots in use. A live plan takes one, plus one per project it touches. */
function occupiedSlots(db: Database, superId: string, excludeCardId?: string): { total: number; perProject: Map<string, number> } {
  const rows = db.prepare(
    `SELECT r.card_id AS cardId, r.project_id AS projectId, r.status, c.ordered,
            (c.status = 'proposed' OR c.plan_state IN ('running','paused')) AS live
       FROM super_work_requests r JOIN super_cards c ON c.id = r.card_id
      WHERE r.super_id = ?`,
  ).all(superId) as { cardId: string; projectId: string; status: string; ordered: number; live: number | null }[];
  let total = 0;
  const perProject = new Map<string, number>();
  const plans = new Set<string>();
  const planProjects = new Set<string>();
  const take = (projectId: string) => perProject.set(projectId, (perProject.get(projectId) ?? 0) + 1);
  for (const r of rows) {
    if (r.cardId === excludeCardId) continue;
    if (r.ordered) {
      if (!r.live) continue;
      if (!plans.has(r.cardId)) { plans.add(r.cardId); total++; }
      const key = `${r.cardId}:${r.projectId}`;
      if (!planProjects.has(key)) { planProjects.add(key); take(r.projectId); }
    } else if (r.status === 'open' || r.status === 'stuck' || r.status === 'proposed') {
      total++;
      take(r.projectId);
    }
  }
  return { total, perProject };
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
  i: {
    conversationId: string;
    origin: WorkRequestOrigin;
    drafts: WorkRequestDraft[];
    ordered?: boolean;
    sharedNotes?: string;
  },
  deps: ValidateDeps,
  opts?: { atApproval?: boolean; excludeCardId?: string },
): ValidationFailure | null {
  if (getSuperGlobalSettings(db).killSwitch || superAgent.settings.killSwitch) {
    return fail('kill_switch', 'kill switch is on');
  }
  if (!superAgent.enabled) return fail('super_disabled', 'Coordinator is disabled');

  const drafts = i.drafts;
  if (drafts.length === 0) return fail('bad_request', 'at least one request is required');

  const ordered = i.ordered === true;
  if (ordered && drafts.length < 2) return fail('too_few_steps', 'a plan needs at least two steps');
  if (ordered && drafts.length > MAX_PLAN_STEPS) {
    return fail('too_many_steps', `a plan has at most ${MAX_PLAN_STEPS} steps`);
  }
  const notesFail = checkSharedNotes(i.sharedNotes ?? '');
  if (notesFail) return notesFail;

  const distinct = new Set(drafts.map((d) => d.projectId));
  if ((!ordered && distinct.size !== drafts.length) || distinct.size > superAgent.settings.limits.maxProjectsPerCard) {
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

  const occupied = occupiedSlots(db, superAgent.id, opts?.excludeCardId);
  if (occupied.total + (ordered ? 1 : drafts.length) > superAgent.settings.limits.maxOpenRequests) {
    return fail('limit_open_total', 'open request cap reached');
  }
  for (let idx = 0; idx < drafts.length; idx++) {
    const d = drafts[idx]!;
    const existing = occupied.perProject.get(d.projectId) ?? 0;
    const incoming = ordered ? 1 : drafts.filter((x) => x.projectId === d.projectId).length;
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
    const contentFail = checkText(d, ordered, idx) ?? checkRouting(db, superAgent, d, deps, ordered, idx);
    if (contentFail) return contentFail;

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
        // The path is copied into the agent's prompt, so it must stay on its line.
        if (typeof p.path !== 'string' || hasHiddenText(p.path) || /[\n\t]/.test(p.path)) {
          return fail('bad_pointer', 'file pointer path contains newlines or control characters', idx);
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
