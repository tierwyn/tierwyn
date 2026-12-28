import type { Database } from 'better-sqlite3';
import { existsSync } from 'fs';
import { isAbsolute } from 'path';
import type {
  DirectLlmProfile, OneShotMode, SidecarBackend, SidecarFallbackTarget, SidecarSite, SidecarSiteRoute, LlmCleanupTransport,
  RemoteHostView,
} from '@tierwyn/shared';
import {
  isSidecarAgentBackend, sidecarAgentConfigured, sidecarOneShotMode, SIDECAR_SITE_DEFAULT_PROFILE,
  SIDECAR_SITES_WITH_CWD, DEFAULT_SIDECAR_TIMEOUTS, sidecarTotalSecs, directTargetKey,
  pickSidecarPrompt, SIDECAR_BUILTIN_PROMPTS, SIDECAR_BUILTIN_CONTEXT_PROMPTS,
  SIDECAR_BUILTIN_TTS_CODE_PROMPTS,
  SIDECAR_BUILTIN_TTS_DIFF_PROMPTS,
  BUILTIN_ENHANCE_PROJECT_PROMPTS,
  profileAvailableOnHost,
} from '@tierwyn/shared';
import { clean } from './adapters/whisper.js';
import { registry, type AdapterFactoryOpts } from './registry.js';
import {
  getSidecarLlmSettings, listDirectLlmProfiles,
} from './repositories/settings.js';
import {
  ModelCallError, classifyModelError, runWithFallbacks, type AttemptBudget, type ModelAttempt,
} from './modelFallback.js';
import { redactAll } from './secrets/redactAll.js';

export const sidecarDeps = {
  clean,
  createAdapter: (agentType: string, opts?: AdapterFactoryOpts) => registry.create(agentType, opts),
  hostView: (_id: string): RemoteHostView | undefined => undefined,
  /** Synchronous cache-only usage-limit check (never awaits a probe). Unknown/stale → false. */
  isUsageLimited: (_agentType: string, _model: string): boolean => false,
};

type SidecarOneShotMode = OneShotMode;
export const READ_ONLY_TIMEOUT_FLOOR_SECS = 120;

export const ENHANCE_PROJECT_REASON_OFF = 'Enhance is switched off in Settings → Sidecar job routing';
export const ENHANCE_PROJECT_REASON_UNSET = 'Configure Settings → Enhance project reads (adapter + model) first';
export const ENHANCE_PROJECT_REASON_NO_RO = 'This adapter cannot do a read-only one-shot';

export interface OneShotCapableAdapter {
  type: string;
  label: string;
  supportsToolsOff: boolean;
  supportsReadOnly: boolean;
}

export function listOneShotCapableAdapters(): OneShotCapableAdapter[] {
  const out: OneShotCapableAdapter[] = [];
  for (const type of registry.registeredTypes()) {
    const adapter = sidecarDeps.createAdapter(type);
    if (typeof adapter.oneShot !== 'function') continue;
    const modes = adapter.oneShotModes ?? ['none'];
    out.push({
      type,
      label: registry.labelFor(type) ?? type,
      supportsToolsOff: modes.includes('none'),
      supportsReadOnly: modes.includes('read_only'),
    });
  }
  return out;
}

/** Adapter/model for a read-only override. Agent rows use their own adapter;
 *  direct rows use the enhance-only projectAdapter/projectModel. Never BTW's. */
export function readOnlyTarget(route: SidecarSiteRoute): { adapter?: string; model?: string } {
  const [a, m] = isSidecarAgentBackend(route.backend)
    ? [route.adapter, route.model]
    : [route.projectAdapter, route.projectModel];
  return { adapter: a?.trim() || undefined, model: m?.trim() || undefined };
}

export const LOCK_FALLBACK_DEADLINE_MS = 160_000;

export interface SidecarAnsweredBy {
  agentId: string;
  model: string;
  label: string;
  fallbackIndex: number;
}
export interface SidecarResult {
  text: string;
  answeredBy: SidecarAnsweredBy;
  attempts: ModelAttempt[];
}

interface ResolvedSidecarTarget {
  fallbackIndex: number;
  label: string;
  key: string | null;
  problem?: string;
  backend: SidecarBackend;
  mode: OneShotMode;
  agentId: string;
  model: string;
  adapter?: string;
  profile?: DirectLlmProfile;
  directModel?: string;
}

