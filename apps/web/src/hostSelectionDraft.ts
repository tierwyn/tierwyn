import {
  AGENT_DISPLAY_NAMES,
  agentDisplayName,
  hostAgentAllowed,
  hostOffersProfile,
  isRemoteCapableAgentType,
  profileAvailableOnHost,
  type AgentProfile,
  type HostAgentSelection,
  type NodeAgentInfo,
  type RemoteHostView,
  type SelectionIssue,
} from '@tierwyn/shared';

export type HostSelectionMode = 'everything' | 'choose';

export interface HostSelectionProfileDraft {
  id: string;
  label: string;
  checked: boolean;
  reportedByHost: boolean;
  unknown?: boolean;
  /** Hub-disabled catalogue row; selecting it enables the profile for this host only (D9). */
  hostOnly?: boolean;
}

export interface HostSelectionAgentDraft {
  type: string;
  label: string;
  allowed: boolean;
  checked: boolean;
  /** Unallowed types cannot be newly selected. A drifted checked row stays enabled so Save can drop it. */
  disabled: boolean;
  hint?: string;
  status: 'ready' | 'not_logged_in' | 'not_installed' | 'unallowed';
  modelsMode: 'all' | 'pick';
  profiles: HostSelectionProfileDraft[];
}

export interface HostSelectionDraft {
  mode: HostSelectionMode;
  agents: HostSelectionAgentDraft[];
}

function agentStatus(allowed: boolean, info: NodeAgentInfo | undefined): HostSelectionAgentDraft['status'] {
  if (!allowed) return 'unallowed';
  if (!info?.installed) return 'not_installed';
  if (info.loggedIn === false) return 'not_logged_in';
  return 'ready';
}

function reportedByHost(hello: RemoteHostView['hello'], type: string, model: string): boolean {
  const models = hello.models?.[type];
  if (!models?.length) return false;
  const want = model.toLowerCase();
  return models.some((m) => m.toLowerCase() === want);
}

function editorTypes(hello: RemoteHostView['hello']): string[] {
  const types = new Set<string>();
  for (const type of Object.keys(AGENT_DISPLAY_NAMES)) {
    if (isRemoteCapableAgentType(type)) types.add(type);
  }
  for (const type of Object.keys(hello.agents ?? {})) {
    if (isRemoteCapableAgentType(type)) types.add(type);
  }
  return [...types].sort();
}

export function draftFromHost(
  host: Pick<RemoteHostView, 'hello' | 'selection'>,
  catalogue: AgentProfile[],
): HostSelectionDraft {
  const sel = host.selection ?? null;
  const mode: HostSelectionMode = sel == null ? 'everything' : 'choose';
  const agents: HostSelectionAgentDraft[] = editorTypes(host.hello).map((type) => {
    const info = host.hello.agents?.[type];
    const allowed = hostAgentAllowed(info);
    const selected = sel == null
      ? allowed
      : sel.agents != null ? sel.agents.includes(type) : allowed;
    const picked = sel?.profiles?.[type];
    const modelsMode: 'all' | 'pick' = picked != null ? 'pick' : 'all';
    const known = catalogue.filter((p) => p.agentType === type);
    const seen = new Set(known.map((p) => p.id));
    const profiles: HostSelectionProfileDraft[] = known.map((p) => {
      const hostOnly = !p.enabled || Boolean((p as { hostOnly?: boolean }).hostOnly);
      return {
        id: p.id,
        label: p.label,
        checked: picked != null ? picked.includes(p.id) : !hostOnly,
        reportedByHost: reportedByHost(host.hello, type, p.model),
        ...(hostOnly ? { hostOnly: true } : {}),
      };
    });
    if (picked) {
      for (const id of picked) {
        if (seen.has(id)) continue;
        profiles.push({
          id,
          label: id,
          checked: true,
          reportedByHost: false,
          unknown: true,
        });
      }
    }
    return {
      type,
      label: agentDisplayName(type),
      allowed,
      checked: selected,
      disabled: !allowed && !selected,
      ...(allowed ? {} : { hint: `tierwyn node allow ${type}` }),
      status: agentStatus(allowed, info),
      modelsMode,
      profiles,
    };
  });
  return { mode, agents };
}

