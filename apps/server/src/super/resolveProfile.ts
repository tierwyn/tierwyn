import type { AgentProfile, Project, RemoteHostView, SpawnTemplate } from '@tierwyn/shared';
import { profileEnabledForProject } from '../profileEnabled.js';

export type ProfileRef = { id: string; label: string; agentType: string };
export type ResolveResult =
  | { ok: true; profile: AgentProfile; via: 'id' | 'role' | 'label' | 'tokens' | 'guess'; alternatives?: ProfileRef[] }
  | { ok: false; code: 'unknown_profile'; candidates: ProfileRef[] };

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

const TOKEN_ALIASES: Readonly<Record<string, string>> = {
  med: 'medium',
  mid: 'medium',
  hi: 'high',
  lo: 'low',
  min: 'minimal',
  think: 'thinking',
};

/** Effort/tier/generic tokens that must not by themselves drive a partial-overlap guess. */
const GENERIC_OVERLAP_TOKENS: ReadonlySet<string> = new Set([
  'low', 'medium', 'high', 'minimal', 'thinking', 'fast',
  'code', 'build', 'cli', 'pro', 'plus', 'mini', 'max', 'preview', 'latest', 'default',
]);

function canonToken(t: string): string {
  return TOKEN_ALIASES[t] ?? t;
}

function canonTokens(ts: string[]): string[] {
  return ts.map(canonToken);
}

function haystack(p: AgentProfile): Set<string> {
  return new Set(tokens(`${p.label} ${p.agentType} ${p.model}`));
}

function canonHay(p: AgentProfile): Set<string> {
  return new Set([...haystack(p)].map(canonToken));
}

function tokenSubset(queryTokens: string[], p: AgentProfile): boolean {
  if (queryTokens.length === 0) return false;
  const hay = haystack(p);
  return queryTokens.every((t) => hay.has(t));
}

function aliasTokenSubset(queryTokens: string[], p: AgentProfile): boolean {
  if (queryTokens.length === 0) return false;
  const hay = canonHay(p);
  return queryTokens.every((t) => hay.has(canonToken(t)));
}

function damerau(a: string, b: string): number {
  if (a === b) return 0;
  const al = a.length;
  const bl = b.length;
  if (!al) return bl;
  if (!bl) return al;
  const dp: number[][] = Array.from({ length: al + 1 }, (_, i) => {
    const row = new Array<number>(bl + 1);
    row[0] = i;
    return row;
  });
  for (let j = 0; j <= bl; j++) dp[0]![j] = j;
  for (let i = 1; i <= al; i++) {
    for (let j = 1; j <= bl; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let best = Math.min(
        dp[i - 1]![j]! + 1,
        dp[i]![j - 1]! + 1,
        dp[i - 1]![j - 1]! + cost,
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        best = Math.min(best, dp[i - 2]![j - 2]! + cost);
      }
      dp[i]![j] = best;
    }
  }
  return dp[al]![bl]!;
}

function maxFuzzyEdits(token: string): number {
  if (!/^[a-z]+$/.test(token)) return 0;
  if (token.length >= 8) return 2;
  if (token.length >= 4) return 1;
  return 0;
}

function bestTokenDistance(queryToken: string, hay: Set<string>): number | null {
  if (hay.has(queryToken)) return 0;
  const max = maxFuzzyEdits(queryToken);
  if (max === 0) return null;
  let best: number | null = null;
  for (const h of hay) {
    if (!/^[a-z]+$/.test(h)) continue;
    if (Math.abs(h.length - queryToken.length) > max) continue;
    const d = damerau(queryToken, h);
    if (d <= max && (best === null || d < best)) best = d;
    if (best === 0) break;
  }
  return best;
}

function fuzzySubsetDistance(queryTokens: string[], p: AgentProfile): number | null {
  if (queryTokens.length === 0) return null;
  const hay = canonHay(p);
  let total = 0;
  for (const t of queryTokens) {
    const d = bestTokenDistance(t, hay);
    if (d === null) return null;
    total += d;
  }
  return total;
}

function roleCanon(s: string): string {
  return canonTokens(tokens(s)).join(' ');
}

function typeModelHits(p: AgentProfile, queryTokens: string[]): number {
  const hay = new Set(tokens(`${p.agentType} ${p.model}`));
  return queryTokens.filter((t) => hay.has(t)).length;
}