function agentRuntimeKey(adapter: string, model: string, mode: OneShotMode): string {
  return `agent|${adapter}|${model}|${mode}`;
}

function agentProblem(
  adapter: string | undefined,
  model: string | undefined,
  mode: OneShotMode,
  cwd?: string,
  probeAdapters = true,
): string | undefined {
  if (!adapter?.trim() || !model?.trim()) return 'missing adapter or model';
  if (probeAdapters) {
    try {
      const a = sidecarDeps.createAdapter(adapter);
      if (typeof a.oneShot !== 'function') return 'no oneShot';
      if (!(a.oneShotModes ?? ['none']).includes(mode)) return 'mode unsupported';
    } catch {
      return 'adapter unavailable';
    }
  }
  if (mode === 'read_only' && cwd !== undefined && (!cwd.trim() || !isAbsolute(cwd.trim()))) {
    return 'read-only needs an absolute cwd';
  }
  return undefined;
}

function resolveTargets(
  db: Database,
  site: SidecarSite,
  route: SidecarSiteRoute,
  opts: { override?: OneShotMode; isolated?: boolean; cwd?: string; probeAdapters?: boolean } = {},
): ResolvedSidecarTarget[] {
  const isolated = opts.isolated === true;
  const override = opts.override;
  const probeAdapters = opts.probeAdapters !== false;
  const needsRead = !isolated && (override === 'read_only' || (override === undefined && route.backend === 'agent_readonly'));
  const cwd = isolated ? undefined : opts.cwd;
  const profiles = listDirectLlmProfiles(db);
  const out: ResolvedSidecarTarget[] = [];

  const pushAgent = (
    backend: SidecarBackend,
    adapter: string | undefined,
    model: string | undefined,
    fallbackIndex: number,
  ) => {
    const mode: OneShotMode = isolated ? 'none' : (override ?? sidecarOneShotMode(backend));
    let problem: string | undefined;
    if (needsRead && backend !== 'agent_readonly' && fallbackIndex > 0) {
      problem = 'cannot read the repo';
    } else {
      problem = agentProblem(adapter, model, mode, cwd, probeAdapters);
    }
    const a = adapter?.trim() || '';
    const m = model?.trim() || '';
    out.push({
      fallbackIndex,
      label: a && m ? `${a} · ${m}` : (a || m || 'agent'),
      key: a && m ? agentRuntimeKey(a, m, mode) : null,
      problem,
      backend,
      mode,
      agentId: a || 'agent',
      model: m,
      adapter: a || undefined,
    });
  };

  const pushDirect = (
    src: { profile?: string; directModel?: string },
    fallbackIndex: number,
    allowSubstitution: boolean,
  ) => {
    if (needsRead && fallbackIndex > 0) {
      out.push({
        fallbackIndex,
        label: 'direct',
        key: null,
        problem: 'cannot read the repo',
        backend: 'direct',
        mode: 'none',
        agentId: 'direct',
        model: '',
      });
      return;
    }
    const wanted = src.profile?.trim();
    const p = allowSubstitution
      ? (profiles.find((x) => x.id === wanted)
        ?? profiles.find((x) => x.id === SIDECAR_SITE_DEFAULT_PROFILE[site])
        ?? profiles[0])
      : profiles.find((x) => x.id === wanted);
    if (!p) {
      out.push({
        fallbackIndex,
        label: wanted || 'direct',
        key: null,
        problem: 'missing profile',
        backend: 'direct',
        mode: 'none',
        agentId: 'direct',
        model: src.directModel?.trim() || '',
        directModel: src.directModel,
      });
      return;
    }
    const model = src.directModel?.trim() || p.model;
    const configured = p.configured;
    out.push({
      fallbackIndex,
      label: `${p.label} · ${model || p.model || p.id}`,
      key: directTargetKey(p, src.directModel),
      problem: configured ? undefined : 'profile not configured',
      backend: 'direct',
      mode: 'none',
      agentId: 'direct',
      model,
      profile: p,
      directModel: src.directModel,
    });
  };

  if (override === 'read_only') {
    const { adapter, model } = readOnlyTarget(route);
    pushAgent('agent_readonly', adapter, model, 0);
  } else if (isSidecarAgentBackend(route.backend)) {
    pushAgent(route.backend, route.adapter, route.model, 0);
  } else {
    pushDirect(route, 0, true);
  }

  const fallbacks = route.fallbacks ?? [];
  for (let i = 0; i < fallbacks.length; i++) {
    const fb: SidecarFallbackTarget = fallbacks[i]!;
    if (isSidecarAgentBackend(fb.backend)) {
      pushAgent(fb.backend, fb.adapter, fb.model, i + 1);
    } else {
      pushDirect(fb, i + 1, false);
    }
  }
  return out;
}

