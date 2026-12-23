/**
 * Full model list for grok-build. The merged Cursor + Grok catalogue is on
 * `agent acp` (`session/new` → `models.availableModels`). xAI `grok agent stdio`
 * only returns the grok.com subset, so it is the fallback when `agent acp`
 * is missing or short. ~/.grok/models_cache.json is that same subset on disk.
 *
 * Reads only model ids / names / context sizes — never credentials.
 */

import { spawn } from 'child_process';
import type { ChildProcess } from 'child_process';
import { chmodSync, mkdirSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import type { ModelDescriptor } from '@tierwyn/shared';
import { buildChildEnv } from '../../childEnv.js';
import { termChildProcess } from '../../sandbox/bwrap.js';
import { GrokRpc } from './protocol.js';

export type ProbeSpawn = (cmd: string, args: string[], opts: { cwd?: string }) => ChildProcess;

export const PROBE_TIMEOUT_MS = 15_000;
export const PROBE_TTL_MS = 60 * 60 * 1000;
/** Failures are remembered briefly so request paths (usage, resume plan, compaction) never re-probe a dead CLI. */
export const PROBE_FAIL_TTL_MS = 60 * 1000;

/** Model-id prefix → provider. Small on purpose; unknown ids → 'unknown'. */
const PROVIDER_BY_PREFIX: Array<[string, string]> = [
  ['cursor-grok', 'xai'],
  ['grok', 'xai'],
  ['claude', 'anthropic'],
  ['gemini', 'google'],
  ['gpt', 'openai'],
  ['o1', 'openai'],
  ['o3', 'openai'],
  ['o4', 'openai'],
  ['composer', 'cursor'],
  ['muse', 'meta'],
];

export function providerForModel(id: string): string {
  const lower = id.toLowerCase();
  for (const [prefix, provider] of PROVIDER_BY_PREFIX) {
    if (lower.startsWith(prefix)) return provider;
  }
  return 'unknown';
}

/** `session/new` result → descriptors. Skips `default` / `default[...]` (Auto) and malformed rows. */
export function parseAvailableModels(result: unknown): ModelDescriptor[] {
  const models = (result as { models?: { availableModels?: unknown } } | null)?.models?.availableModels;
  if (!Array.isArray(models)) return [];
  const out: ModelDescriptor[] = [];
  const seen = new Set<string>();
  for (const m of models) {
    if (!m || typeof m !== 'object') continue;
    const rec = m as { modelId?: unknown; name?: unknown; _meta?: unknown };
    const id = rec.modelId;
    if (typeof id !== 'string' || !id || id === 'default' || id.startsWith('default[')) continue;
    // Bare slug before `[...]` matches existing DB/roster ids for both `agent acp` and `grok agent stdio`.
    const slug = id.split('[', 1)[0];
    if (!slug || slug === 'default' || seen.has(slug)) continue;
    seen.add(slug);
    const displayName = typeof rec.name === 'string' && rec.name ? rec.name : slug;
    const meta = (rec._meta && typeof rec._meta === 'object' ? rec._meta : {}) as { totalContextTokens?: unknown };
    const desc: ModelDescriptor = {
      name: slug,
      label: `Grok Build · ${displayName}`,
      provider: providerForModel(slug),
      vision: true,
      steer: true,
    };
    if (typeof meta.totalContextTokens === 'number' && meta.totalContextTokens > 0) {
      desc.contextWindow = meta.totalContextTokens;
    }
    out.push(desc);
  }
  return out;
}

/** Bare slug (ACP `name`) → full parameterized `modelId` accepted by `agent acp` `session/set_model`. */
const modelIdByName = new Map<string, string>();

export function recordModelIds(result: unknown): void {
  const models = (result as { models?: { availableModels?: unknown } } | null)?.models?.availableModels;
  if (!Array.isArray(models)) return;
  for (const m of models) {
    if (!m || typeof m !== 'object') continue;
    const rec = m as { modelId?: unknown; name?: unknown };
    if (typeof rec.modelId !== 'string' || !rec.modelId) continue;
    if (rec.modelId === 'default' || rec.modelId.startsWith('default[')) continue;
    const slug = rec.modelId.split('[', 1)[0];
    if (!slug || slug === 'default') continue;
    modelIdByName.set(slug, rec.modelId);
  }
}

/** Translate a short DB/roster model slug to the full parameterized `modelId` for `session/set_model`. */
export function resolveGrokModelId(model: string): string {
  if (!model || model.includes('[')) return model;
  return modelIdByName.get(model) ?? model;
}

/** Per-model reasoning-effort capability from the CLI (`_meta.supportsReasoningEffort` / `reasoningEfforts`). */
export interface EffortCaps { supports: boolean; levels: string[] }
const effortCaps = new Map<string, EffortCaps>();

/** `session/new` result → per-model effort caps (replaces the previous snapshot). */
export function recordEffortCaps(result: unknown): void {
  const models = (result as { models?: { availableModels?: unknown } } | null)?.models?.availableModels;
  if (!Array.isArray(models)) return;
  effortCaps.clear();
  for (const m of models) {
    const rec = m as { modelId?: unknown; _meta?: { supportsReasoningEffort?: unknown; reasoningEfforts?: unknown } };
    if (typeof rec?.modelId !== 'string') continue;
    const list = Array.isArray(rec._meta?.reasoningEfforts)
      ? (rec._meta!.reasoningEfforts as Array<{ id?: unknown }>).map((e) => e?.id).filter((x): x is string => typeof x === 'string')
      : [];
    effortCaps.set(rec.modelId, { supports: rec._meta?.supportsReasoningEffort === true && list.length > 0, levels: list });
  }
}

/** Caps for a model, or undefined when the CLI has not been probed (caller keeps the static clamp). */
export function effortCapsFor(model: string): EffortCaps | undefined { return effortCaps.get(model); }

/** xAI CLI: four grok.com models. */
export const GROK_XAI_LAUNCH: GrokLaunch = { bin: 'grok', args: ['agent', 'stdio'] };
/**
 * Unified Grok Build CLI (former Cursor agent). `session/new` returns the
 * merged catalogue (Claude, GPT, Gemini, Composer, Grok, …).
 */
export const GROK_UNIFIED_LAUNCH: GrokLaunch = { bin: 'agent', args: ['acp', '--trust'] };
/**
 * A probe shorter than this is the xAI subset, not the merged catalogue.
 * Live `agent acp` returns ~50 parameterized ids; `grok agent stdio` returns 4.
 */
export const UNIFIED_CATALOGUE_MIN = 10;

/**
 * Private empty directory for launches that need no project files (model probe,
 * text-only sessions). `--trust` loads `.cursor/` config from the cwd, so these
 * must run in neither a repo nor the world-writable temp dir. One fixed path:
 * the CLI keeps a trust marker per directory, so fresh temp dirs would pile up.
 *
 * Lives under `.config/tierwyn/` (covered by HOME_DENY in bwrap.ts) so that
 * sandboxed agents cannot write to it and plant config for the out-of-sandbox
 * `agent acp --trust` model probe.
 */
export function neutralGrokCwd(): string {
  const dir = join(homedir(), '.config', 'tierwyn', 'grok-empty');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
}

export interface GrokLaunch {
  bin: string;
  args: string[];
}

/** Argv for a session. Grok's `--sandbox` is not valid on `agent acp`. */
export function grokSpawnArgv(launch: GrokLaunch, sandbox: unknown): { bin: string; args: string[] } {
  const grokSandbox = launch.bin === 'grok'
    && launch.args[0] === 'agent'
    && typeof sandbox === 'string'
    && sandbox.length > 0;
  const pre = grokSandbox ? ['--sandbox', sandbox] : [];
  return { bin: launch.bin, args: [...pre, ...launch.args] };
}

/**
 * Prefer the longer list. A merged catalogue (>= UNIFIED_CATALOGUE_MIN) wins
 * even when the xAI probe also returned rows, so a 4-model fallback cannot
 * replace Claude / GPT / Gemini / Composer.
 */
export function pickGrokCatalogue(
  unified: ModelDescriptor[],
  xai: ModelDescriptor[],
): { launch: GrokLaunch; models: ModelDescriptor[] } {
  if (unified.length >= UNIFIED_CATALOGUE_MIN) return { launch: GROK_UNIFIED_LAUNCH, models: unified };
  if (xai.length > unified.length) return { launch: GROK_XAI_LAUNCH, models: xai };
  if (unified.length > 0) return { launch: GROK_UNIFIED_LAUNCH, models: unified };
  if (xai.length > 0) return { launch: GROK_XAI_LAUNCH, models: xai };
  return { launch: GROK_XAI_LAUNCH, models: [] };
}

function launchKey(bin: string, args: readonly string[]): string {
  return `${bin}\0${args.join('\0')}`;
}

/** One probe. Rejects on timeout / spawn failure / empty list. Always kills the child. */
export async function probeGrokModels(
  bin: string,
  opts: { spawnFn?: ProbeSpawn; timeoutMs?: number; args?: string[] } = {},
): Promise<ModelDescriptor[]> {
  const args = opts.args ?? GROK_XAI_LAUNCH.args;
  const spawnFn: ProbeSpawn = opts.spawnFn ?? ((cmd, cmdArgs, o) => spawn(cmd, cmdArgs, {
    stdio: ['pipe', 'pipe', 'ignore'],
    cwd: o.cwd,
    env: buildChildEnv(undefined, undefined, 'grok-build'),
    detached: true,
  }));
  const cwd = neutralGrokCwd();
  const proc = spawnFn(bin, args, { cwd });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (!proc.stdin || !proc.stdout) throw new Error('grok probe: no stdio');
    const rpc = new GrokRpc(proc.stdin, proc.stdout);
    const run = (async () => {
      await rpc.initialize();
      const res = await rpc.send('session/new', { cwd, mcpServers: [] });
      const models = parseAvailableModels(res);
      recordModelIds(res);
      recordEffortCaps(res);
      if (models.length === 0) throw new Error('grok probe: no models in session/new');
      return models;
    })();
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('grok probe: timed out')), opts.timeoutMs ?? PROBE_TIMEOUT_MS);
    });
    // Missing binary / early exit must fail now, not after the full timeout.
    const dead = new Promise<never>((_, reject) => {
      proc.once('error', (e) => reject(new Error(`grok probe: spawn failed: ${(e as Error).message}`)));
      proc.once('exit', (code) => reject(new Error(`grok probe: exited early (${code})`)));
    });
    run.catch(() => { /* raced below; avoid unhandled rejection after the race settles */ });
    return await Promise.race([run, deadline, dead]);
  } finally {
    if (timer) clearTimeout(timer);
    try { termChildProcess(proc, { group: true }); } catch { /* already gone */ }
  }
}