export function selectionFromDraft(draft: HostSelectionDraft): HostAgentSelection | null {
  if (draft.mode === 'everything') return null;
  const agents = draft.agents.filter((a) => a.checked && a.allowed).map((a) => a.type);
  const profiles: Record<string, string[]> = {};
  for (const row of draft.agents) {
    if (!row.checked || !row.allowed) continue;
    if (row.modelsMode !== 'pick') continue;
    const ids = row.profiles.filter((p) => p.checked).map((p) => p.id);
    if (!ids.length) continue;
    const hostOnlyChecked = row.profiles.some((p) => p.hostOnly && p.checked);
    const enabled = row.profiles.filter((p) => !p.hostOnly);
    const allEnabledTicked = enabled.length > 0 && enabled.every((p) => p.checked);
    if (allEnabledTicked && !hostOnlyChecked) continue;
    profiles[row.type] = ids;
  }
  const out: HostAgentSelection = { agents };
  if (Object.keys(profiles).length) out.profiles = profiles;
  return out;
}

export function removeUnknownProfile(
  sel: HostAgentSelection | null | undefined,
  profileId: string,
): HostAgentSelection | null {
  if (sel == null) return null;
  if (!sel.profiles) return sel;
  const profiles: Record<string, string[]> = {};
  for (const [type, ids] of Object.entries(sel.profiles)) {
    const next = ids.filter((id) => id !== profileId);
    if (next.length) profiles[type] = next;
  }
  const out: HostAgentSelection = {};
  if (sel.agents) out.agents = sel.agents;
  if (Object.keys(profiles).length) out.profiles = profiles;
  return out;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function profileUnavailable(
  profile: AgentProfile,
  host: Pick<RemoteHostView, 'hello' | 'selection' | 'state'>,
): boolean {
  const avail = profileAvailableOnHost(profile, {
    state: host.state ?? 'connected',
    hello: host.hello,
    selection: host.selection,
  });
  return !avail.ok;
}

export function hostRunsOnSummary(
  host: Pick<RemoteHostView, 'hello' | 'selection' | 'state'>,
  catalogue: AgentProfile[],
): { agents: number; models: number; unavailable: number; text: string } {
  const offered = catalogue.filter((p) =>
    p.enabled && hostOffersProfile(p, host.hello, host.selection ?? null),
  );
  const agents = new Set(offered.map((p) => p.agentType)).size;
  const models = offered.length;
  const unavailable = offered.filter((p) => profileUnavailable(p, host)).length;
  let text = `${plural(agents, 'agent')} · ${plural(models, 'model')} offered`;
  if (unavailable > 0) text += ` · ${unavailable} unavailable`;
  return { agents, models, unavailable, text };
}

export function driftUnavailableCount(drift: SelectionIssue[] | undefined): number {
  return drift?.length ?? 0;
}

export function firstDriftAgentType(drift: SelectionIssue[] | undefined): string | undefined {
  return drift?.[0]?.agentType;
}

/** Split a search string into terms; double-quoted segments stay intact (matches CatalogueSettings). */
export function splitSearchTerms(query: string): string[] {
  const terms: string[] = [];
  const re = /"([^"]+)"|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(query)) !== null) {
    terms.push((m[1] ?? m[2]).trim());
  }
  return terms.filter(Boolean);
}

/** Match one term against text — regex when valid, else case-insensitive substring (matches CatalogueSettings). */
export function termMatches(text: string, term: string): boolean {
  try {
    return new RegExp(term, 'i').test(text);
  } catch {
    return text.toLowerCase().includes(term.toLowerCase());
  }
}

/** True when any term in the query fails RegExp compilation and will fall back to literal substring match. */
export function hasInvalidRegexTerm(query: string): boolean {
  for (const term of splitSearchTerms(query.trim())) {
    try {
      new RegExp(term, 'i');
    } catch {
      return true;
    }
  }
  return false;
}

