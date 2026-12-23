import {
  DEFAULT_SIDECAR_TIMEOUTS,
  isSidecarAgentBackend,
  sidecarFallbackKey,
  sidecarTotalSecs,
  SIDECAR_SITE_DEFAULT_PROFILE,
  type DirectLlmProfile,
  type SidecarFallbackTarget,
  type SidecarSite,
  type SidecarSiteRoute,
} from '@tierwyn/shared';

export type FallbackAdapterInfo = {
  type: string;
  supportsToolsOff: boolean;
  supportsReadOnly: boolean;
};

export function moveItem<T>(list: readonly T[], i: number, delta: -1 | 1): T[] {
  const j = i + delta;
  if (i < 0 || i >= list.length || j < 0 || j >= list.length) return [...list];
  const out = [...list];
  const [item] = out.splice(i, 1);
  out.splice(j, 0, item!);
  return out;
}

export function newFallback(route: SidecarSiteRoute): SidecarFallbackTarget {
  return { backend: route.backend };
}

export function isDuplicateFallback(
  list: readonly SidecarFallbackTarget[],
  i: number,
  next: SidecarFallbackTarget,
  profiles: readonly Pick<DirectLlmProfile, 'id' | 'provider' | 'baseUrl' | 'model'>[],
): boolean {
  const key = sidecarFallbackKey(next, profiles);
  if (key == null) return false;
  return list.some((item, j) => j !== i && sidecarFallbackKey(item, profiles) === key);
}

function primaryKey(
  site: SidecarSite,
  route: SidecarSiteRoute,
  profiles: readonly Pick<DirectLlmProfile, 'id' | 'provider' | 'baseUrl' | 'model'>[],
): string | null {
  if (isSidecarAgentBackend(route.backend)) {
    return sidecarFallbackKey({
      backend: route.backend,
      adapter: route.adapter,
      model: route.model,
    }, profiles);
  }
  return sidecarFallbackKey({
    backend: 'direct',
    profile: route.profile ?? SIDECAR_SITE_DEFAULT_PROFILE[site],
    directModel: route.directModel,
  }, profiles);
}

export function fallbackProblem(
  site: SidecarSite,
  route: SidecarSiteRoute,
  entry: SidecarFallbackTarget,
  ctx: {
    profiles: readonly (Pick<DirectLlmProfile, 'id' | 'provider' | 'baseUrl' | 'model'> & { configured?: boolean })[];
    adapters: readonly FallbackAdapterInfo[];
  },
): string | null {
  if (isSidecarAgentBackend(entry.backend)) {
    if (!entry.adapter?.trim()) return 'pick an adapter';
    if (!entry.model?.trim()) return 'pick a model';
  } else if (!entry.profile?.trim()) {
    return 'pick a profile';
  } else {
    const p = ctx.profiles.find((x) => x.id === entry.profile?.trim());
    if (!p || p.configured === false) return 'profile not configured';
  }

  const primaryIsReadOnly = route.backend === 'agent_readonly';
  if (primaryIsReadOnly && entry.backend !== 'agent_readonly') {
    return site === 'enhance' ? 'not used for project reads' : 'cannot read the repo';
  }

  const selfKey = sidecarFallbackKey(entry, ctx.profiles);
  const prim = primaryKey(site, route, ctx.profiles);
  if (selfKey != null && prim != null && selfKey === prim) return 'same as the primary';

  if (isSidecarAgentBackend(entry.backend)) {
    const adapter = ctx.adapters.find((a) => a.type === entry.adapter?.trim());
    const ok = entry.backend === 'agent_readonly'
      ? adapter?.supportsReadOnly
      : adapter?.supportsToolsOff;
    if (!ok) return 'adapter cannot run this mode';
  }

  return null;
}

export function fallbackBudgetHint(site: SidecarSite, route: SidecarSiteRoute): string {
  const known = route.timeoutSecs != null || site === 'commit' || site === 'btw';
  if (known) {
    const t = route.timeoutSecs ?? DEFAULT_SIDECAR_TIMEOUTS[site];
    const total = sidecarTotalSecs(site, t);
    const attempt = Math.min(t, total);
    return `Tried in order when a model fails. The whole list gets up to ${total} s. If the first model hangs for its full ${attempt} s, ${total - attempt} s is left for the rest.`;
  }
  let text = "Tried in order when a model fails. The whole list gets up to twice this job's timeout";
  if (site === 'enhance') text += ', at most 150 s';
  return `${text}.`;
}

/** Chip readiness: enhance can still run a tools-off fallback marked unused for project reads. */
export function fallbackUsableForChip(problem: string | null): boolean {
  return problem == null || problem === 'not used for project reads';
}
