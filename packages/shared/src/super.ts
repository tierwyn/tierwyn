import type { AgentUsageAgentView, SpawnEdgeOutcome } from './domain.js';
import { ISOLATED_ADAPTERS, ISOLATED_WORKSPACE_WIPE, type IsolatedAdapterSpec } from './isolation.js';
import { RULES_MAX_BYTES } from './operatorRules.js';

export type SuperLevel = 'observe' | 'request';

export const DEFAULT_SUPER_NAME = 'Coordinator';

export const DEFAULT_SUPER_MASKS: readonly string[] = ['.env*', '*.pem', '*.key', 'id_*', 'data/', '*.db'];

export const SUPER_ALWAYS_MASKS: readonly string[] = ['.git/config'];

/** Injected cap for <workspace>/STATE.md (spec §10 L1). */
export const SUPER_STATE_MAX_BYTES = 4096;
/** Decisions shown in the fresh-start digest (D2). */
export const SUPER_DIGEST_DECISIONS = 20;
/** Inbox idle this long → next Super session starts fresh with the tail injected. */
export const SUPER_IDLE_RESET_MS = 60 * 60_000;
/** Occupancy at/over this on the last Super session → next session is compacted. */
export const SUPER_COMPACT_AT_TOKENS = 100_000;
export const SUPER_TAIL_MESSAGES = 6;
export const SUPER_TAIL_ITEM_CHARS = 600;
export const SUPER_TAIL_MAX_BYTES = 4096;

export interface SuperLimits {
  maxOpenRequests: number;
  maxOpenPerProject: number;
  maxProjectsPerCard: number;
  maxSelfProposedPerDay: number;
  quotaFloorPct: number;
}

export interface SuperSettings {
  limits: SuperLimits;
  stuckTimeoutHours: number;
  cardTtlHours: number;
  continueWithinDays: number;
  /** Inbox idle minutes before next Super session resets fresh (0 = always fresh; 0..1440). */
  idleResetMinutes: number;
  /** Number of recent inbox messages injected on fresh reset (0 = no tail; 0..20). */
  tailMessages: number;
  masks: string[];
  killSwitch: boolean;
  /** Automatically approve and dispatch work-request cards without waiting for an approval card. */
  autoApproveWorkRequests: boolean;
  /** Let auto-approve cover a single-request card with notes when Jev finds nothing risky (note text goes to TypeSafe). */
  jevNoteCheck: boolean;
  /** Operator-written standing rules for this Coordinator ('' = none, ≤ RULES_MAX_BYTES). */
  rules: string;
}

export const SUPER_SETTINGS_DEFAULTS: SuperSettings = {
  limits: {
    maxOpenRequests: 5,
    maxOpenPerProject: 2,
    maxProjectsPerCard: 5,
    maxSelfProposedPerDay: 10,
    quotaFloorPct: 85,
  },
  stuckTimeoutHours: 6,
  cardTtlHours: 24,
  continueWithinDays: 7,
  idleResetMinutes: 60,
  tailMessages: SUPER_TAIL_MESSAGES,
  masks: [...DEFAULT_SUPER_MASKS],
  killSwitch: false,
  autoApproveWorkRequests: false,
  jevNoteCheck: false,
  rules: '',
};

export interface SuperAgentDto {
  id: string;
  name: string;
  enabled: boolean;
  projectId: string;
  conversationId: string | null;
  profileId: string | null;
  settings: SuperSettings;
  createdAt: number;
}

export interface SuperGlobalSettings {
  killSwitch: boolean;
  allowOtherAgents: boolean;
  /** ms epoch of the last confirmed turn-on; null when off / never. */
  ackAt: number | null;
  /** Server-internal: once true, boot ensureDefaultSuper will not recreate a deleted Super. */
  defaultCreated: boolean;
}

export const SUPER_GLOBAL_DEFAULTS: SuperGlobalSettings = {
  killSwitch: false,
  allowOtherAgents: false,
  ackAt: null,
  defaultCreated: false,
};

export const SUPER_OTHER_AGENTS_CONFIRM = 'allow other coordinators';

export type SuperAdapterSpec = IsolatedAdapterSpec;