export function profileMatchesQuery(
  profile: Pick<HostSelectionProfileDraft, 'id' | 'label'>,
  agent: Pick<HostSelectionAgentDraft, 'type' | 'label'>,
  query: string,
): boolean {
  const terms = splitSearchTerms(query.trim());
  if (terms.length === 0) return true;
  const fields = [profile.label, profile.id, agent.label, agent.type];
  return terms.every((term) => fields.some((field) => termMatches(field, term)));
}

export function agentMatchesQuery(
  agent: Pick<HostSelectionAgentDraft, 'type' | 'label' | 'profiles'>,
  query: string,
): boolean {
  const terms = splitSearchTerms(query.trim());
  if (terms.length === 0) return true;
  const agentFields = [agent.label, agent.type];
  if (terms.every((term) => agentFields.some((field) => termMatches(field, term)))) return true;
  return agent.profiles.some((p) => profileMatchesQuery(p, agent, query));
}

export function countMatchingModels(
  draft: HostSelectionDraft,
  query: string,
): { total: number; included: number; excluded: number } {
  let total = 0;
  let included = 0;
  for (const agent of draft.agents) {
    if (!agent.allowed || agent.disabled) continue;
    for (const p of agent.profiles) {
      if (!profileMatchesQuery(p, agent, query)) continue;
      total += 1;
      const effectiveChecked = agent.checked && (agent.modelsMode === 'all' ? !p.hostOnly : p.checked);
      if (effectiveChecked) included += 1;
    }
  }
  return { total, included, excluded: total - included };
}

/**
 * Bulk-include or bulk-exclude all models matching `query` across allowed agents.
 * - Include: ticks matching models; checks an unchecked allowed agent in `pick` mode with only its
 *   matching models ticked; switches an `all`-mode agent to `pick` only if a matching `hostOnly` model
 *   needs to be enabled.
 * - Exclude: unticks matching models on checked agents, switching `all`-mode agents to `pick` mode
 *   first (seeded from hub-enabled models). If excluding leaves 0 models ticked on an agent, unchecks
 *   the agent so Save does not silently revert it to "all models".
 */
export function bulkSetMatchingModels(
  draft: HostSelectionDraft,
  query: string,
  include: boolean,
): HostSelectionDraft {
  const agents = draft.agents.map((agent) => {
    if (!agent.allowed || agent.disabled) return agent;
    const matchingIds = new Set(
      agent.profiles.filter((p) => profileMatchesQuery(p, agent, query)).map((p) => p.id),
    );
    if (matchingIds.size === 0) return agent;

    if (include) {
      if (!agent.checked) {
        return {
          ...agent,
          checked: true,
          modelsMode: 'pick' as const,
          profiles: agent.profiles.map((p) => ({ ...p, checked: matchingIds.has(p.id) })),
        };
      }
      if (agent.modelsMode === 'all') {
        const needsHostOnly = agent.profiles.some((p) => matchingIds.has(p.id) && p.hostOnly);
        if (!needsHostOnly) return agent;
        return {
          ...agent,
          modelsMode: 'pick' as const,
          profiles: agent.profiles.map((p) => ({
            ...p,
            checked: matchingIds.has(p.id) ? true : !p.hostOnly,
          })),
        };
      }
      return {
        ...agent,
        profiles: agent.profiles.map((p) => (matchingIds.has(p.id) ? { ...p, checked: true } : p)),
      };
    }

    // Exclude
    if (!agent.checked) return agent;
    const nextProfiles = agent.profiles.map((p) => {
      if (matchingIds.has(p.id)) return { ...p, checked: false };
      return agent.modelsMode === 'all' ? { ...p, checked: !p.hostOnly } : p;
    });
    const anyLeft = nextProfiles.some((p) => p.checked);
    return {
      ...agent,
      checked: anyLeft,
      modelsMode: 'pick' as const,
      profiles: nextProfiles,
    };
  });
  return { ...draft, agents };
}