function usableTargets(targets: readonly ResolvedSidecarTarget[]): ResolvedSidecarTarget[] {
  const seen = new Set<string>();
  const out: ResolvedSidecarTarget[] = [];
  for (const t of targets) {
    if (t.problem) continue;
    if (t.key != null) {
      if (seen.has(t.key)) continue;
      seen.add(t.key);
    }
    out.push(t);
  }
  return out;
}

function sidecarCooldownKey(target: ResolvedSidecarTarget, remoteHostId?: string | null): string | undefined {
  if (target.backend === 'direct') return target.key ?? undefined;
  if (!target.adapter || !target.model) return undefined;
  return `agent|${target.adapter}|${target.model}|${remoteHostId?.trim() ?? ''}`;
}

function toAnsweredBy(t: ResolvedSidecarTarget): SidecarAnsweredBy {
  return { agentId: t.agentId, model: t.model, label: t.label, fallbackIndex: t.fallbackIndex };
}

function computeAttemptSecs(
  db: Database,
  site: SidecarSite,
  route: SidecarSiteRoute,
  opts: { timeoutSecs?: number; oneShotMode?: OneShotMode; isolated?: boolean },
): number {
  const override = opts.oneShotMode;
  if (override === 'read_only') {
    return Math.max(route.timeoutSecs ?? READ_ONLY_TIMEOUT_FLOOR_SECS, READ_ONLY_TIMEOUT_FLOOR_SECS);
  }
  if (route.timeoutSecs != null) return route.timeoutSecs;
  if (opts.timeoutSecs != null) return opts.timeoutSecs;
  if (isSidecarAgentBackend(route.backend)) {
    const mode: OneShotMode = opts.isolated ? 'none' : (override ?? sidecarOneShotMode(route.backend));
    return mode === 'read_only' ? READ_ONLY_TIMEOUT_FLOOR_SECS : 60;
  }
  const p = resolveDirectProfile(db, site, route);
  if (!p) return DEFAULT_SIDECAR_TIMEOUTS[site];
  if (site === 'describe' && p.id === 'enhancer') return 30;
  return p.timeoutSecs;
}

/** null when no usable fallback exists, so callers keep today's number. */
export function sidecarBudget(
  db: Database,
  site: SidecarSite,
  opts: { timeoutSecs?: number; oneShotMode?: OneShotMode } = {},
): { attemptSecs: number; totalSecs: number } | null {
  const route = getSidecarLlmSettings(db)[site];
  if (route.enabled === false) return null;
  if (!(route.fallbacks?.length)) return null;
  const targets = resolveTargets(db, site, route, { override: opts.oneShotMode });
  if (!usableTargets(targets).some((t) => t.fallbackIndex > 0)) return null;
  const attemptSecs = computeAttemptSecs(db, site, route, opts);
  return { attemptSecs, totalSecs: sidecarTotalSecs(site, attemptSecs) };
}

/** The entry that would be tried first, for display. */
export function firstSidecarTarget(
  db: Database,
  site: SidecarSite,
  opts: { isolated?: boolean } = {},
): SidecarAnsweredBy | undefined {
  const route = getSidecarLlmSettings(db)[site];
  if (route.enabled === false) return undefined;
  const first = usableTargets(resolveTargets(db, site, route, { isolated: opts.isolated }))[0];
  return first ? toAnsweredBy(first) : undefined;
}

/** "Enhance with the project" availability. cwd is per-conversation and is
 *  checked at run time, not here. */