export const SUPER_ADAPTERS: Readonly<Record<string, IsolatedAdapterSpec>> = Object.fromEntries(
  Object.entries(ISOLATED_ADAPTERS).filter(([, spec]) => spec.superCapable),
);

export const SUPER_WORKSPACE_WIPE = ISOLATED_WORKSPACE_WIPE;

export function superAgentAllowed(
  agentType: string | undefined,
  global: Pick<SuperGlobalSettings, 'allowOtherAgents'>,
): boolean {
  if (!agentType || !Object.hasOwn(SUPER_ADAPTERS, agentType)) return false;
  return agentType === 'claude-code' || global.allowOtherAgents;
}

export function sanitiseSuperGlobal(raw: unknown): SuperGlobalSettings {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  return {
    killSwitch: typeof r.killSwitch === 'boolean' ? r.killSwitch : false,
    allowOtherAgents: typeof r.allowOtherAgents === 'boolean' ? r.allowOtherAgents : false,
    ackAt: typeof r.ackAt === 'number' && Number.isFinite(r.ackAt) ? r.ackAt : null,
    defaultCreated: typeof r.defaultCreated === 'boolean' ? r.defaultCreated : false,
  };
}

export interface SuperAgentListItem extends SuperAgentDto {
  grantCount: number;
  /** Usable grants (host-blocked ones excluded): all, and those that allow delegation. */
  readCount: number;
  delegateCount: number;
  needsYou: number;
  live: boolean;
}

export interface SuperAgentsListResponse {
  agents: SuperAgentListItem[];
  global: SuperGlobalSettings;
  sandboxReady: { ok: boolean; reason?: string };
}

export interface SuperGrantDto {
  id: string;
  superId: string;
  targetKind: 'project';
  targetId: string;
  level: SuperLevel;
  createdAt: number;
}

export interface SuperExposureRow {
  projectId: string;
  projectName: string;
  hostId: string | null;
  hostName: string | null;
  level: SuperLevel | null;
  hostOptIn: boolean | null;
  blocked: 'host_opt_in' | null;
}

export interface SuperSettingsResponse {
  super: SuperAgentDto;
  sandboxReady: { ok: boolean; reason?: string };
}

export type WorkRequestStatus =
  | 'proposed' | 'rejected' | 'expired' | 'waiting' | 'open' | 'stuck' | 'settled' | 'cancelled';
export type WorkRequestOrigin = 'operator_asked' | 'super_proposed';

export type SuperPointer =
  | { kind: 'file'; projectId: string; path: string }
  | { kind: 'conversation'; id: string }
  | { kind: 'memory'; id: number };

export interface WorkRequestDraft {
  projectId: string;
  mode: 'new' | 'existing';
  targetConversationId?: string;
  goal: string;
  intentQuote: string;
  pointers: SuperPointer[];
  templateName?: string;
  profileId: string;
  designation?: string;
  delegation: boolean;
  rationale: string;
  doneWhen?: string;
  notes?: string;
  /** Plan steps: check with the operator before the next step. */
  pauseAfter?: boolean;
}

export const MAX_PLAN_STEPS = 8;
export const NOTES_MAX_CHARS = 4000;
export const DONE_WHEN_MAX_CHARS = 300;
export const REPORT_SUMMARY_MAX_CHARS = 2000;

export type StepOutcome = 'done' | 'blocked' | 'failed' | 'unconfirmed';
export type PlanState = 'running' | 'paused' | 'done' | 'stopped';
export type PauseReason =
  | 'failed' | 'blocked' | 'unconfirmed' | 'check_requested' | 'kill_switch' | 'disabled'
  | 'access_removed' | 'quota' | 'cannot_start';

export const PAUSE_REASON_TEXT: Record<PauseReason, string> = {
  failed: 'The step failed.',
  blocked: 'The agent could not finish the step.',
  unconfirmed: 'The step stopped without confirming it was done.',
  check_requested: 'You asked to check this step before the next one.',
  kill_switch: 'The emergency stop was turned on.',
  disabled: 'The Coordinator was disabled.',
  access_removed: 'Access to the project was removed.',
  quota: 'The model is at its usage limit.',
  cannot_start: 'The next step cannot be started (check its model, template or target chat).',
};

