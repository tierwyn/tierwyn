import type { AgentProfile, Project, RemoteHostView, SpawnTemplate } from '@tierwyn/shared';
import { profileEnabledForProject } from '../profileEnabled.js';

export type ProfileRef = { id: string; label: string; agentType: string };
export type ResolveResult =
  | { ok: true; profile: AgentProfile; via: 'id' | 'role' | 'label' | 'tokens' }
  | { ok: false; code: 'unknown_profile' | 'ambiguous_profile'; candidates: ProfileRef[] };

function norm(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9.]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function tokens(s: string): string[] {
  const n = norm(s);
  return n ? n.split(' ') : [];
}

function ref(p: AgentProfile): ProfileRef {
  return { id: p.id, label: p.label, agentType: p.agentType };
}

function haystack(p: AgentProfile): Set<string> {
  return new Set(tokens(`${p.label} ${p.agentType} ${p.model}`));
}

function tokenSubset(queryTokens: string[], p: AgentProfile): boolean {
  if (queryTokens.length === 0) return false;
  const hay = haystack(p);
  return queryTokens.every((t) => hay.has(t));
}

function overlap(queryTokens: string[], p: AgentProfile): number {
  const hay = haystack(p);
  return queryTokens.filter((t) => hay.has(t)).length;
}

/** ponytail: "medium" in the label is a cheap default-effort pick; per-agent lookup later if operators complain. */
function byMediumThenLabel(a: AgentProfile, b: AgentProfile): number {
  const am = tokens(a.label).includes('medium') ? 0 : 1;
  const bm = tokens(b.label).includes('medium') ? 0 : 1;
  if (am !== bm) return am - bm;
  return a.label.localeCompare(b.label);
}

function capRefs(rows: AgentProfile[], n = 10): ProfileRef[] {
  return rows.slice(0, n).map(ref);
}

export function usableSuperProfiles(
  all: AgentProfile[],
  project: Pick<Project, 'remoteHostId'> | undefined,
  view?: (id: string) => RemoteHostView | undefined,
): AgentProfile[] {
  return all.filter((p) => p.agentType !== 'grok-bot' && profileEnabledForProject(p, project, view));
}

export function resolveSuperProfile(
  query: string,
  usable: AgentProfile[],
  templates: SpawnTemplate[],
  templateName?: string,
): ResolveResult {
  const byId = new Map(usable.map((p) => [p.id, p]));

  const exact = byId.get(query);
  if (exact) return { ok: true, profile: exact, via: 'id' };

  const nq = norm(query);
  const qTokens = tokens(query);

  if (templateName) {
    const tmpl = templates.find((t) => t.name === templateName);
    const role = tmpl?.roles.find((r) => norm(r.role) === nq);
    const hit = role ? byId.get(role.profileId) : undefined;
    if (hit) return { ok: true, profile: hit, via: 'role' };
  }

  const roleHits: AgentProfile[] = [];
  const seen = new Set<string>();
  for (const t of templates) {
    for (const r of t.roles) {
      if (norm(r.role) !== nq) continue;
      const p = byId.get(r.profileId);
      if (!p || seen.has(p.id)) continue;
      seen.add(p.id);
      roleHits.push(p);
    }
  }
  if (roleHits.length === 1) return { ok: true, profile: roleHits[0]!, via: 'role' };
  if (roleHits.length > 1) {
    return { ok: false, code: 'ambiguous_profile', candidates: capRefs([...roleHits].sort(byMediumThenLabel)) };
  }

  const labelHits = usable.filter((p) => norm(p.label) === nq);
  if (labelHits.length === 1) return { ok: true, profile: labelHits[0]!, via: 'label' };
  if (labelHits.length > 1) {
    return { ok: false, code: 'ambiguous_profile', candidates: capRefs([...labelHits].sort(byMediumThenLabel)) };
  }

  const tokenHits = usable.filter((p) => tokenSubset(qTokens, p));
  if (tokenHits.length === 1) return { ok: true, profile: tokenHits[0]!, via: 'tokens' };
  if (tokenHits.length > 1) {
    return { ok: false, code: 'ambiguous_profile', candidates: capRefs([...tokenHits].sort(byMediumThenLabel)) };
  }

  const scored = usable
    .map((p) => ({ p, n: overlap(qTokens, p) }))
    .filter((x) => x.n > 0)
    .sort((a, b) => b.n - a.n || a.p.label.localeCompare(b.p.label));
  return { ok: false, code: 'unknown_profile', candidates: capRefs(scored.map((x) => x.p)) };
}