type CacheEntry = { at: number; models: ModelDescriptor[]; failed?: boolean };
const cached = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<ModelDescriptor[]>>();
let resolvedLaunch: GrokLaunch | null = null;

/** Cached + deduped probe; `[]` on any failure (caller falls back). */
export async function discoverGrokModels(
  bin: string,
  opts: { spawnFn?: ProbeSpawn; timeoutMs?: number; now?: number; args?: string[] } = {},
): Promise<ModelDescriptor[]> {
  const args = opts.args ?? GROK_XAI_LAUNCH.args;
  const key = launchKey(bin, args);
  const now = opts.now ?? Date.now();
  const entry = cached.get(key);
  if (entry && now - entry.at < (entry.failed ? PROBE_FAIL_TTL_MS : PROBE_TTL_MS)) return entry.models;
  let pending = inflight.get(key);
  if (!pending) {
    pending = probeGrokModels(bin, opts)
      .then((models) => { cached.set(key, { at: Date.now(), models }); return models; })
      .catch(() => { cached.set(key, { at: Date.now(), models: [], failed: true }); return [] as ModelDescriptor[]; })
      .finally(() => { inflight.delete(key); });
    inflight.set(key, pending);
  }
  return pending;
}

/**
 * Models for the catalogue. An injected spawnFn stays on `grok agent stdio`
 * (tests). Otherwise probe `agent acp` first and keep that launch when it
 * returns the merged catalogue, so session start uses the same CLI.
 */