export function enhanceProjectStatus(db: Database): { configured: boolean; reason?: string } {
  const route = getSidecarLlmSettings(db).enhance;
  if (route.enabled === false) return { configured: false, reason: ENHANCE_PROJECT_REASON_OFF };
  const { adapter, model } = readOnlyTarget(route);
  if (adapter && model) {
    try {
      const a = sidecarDeps.createAdapter(adapter);
      if (typeof a.oneShot === 'function' && (a.oneShotModes ?? ['none']).includes('read_only')) {
        return { configured: true };
      }
    } catch { /* unregistered / missing binary → not configured */ }
  }
  if (route.fallbacks?.length) {
    const fallbackReady = usableTargets(resolveTargets(db, 'enhance', route, { override: 'read_only' }))
      .some((t) => t.fallbackIndex > 0);
    if (fallbackReady) return { configured: true };
  }
  if (!adapter || !model) return { configured: false, reason: ENHANCE_PROJECT_REASON_UNSET };
  return { configured: false, reason: ENHANCE_PROJECT_REASON_NO_RO };
}

function resolveDirectProfile(
  db: Database, site: SidecarSite, route: SidecarSiteRoute,
): DirectLlmProfile | undefined {
  const profiles = listDirectLlmProfiles(db);
  const wanted = route.profile?.trim();
  return profiles.find((p) => p.id === wanted)
    ?? profiles.find((p) => p.id === SIDECAR_SITE_DEFAULT_PROFILE[site])
    ?? profiles[0];                       // may be undefined: every profile deleted
}

function directTransportFor(
  db: Database,
  site: SidecarSite,
  route: SidecarSiteRoute,
  systemPrompt: string,
  timeoutSecs?: number,
): LlmCleanupTransport {
  const p = resolveDirectProfile(db, site, route);
  if (!p) throw new Error(`No Direct LLM profile available for site ${site}`);
  const fallbackSecs = site === 'describe' && p.id === 'enhancer' ? 30 : p.timeoutSecs;
  return {
    provider: p.provider, baseUrl: p.baseUrl, apiKey: p.apiKey, model: route.directModel?.trim() || p.model,
    systemPrompt, timeoutSecs: timeoutSecs ?? fallbackSecs,
  };
}

function primarySiteReady(db: Database, site: SidecarSite, route: SidecarSiteRoute): boolean {
  if (isSidecarAgentBackend(route.backend)) {
    if (!sidecarAgentConfigured(route)) return false;
    if (route.backend === 'agent_readonly' && !SIDECAR_SITES_WITH_CWD.includes(site)) {
      return false;
    }
    try {
      const adapter = sidecarDeps.createAdapter(route.adapter!);
      if (typeof adapter.oneShot !== 'function') return false;
      const modes = adapter.oneShotModes ?? ['none'];
      return route.backend === 'agent_readonly'
        ? modes.includes('read_only')
        : modes.includes('none');
    } catch {
      return false;
    }
  }
  return resolveDirectProfile(db, site, route)?.configured ?? false;
}

export function sidecarSiteReady(db: Database, site: SidecarSite): boolean {
  const route = getSidecarLlmSettings(db)[site];
  if (route.enabled === false) return false;                 // explicit kill-switch first
  if (primarySiteReady(db, site, route)) return true;
  if (!(route.fallbacks?.length)) return false;
  const override: OneShotMode | undefined = site === 'enhance' ? 'none' : undefined;
  return usableTargets(resolveTargets(db, site, route, { override }))
    .some((t) => t.fallbackIndex > 0);
}

async function completeViaClean(
  db: Database,
  site: SidecarSite,
  route: SidecarSiteRoute,
  prompt: string,
  opts: { systemPrompt: string; timeoutSecs?: number },
): Promise<string> {
  return sidecarDeps.clean(
    directTransportFor(db, site, route, opts.systemPrompt, opts.timeoutSecs),
    prompt,
  );
}

export function remoteIneligible(
  view: RemoteHostView | undefined,
  target: { adapter: string; model: string },
  mode: OneShotMode,
): string | null {
  const avail = profileAvailableOnHost({ agentType: target.adapter, model: target.model }, view);
  if (!avail.ok) return avail.reason;
  const info = view!.hello.agents![target.adapter] as { methods: string[]; oneShotModes?: OneShotMode[] };
  if (!info.methods.includes('oneShot')) return 'no_one_shot_on_host';
  if (!(info.oneShotModes ?? ['none']).includes(mode)) return `mode_${mode}_unsupported_on_host`;
  return null;
}