export interface WorkRequestDto extends WorkRequestDraft {
  id: string;
  superId: string;
  cardId: string;
  requestingConversationId: string;
  origin: WorkRequestOrigin;
  status: WorkRequestStatus;
  operatorSteppedIn: boolean;
  resultSummary: string | null;
  createdAt: number;
  decidedAt: number | null;
  dispatchedAt: number | null;
  settledAt: number | null;
  notifiedAt: number | null;
  stepIndex: number;
  doneWhen: string;
  notes: string;
  pauseAfter: boolean;
  /** Set only on plan steps, when the step is released to run. */
  releasedAt: number | null;
  attempt: number;
  outcome: StepOutcome | null;
  outcomeBy: 'agent' | 'server' | 'operator' | null;
  reportedOutcome: 'done' | 'blocked' | null;
  reportedSummary: string | null;
  outcomeReportedAt: number | null;
}

/** What a step last said. A report made before its settled result is stale; one made after it counts. */
export function stepReport(
  r: Pick<WorkRequestDto, 'settledAt' | 'outcomeReportedAt' | 'reportedSummary' | 'resultSummary'>,
): string | null {
  const current = r.settledAt == null || (r.outcomeReportedAt ?? 0) > r.settledAt;
  return (current ? r.reportedSummary : null) ?? r.resultSummary;
}

export interface SuperCardDto {
  id: string;
  superId: string;
  conversationId: string;
  origin: WorkRequestOrigin;
  status: 'proposed' | 'approved' | 'rejected' | 'expired';
  expiresAt: number;
  createdAt: number;
  ordered: boolean;
  sharedNotes: string;
  revision: number;
  planState: PlanState | null;
  pauseReason: PauseReason | null;
  /** Approved by the server, not by an operator click. */
  autoApproved: boolean;
  /** Fixed text saying why the note check left the card waiting. */
  holdReason: string | null;
  requests: WorkRequestDto[];
}

function intInRange(v: unknown, min: number, max: number, dflt: number): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return dflt;
  const n = Math.floor(v);
  return n >= min && n <= max ? n : dflt;
}

function clampIntInRange(v: unknown, min: number, max: number, dflt: number): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return dflt;
  const n = Math.floor(v);
  return Math.max(min, Math.min(max, n));
}

function sanitiseMasks(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [...SUPER_SETTINGS_DEFAULTS.masks];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const s = item.trim();
    if (!s || s.length > 128) continue;
    out.push(s);
    if (out.length >= 64) break;
  }
  return out;
}

function sanitiseRulesText(raw: unknown): string {
  const s = typeof raw === 'string' ? raw.trim() : '';
  return new TextEncoder().encode(s).length <= RULES_MAX_BYTES ? s : '';
}

export function sanitiseSuperSettings(raw: unknown): SuperSettings {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const d = SUPER_SETTINGS_DEFAULTS;
  const lim = (r.limits && typeof r.limits === 'object' ? r.limits : {}) as Record<string, unknown>;
  return {
    limits: {
      maxOpenRequests: intInRange(lim.maxOpenRequests, 1, 100, d.limits.maxOpenRequests),
      maxOpenPerProject: intInRange(lim.maxOpenPerProject, 1, 100, d.limits.maxOpenPerProject),
      maxProjectsPerCard: intInRange(lim.maxProjectsPerCard, 1, 100, d.limits.maxProjectsPerCard),
      maxSelfProposedPerDay: intInRange(lim.maxSelfProposedPerDay, 1, 100, d.limits.maxSelfProposedPerDay),
      quotaFloorPct: intInRange(lim.quotaFloorPct, 1, 100, d.limits.quotaFloorPct),
    },
    stuckTimeoutHours: intInRange(r.stuckTimeoutHours, 0, 720, d.stuckTimeoutHours),
    cardTtlHours: intInRange(r.cardTtlHours, 1, 720, d.cardTtlHours),
    continueWithinDays: intInRange(r.continueWithinDays, 0, 365, d.continueWithinDays),
    idleResetMinutes: clampIntInRange(r.idleResetMinutes, 0, 1440, d.idleResetMinutes),
    tailMessages: clampIntInRange(r.tailMessages, 0, 20, d.tailMessages),
    masks: sanitiseMasks(r.masks),
    killSwitch: typeof r.killSwitch === 'boolean' ? r.killSwitch : d.killSwitch,
    autoApproveWorkRequests: typeof r.autoApproveWorkRequests === 'boolean'
      ? r.autoApproveWorkRequests
      : d.autoApproveWorkRequests,
    jevNoteCheck: typeof r.jevNoteCheck === 'boolean' ? r.jevNoteCheck : d.jevNoteCheck,
    rules: sanitiseRulesText(r.rules),
  };
}