/** Medium is a tie-break only within the same agentType. Type/model hits beat a long label. */
function compareHits(a: AgentProfile, b: AgentProfile, queryTokens: string[]): number {
  const ha = typeModelHits(a, queryTokens);
  const hb = typeModelHits(b, queryTokens);
  if (ha !== hb) return hb - ha;
  const ta = tokens(a.model).length;
  const tb = tokens(b.model).length;
  if (ta !== tb) return ta - tb;
  const typeCmp = a.agentType.localeCompare(b.agentType);
  if (typeCmp !== 0) return typeCmp;
  const am = tokens(a.label).includes('medium') ? 0 : 1;
  const bm = tokens(b.label).includes('medium') ? 0 : 1;
  if (am !== bm) return am - bm;
  return a.label.localeCompare(b.label);
}

function rankHits(query: string, rows: AgentProfile[]): AgentProfile[] {
  const queryTokens = tokens(query);
  return [...rows].sort((a, b) => compareHits(a, b, queryTokens));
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
  if (!nq) return { ok: false, code: 'unknown_profile', candidates: [] };
  const qTokens = tokens(query);

  const nqCanon = roleCanon(query);

  const bestGuess = (ranked: AgentProfile[]): ResolveResult => ({
    ok: true,
    profile: ranked[0]!,
    via: 'guess',
    alternatives: capRefs(ranked.slice(1)),
  });

  if (templateName) {
    const tmpl = templates.find((t) => t.name === templateName);
    const role = tmpl?.roles.find((r) => norm(r.role) === nq)
      ?? tmpl?.roles.find((r) => roleCanon(r.role) === nqCanon);
    const hit = role ? byId.get(role.profileId) : undefined;
    if (hit) return { ok: true, profile: hit, via: 'role' };
  }

  const roleHits: AgentProfile[] = [];
  const seen = new Set<string>();
  const collectRoles = (match: (roleName: string) => boolean) => {
    for (const t of templates) {
      for (const r of t.roles) {
        if (!match(r.role)) continue;
        const p = byId.get(r.profileId);
        if (!p || seen.has(p.id)) continue;
        seen.add(p.id);
        roleHits.push(p);
      }
    }
  };
  collectRoles((roleName) => norm(roleName) === nq);
  if (roleHits.length === 0) collectRoles((roleName) => roleCanon(roleName) === nqCanon);
  if (roleHits.length === 1) return { ok: true, profile: roleHits[0]!, via: 'role' };
  if (roleHits.length > 1) return bestGuess(rankHits(query, roleHits));

  const labelHits = usable.filter((p) => norm(p.label) === nq);
  if (labelHits.length === 1) return { ok: true, profile: labelHits[0]!, via: 'label' };
  if (labelHits.length > 1) return bestGuess(rankHits(query, labelHits));

  const tokenHits = usable.filter((p) => tokenSubset(qTokens, p));
  if (tokenHits.length === 1) return { ok: true, profile: tokenHits[0]!, via: 'tokens' };
  if (tokenHits.length > 1) return bestGuess(rankHits(query, tokenHits));

  const canonQ = canonTokens(qTokens);
  const aliasHits = usable.filter((p) => aliasTokenSubset(canonQ, p));
  if (aliasHits.length === 1) return { ok: true, profile: aliasHits[0]!, via: 'tokens' };
  if (aliasHits.length > 1) return bestGuess(rankHits(query, aliasHits));

  const fuzzyScored = usable
    .map((p) => ({ p, d: fuzzySubsetDistance(canonQ, p) }))
    .filter((x): x is { p: AgentProfile; d: number } => x.d !== null);
  if (fuzzyScored.length > 0) {
    const min = Math.min(...fuzzyScored.map((x) => x.d));
    const fuzzyHits = fuzzyScored.filter((x) => x.d === min).map((x) => x.p);
    if (fuzzyHits.length === 1) return { ok: true, profile: fuzzyHits[0]!, via: 'tokens' };
    return bestGuess(rankHits(query, fuzzyHits));
  }

  const scored = usable
    .map((p) => {
      const hay = canonHay(p);
      let exactN = 0;
      let fuzzyN = 0;
      let nonGenericN = 0;
      for (const t of canonQ) {
        const d = bestTokenDistance(t, hay);
        if (d === 0) exactN++;
        if (d !== null) {
          fuzzyN++;
          if (!GENERIC_OVERLAP_TOKENS.has(t)) nonGenericN++;
        }
      }
      return { p, n: exactN * 2 + fuzzyN, nonGenericN };
    })
    .filter((x) => x.n > 0 && x.nonGenericN > 0)
    .sort((a, b) => b.n - a.n || compareHits(a.p, b.p, canonQ));
  if (scored.length > 0) return bestGuess(scored.map((x) => x.p));
  return { ok: false, code: 'unknown_profile', candidates: [] };
}