export interface SidecarHostAdvisory {
  site: SidecarSite;
  adapter: string;
  model: string;
  reason: string;
}

function helloHasAgents(view: RemoteHostView): boolean {
  const agents = view.hello.agents;
  return !!agents && Object.keys(agents).length > 0;
}

/** Advisory-only: which cwd-aware sidecar sites would skip this host and
 *  run tools-off on the hub. Evaluates the view as connected so offline
 *  hosts still report agent/model gaps; empty hello → nothing to compare. */
export function sidecarHostAdvisories(db: Database, view: RemoteHostView): SidecarHostAdvisory[] {
  if (!helloHasAgents(view)) return [];
  const connected: RemoteHostView = { ...view, state: 'connected' };
  const settings = getSidecarLlmSettings(db);
  const out: SidecarHostAdvisory[] = [];

  const push = (site: SidecarSite, adapter: string, model: string, reason: string | null) => {
    if (!reason || reason === 'host_disconnected') return;
    if (out.some((a) => a.site === site && a.adapter === adapter && a.model === model && a.reason === reason)) {
      return;
    }
    out.push({ site, adapter, model, reason });
  };

  for (const site of SIDECAR_SITES_WITH_CWD) {
    const route = settings[site];
    if (route.enabled === false) continue;
    if (isSidecarAgentBackend(route.backend) && sidecarAgentConfigured(route)) {
      push(
        site,
        route.adapter!,
        route.model!,
        remoteIneligible(connected, { adapter: route.adapter!, model: route.model! }, sidecarOneShotMode(route.backend)),
      );
    }
    if (site === 'enhance') {
      const { adapter, model } = readOnlyTarget(route);
      if (adapter && model) {
        push(site, adapter, model, remoteIneligible(connected, { adapter, model }, 'read_only'));
      }
    }
    for (const fb of route.fallbacks ?? []) {
      if (!isSidecarAgentBackend(fb.backend)) continue;
      const adapter = fb.adapter?.trim();
      const model = fb.model?.trim();
      if (!adapter || !model) continue;
      push(
        site,
        adapter,
        model,
        remoteIneligible(connected, { adapter, model }, sidecarOneShotMode(fb.backend)),
      );
    }
  }
  return out;
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Hub-side cwd: never chdir into a missing path. Relative read_only keeps the
 *  existing "requires an absolute working directory" error (S5). */
export function safeLocalCwd(
  cwd: string | undefined,
  mode: OneShotMode,
  site: SidecarSite,
): string | undefined {
  const t = cwd?.trim();
  if (!t) {
    if (mode === 'read_only') {
      throw new Error(`sidecar ${site}: read-only backend requires an absolute working directory`);
    }
    return undefined;
  }
  if (!isAbsolute(t)) {
    if (mode === 'read_only') {
      throw new Error(`sidecar ${site}: read-only backend requires an absolute working directory`);
    }
    return undefined;
  }
  if (!existsSync(t)) {
    if (mode === 'read_only') {
      throw new Error(`sidecar ${site}: working directory ${t} does not exist on this host`);
    }
    console.warn('[sidecar %s] working directory %s is missing; dropping cwd', site, t);
    return undefined;
  }
  return t;
}

async function runOneShot(
  site: SidecarSite,
  target: { adapter: string; model: string },
  mode: SidecarOneShotMode,
  checkModes: boolean,
  prompt: string,
  opts: { systemPrompt: string; timeoutSecs?: number; cwd?: string; trustRepoConfig?: boolean },
  factoryOpts?: AdapterFactoryOpts,
): Promise<string> {
  const cwd = opts.cwd?.trim();
  if (mode === 'read_only' && (!cwd || !isAbsolute(cwd))) {
    throw new Error(`sidecar ${site}: read-only backend requires an absolute working directory`);
  }
  const emptyMsg = `sidecar ${site}: one-shot returned empty text`;
  try {
    const adapter = factoryOpts
      ? sidecarDeps.createAdapter(target.adapter, factoryOpts)
      : sidecarDeps.createAdapter(target.adapter);
    if (typeof adapter.oneShot !== 'function') {
      throw new Error(`sidecar ${site}: adapter ${target.adapter} does not support one-shot`);
    }
    // ponytail: only checked on a per-call override, so existing callers keep
    // today's path. Adapters re-check inside oneShot(); this gives a uniform error.
    // Remote legs always check: the proxy's oneShotModes is the host's.
    if (checkModes && !(adapter.oneShotModes ?? ['none']).includes(mode)) {
      throw new Error(`sidecar ${site}: adapter ${target.adapter} cannot run a ${mode === 'read_only' ? 'read-only' : 'tools-off'} one-shot`);
    }
    const result = await adapter.oneShot(prompt, {
      systemPrompt: opts.systemPrompt,
      timeoutSecs: opts.timeoutSecs ?? (mode === 'read_only' ? READ_ONLY_TIMEOUT_FLOOR_SECS : 60),
      mode,
      ...(cwd ? { cwd } : {}),
      ...(opts.trustRepoConfig !== undefined ? { trustRepoConfig: opts.trustRepoConfig } : {}),
      model: target.model,
    });
    if (!result.text.trim()) {
      console.warn('[sidecar %s] agent %s %s: %s', site, target.adapter, target.model, 'one-shot returned empty text');
      throw new Error(emptyMsg);
    }
    return result.text.trim();
  } catch (err) {
    if (err instanceof Error && err.message === emptyMsg) throw err;
    const message = redactAll(errMsg(err));
    console.warn('[sidecar %s] agent %s %s: %s', site, target.adapter, target.model, message);
    throw err;
  }
}

function isolatedSidecarCwd(db: Database, cwd?: string): boolean {
  if (!cwd) return false;
  const row = db.prepare('SELECT kind FROM projects WHERE root_path = ?').get(cwd) as { kind?: string } | undefined;
  return row?.kind === 'isolated';
}

async function completeViaAgent(
  site: SidecarSite,
  target: { adapter: string; model: string },
  mode: SidecarOneShotMode,
  checkModes: boolean,
  prompt: string,
  opts: { systemPrompt: string; timeoutSecs?: number; cwd?: string; remoteHostId?: string | null; trustRepoConfig?: boolean; isolated?: boolean },
  budget?: AttemptBudget,
): Promise<string> {
  if (opts.isolated) {
    return runOneShot(site, target, 'none', false, prompt, { ...opts, cwd: undefined });
  }
  const hostId = opts.remoteHostId?.trim() || undefined;
  if (hostId) {
    let why = remoteIneligible(sidecarDeps.hostView(hostId), target, mode);
    if (!why) {
      try {
        return await runOneShot(site, target, mode, true, prompt, opts, { remoteHostId: hostId });
      } catch (e) {
        why = `remote_failed: ${errMsg(e)}`;
      }
    }
    console.warn('[sidecar %s] remote host %s unavailable (%s); falling back to hub tools-off', site, hostId, redactAll(why));
    const hubTimeout = budget
      ? Math.min(
        opts.timeoutSecs ?? (mode === 'read_only' ? READ_ONLY_TIMEOUT_FLOOR_SECS : 60),
        Math.max(1, Math.floor(budget.remainingSecs())),
      )
      : opts.timeoutSecs;
    try {
      return await runOneShot(site, target, 'none', false, prompt, { ...opts, cwd: undefined, timeoutSecs: hubTimeout });
    } catch (e) {
      const message = `sidecar ${site}: remote ${why}; hub fallback failed: ${errMsg(e)}`;
      if (budget) throw new ModelCallError(message, classifyModelError(e));
      throw new Error(message);
    }
  }
  return runOneShot(site, target, mode, checkModes, prompt, {
    ...opts, cwd: safeLocalCwd(opts.cwd, mode, site),
  });
}

export function resolveSidecarPrompt(
  db: Database,
  site: SidecarSite,
  subMode?: 'quick' | 'context' | 'project' | 'code' | 'diff',
  explicitPromptId?: string,
): string {
  // getSidecarLlmSettings already applies the spec §5.2 legacy fallback, so steps
  // 2 and 3 of spec §3.1 are one lookup here.
  const route = getSidecarLlmSettings(db)[site];
  const project = site === 'enhance' && subMode === 'project';
  const context = site === 'enhance' && subMode === 'context';
  const code = site === 'tts' && subMode === 'code';
  const diff = site === 'tts' && subMode === 'diff';
  const builtins = project ? BUILTIN_ENHANCE_PROJECT_PROMPTS
    : context ? SIDECAR_BUILTIN_CONTEXT_PROMPTS
    : code ? SIDECAR_BUILTIN_TTS_CODE_PROMPTS
    : diff ? SIDECAR_BUILTIN_TTS_DIFF_PROMPTS
    : SIDECAR_BUILTIN_PROMPTS[site];
  const customs = project ? route.projectPrompts
    : context ? route.contextPrompts : code ? route.codePrompts : diff ? route.diffPrompts : route.prompts;
  const selected = project ? route.projectSelectedPromptId
    : context ? route.contextSelectedPromptId
    : code ? route.codeSelectedPromptId
    : diff ? route.diffSelectedPromptId
    : route.selectedPromptId;
  return pickSidecarPrompt(builtins, customs, explicitPromptId ?? selected);
}

async function runPrimaryToday(
  db: Database,
  site: SidecarSite,
  route: SidecarSiteRoute,
  prompt: string,
  callOpts: { systemPrompt: string; timeoutSecs?: number; cwd?: string; remoteHostId?: string | null; trustRepoConfig?: boolean; isolated?: boolean },
  override: OneShotMode | undefined,
): Promise<string> {
  if (override === 'read_only') {
    const { adapter, model } = readOnlyTarget(route);
    if (!adapter || !model) throw new Error(`sidecar ${site}: read-only one-shot needs an adapter and model`);
    return completeViaAgent(site, { adapter, model }, 'read_only', true, prompt, callOpts);
  }
  if (isSidecarAgentBackend(route.backend)) {
    if (!sidecarAgentConfigured(route)) {
      throw new Error(`sidecar ${site}: adapter and model required when backend=agent`);
    }
    const mode = override ?? sidecarOneShotMode(route.backend as SidecarBackend);
    return completeViaAgent(
      site, { adapter: route.adapter!, model: route.model! }, mode, override !== undefined, prompt, callOpts,
    );
  }
  return completeViaClean(db, site, route, prompt, callOpts);
}

async function runResolvedTarget(
  db: Database,
  site: SidecarSite,
  target: ResolvedSidecarTarget,
  prompt: string,
  callOpts: { systemPrompt: string; timeoutSecs?: number; cwd?: string; remoteHostId?: string | null; trustRepoConfig?: boolean; isolated?: boolean },
  override: OneShotMode | undefined,
  budget: AttemptBudget | undefined,
): Promise<string> {
  const timeoutSecs = budget?.timeoutSecs ?? callOpts.timeoutSecs;
  const opts = { ...callOpts, timeoutSecs };
  if (target.backend === 'direct') {
    if (target.fallbackIndex === 0) {
      return completeViaClean(db, site, getSidecarLlmSettings(db)[site], prompt, opts);
    }
    const p = target.profile;
    if (!p) throw new ModelCallError('missing profile', 'unavailable');
    return sidecarDeps.clean({
      provider: p.provider,
      baseUrl: p.baseUrl,
      apiKey: p.apiKey,
      model: target.directModel?.trim() || p.model,
      systemPrompt: opts.systemPrompt,
      timeoutSecs: timeoutSecs ?? p.timeoutSecs,
    }, prompt);
  }
  const adapter = target.adapter;
  const model = target.model;
  if (!adapter || !model) throw new ModelCallError('missing adapter or model', 'unavailable');
  const checkModes = target.fallbackIndex > 0 || override !== undefined;
  return completeViaAgent(
    site, { adapter, model }, target.mode, checkModes, prompt, opts, budget,
  );
}

export async function sidecarCompleteDetailed(
  db: Database,
  site: SidecarSite,
  prompt: string,
  opts: {
    systemPrompt?: string;
    promptId?: string;
    subMode?: 'quick' | 'context' | 'project' | 'code' | 'diff';
    timeoutSecs?: number;
    cwd?: string;
    oneShotMode?: SidecarOneShotMode;
    remoteHostId?: string | null;
    trustRepoConfig?: boolean;
    isolated?: boolean;
    shouldContinue?: () => boolean;
    lockStartedAt?: number;
  } = {},
): Promise<SidecarResult> {
  const route = getSidecarLlmSettings(db)[site];
  if (route.enabled === false) throw new Error(`sidecar site ${site} is disabled`);
  const systemPrompt = opts.systemPrompt?.trim()
    ? opts.systemPrompt
    : resolveSidecarPrompt(db, site, opts.subMode, opts.promptId);
  const override = opts.oneShotMode;
  const timeoutSecs = override === 'read_only'
    ? Math.max(route.timeoutSecs ?? READ_ONLY_TIMEOUT_FLOOR_SECS, READ_ONLY_TIMEOUT_FLOOR_SECS)
    : route.timeoutSecs ?? opts.timeoutSecs;
  const isolated = opts.isolated === true || isolatedSidecarCwd(db, opts.cwd);
  const callOpts = {
    systemPrompt,
    timeoutSecs,
    cwd: isolated ? undefined : opts.cwd,
    remoteHostId: opts.remoteHostId,
    trustRepoConfig: opts.trustRepoConfig,
    isolated,
  };
  const logTag = `sidecar ${site}`;
  const attemptSecs = computeAttemptSecs(db, site, route, {
    timeoutSecs: opts.timeoutSecs, oneShotMode: override, isolated,
  });
  const totalSecs = sidecarTotalSecs(site, attemptSecs);
  const laterDeadlineAt = opts.lockStartedAt != null
    ? opts.lockStartedAt + LOCK_FALLBACK_DEADLINE_MS
    : undefined;

  const fallbacksConfigured = (route.fallbacks?.length ?? 0) > 0;
  const targets = resolveTargets(db, site, route, {
    override, isolated, cwd: callOpts.cwd, probeAdapters: fallbacksConfigured,
  });
  for (const t of targets) {
    if (t.fallbackIndex > 0 && t.problem) {
      console.warn(`[${logTag}] skipping fallback ${t.label}: ${t.problem}`);
    }
  }
  const usable = usableTargets(targets);
  const hasUsableFallback = usable.some((t) => t.fallbackIndex > 0);

  const needsRead = !isolated && (
    override === 'read_only'
    || (override === undefined && route.backend === 'agent_readonly')
  );
  if (needsRead && !callOpts.remoteHostId?.trim()) {
    // Hub-local read-only: fail once with the directory error, not "All models failed".
    safeLocalCwd(callOpts.cwd, 'read_only', site);
  }

  if (!hasUsableFallback) {
    const primary = targets[0]!;
    const result = await runWithFallbacks(
      [{ label: primary.label, cooldownKey: sidecarCooldownKey(primary, callOpts.remoteHostId) }],
      async () => runPrimaryToday(db, site, route, prompt, callOpts, override),
      { logTag, attemptSecs, totalSecs },
    );
    return {
      text: result.text,
      answeredBy: toAnsweredBy(primary),
      attempts: result.attempts,
    };
  }

  const withCooldown = usable.map((entry) => ({
    ...entry,
    cooldownKey: sidecarCooldownKey(entry, callOpts.remoteHostId),
    usageLimited: entry.adapter && entry.model
      ? sidecarDeps.isUsageLimited(entry.adapter, entry.model)
      : false,
  }));
  const result = await runWithFallbacks(
    withCooldown,
    (entry, budget) => runResolvedTarget(db, site, entry, prompt, callOpts, override, budget),
    {
      logTag,
      attemptSecs,
      totalSecs,
      laterDeadlineAt,
      shouldContinue: opts.shouldContinue,
    },
  );
  return { text: result.text, answeredBy: toAnsweredBy(result.entry), attempts: result.attempts };
}

export async function sidecarComplete(
  db: Database,
  site: SidecarSite,
  prompt: string,
  opts: {
    systemPrompt?: string;
    promptId?: string;
    subMode?: 'quick' | 'context' | 'project' | 'code' | 'diff';
    timeoutSecs?: number;
    cwd?: string;
    oneShotMode?: SidecarOneShotMode;
    remoteHostId?: string | null;
    trustRepoConfig?: boolean;
    isolated?: boolean;
    shouldContinue?: () => boolean;
    lockStartedAt?: number;
  } = {},
): Promise<string> {
  return (await sidecarCompleteDetailed(db, site, prompt, opts)).text;
}