export async function discoverGrokCatalogue(
  opts: { spawnFn?: ProbeSpawn; timeoutMs?: number; now?: number } = {},
): Promise<ModelDescriptor[]> {
  if (opts.spawnFn) {
    resolvedLaunch = GROK_XAI_LAUNCH;
    return discoverGrokModels('grok', { ...opts, args: GROK_XAI_LAUNCH.args });
  }
  const unified = await discoverGrokModels(GROK_UNIFIED_LAUNCH.bin, {
    args: GROK_UNIFIED_LAUNCH.args,
    timeoutMs: opts.timeoutMs ?? 20_000,
    now: opts.now,
  });
  if (unified.length >= UNIFIED_CATALOGUE_MIN) {
    resolvedLaunch = GROK_UNIFIED_LAUNCH;
    return unified;
  }
  // Never downgrade back to xAI grok once the unified catalogue has succeeded in this process.
  if (resolvedLaunch?.bin === GROK_UNIFIED_LAUNCH.bin) {
    return [];
  }
  const xai = await discoverGrokModels(GROK_XAI_LAUNCH.bin, {
    args: GROK_XAI_LAUNCH.args,
    timeoutMs: opts.timeoutMs,
    now: opts.now,
  });
  const picked = pickGrokCatalogue(unified, xai);
  if (picked.models.length > 0) resolvedLaunch = picked.launch;
  return picked.models;
}

/** Launch chosen by the last successful catalogue probe. Default is xAI grok. */
export function peekGrokLaunch(): GrokLaunch {
  return resolvedLaunch ?? GROK_XAI_LAUNCH;
}

export function hasGrokLaunch(): boolean {
  return resolvedLaunch !== null;
}

/** Last successful probe result, no spawn. Omit bin to take whichever launch won. */
export function peekGrokModels(bin?: string, args?: string[]): ModelDescriptor[] {
  if (bin) {
    const entry = cached.get(launchKey(bin, args ?? GROK_XAI_LAUNCH.args));
    return entry && !entry.failed && entry.models.length > 0 ? entry.models : [];
  }
  if (resolvedLaunch) {
    const entry = cached.get(launchKey(resolvedLaunch.bin, resolvedLaunch.args));
    if (entry && !entry.failed && entry.models.length > 0) return entry.models;
  }
  for (const entry of cached.values()) {
    if (!entry.failed && entry.models.length > 0) return entry.models;
  }
  return [];
}

/** Test hook. */
export function resetGrokModelsProbeCache(): void {
  cached.clear();
  inflight.clear();
  resolvedLaunch = null;
  effortCaps.clear();
  modelIdByName.clear();
}

/** Test-only: directly set the resolved launch (e.g. to GROK_UNIFIED_LAUNCH)
 *  without spawning a real probe. Must be paired with resetGrokModelsProbeCache()
 *  in afterEach to avoid bleed between test files. */
export function setGrokLaunchForTesting(launch: GrokLaunch): void {
  resolvedLaunch = launch;
}