function normaliseRel(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/^\.\//, '');
}

function globToRe(pat: string): RegExp {
  const escaped = pat.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*+/g, '[^/]*');
  return new RegExp(`^${escaped}$`);
}

function segments(p: string): string[] {
  return p.split('/').filter((s) => s.length > 0 && s !== '.');
}

function matchesOne(path: string, pattern: string): boolean {
  const pat = normaliseRel(pattern);
  if (!pat) return false;
  const segs = segments(path);
  if (pat.endsWith('/')) {
    const name = pat.slice(0, -1);
    if (!name) return false;
    const re = globToRe(name);
    return segs.some((s) => re.test(s));
  }
  if (pat.includes('/')) {
    const pSegs = segments(pat);
    if (pSegs.length === 0 || segs.length < pSegs.length) return false;
    const tail = segs.slice(segs.length - pSegs.length);
    return pSegs.every((ps, i) => globToRe(ps).test(tail[i]!));
  }
  const base = segs.length === 0 ? path : segs[segs.length - 1]!;
  return globToRe(pat).test(base);
}

export function matchesSuperMask(relPath: string, masks: readonly string[]): boolean {
  const path = normaliseRel(relPath);
  return masks.some((m) => matchesOne(path, m));
}

export interface AtlasConversation {
  id: string;
  title: string;
  status: 'live' | 'idle' | 'stopped' | 'archived';
  lastActivityAt: number;
  description: string | null;
  designation: string | null;
  parentId: string | null;
}

export interface AtlasProject {
  projectId: string;
  name: string;
  level: SuperLevel;
  host: { id: string | null; name: string | null; connected: boolean };
  conversations: AtlasConversation[];
  openTasks: { id: string; title: string; status: string; stale: boolean }[];
  pendingTimers: { conversationId: string; fireAt: number }[];
  schedules: { id: string; name: string; enabled: boolean; nextFireAt: number | null }[];
  spawnOutcomes: { childConversationId: string; outcome: SpawnEdgeOutcome | null; status: string }[];
  git: { branch: string | null; dirty: number; ahead?: number; behind?: number } | { error: string };
  memoryCount: number;
  /** Present only when this remote project's usable catalogue set differs from the hub set. */
  profileIds?: string[];
}

export interface AtlasProfile {
  id: string;
  label: string;
  agentType: string;
  permissionCapable: boolean;
}

export interface AtlasRole {
  template: string;
  role: string;
  profileId: string;
}

export interface SuperAtlas {
  generatedAt: number;
  projects: AtlasProject[];
  quotas: AgentUsageAgentView[];
  profiles: AtlasProfile[];
  roles: AtlasRole[];
}

export type NeedsYouKind =
  | 'pending_card'
  | 'paused_plan'
  | 'stuck_request'
  | 'waiting_interaction'
  | 'errored_child'
  | 'stale_task'
  | 'settled_while_disabled';

export const NEEDS_YOU_ORDER: readonly NeedsYouKind[] = [
  'pending_card',
  'paused_plan',
  'stuck_request',
  'waiting_interaction',
  'errored_child',
  'stale_task',
  'settled_while_disabled',
];

/** Kinds the operator may clear from Needs you without resolving the underlying item. */
export const DISMISSABLE_NEEDS_YOU_KINDS: readonly NeedsYouKind[] = [
  'stuck_request',
  'errored_child',
  'stale_task',
];

export interface NeedsYouItem {
  kind: NeedsYouKind;
  refId: string;
  projectId: string | null;
  conversationId: string | null;
  title: string;
  since: number;
  /** Short label of what the operator must do (e.g. "Answer question"). */
  action: string;
  /** One-line context for the action (question text, error outcome, staleness). */
  detail: string | null;
}

export interface NeedsYouDto {
  superId: string;
  items: NeedsYouItem[];
  counts: Record<NeedsYouKind, number>;
}
