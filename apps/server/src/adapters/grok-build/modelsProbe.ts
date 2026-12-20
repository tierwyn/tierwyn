/**
 * Full unified model list for grok-build (Cursor + Grok CLIs merged into one
 * binary): spawn `grok agent stdio`, `initialize`, `session/new`, read
 * `models.availableModels`, kill the child. ~/.grok/models_cache.json only holds
 * the xAI subset, so it is the fallback, not the source.
 *
 * Reads only model ids / names / context sizes — never credentials.
 */

import { spawn } from 'child_process';
import type { ChildProcess } from 'child_process';
import { tmpdir } from 'os';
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

/** `session/new` result → descriptors. Skips `default` (Auto) and malformed rows. */
export function parseAvailableModels(result: unknown): ModelDescriptor[] {
  const models = (result as { models?: { availableModels?: unknown } } | null)?.models?.availableModels;
  if (!Array.isArray(models)) return [];
  const out: ModelDescriptor[] = [];
  const seen = new Set<string>();
  for (const m of models) {
    if (!m || typeof m !== 'object') continue;
    const rec = m as { modelId?: unknown; name?: unknown; _meta?: unknown };
    const id = rec.modelId;
    if (typeof id !== 'string' || !id || id === 'default' || seen.has(id)) continue;
    seen.add(id);
    const name = typeof rec.name === 'string' && rec.name ? rec.name : id;
    const meta = (rec._meta && typeof rec._meta === 'object' ? rec._meta : {}) as { totalContextTokens?: unknown };
    const desc: ModelDescriptor = {
      name: id,
      label: `Grok Build · ${name}`,
      provider: providerForModel(id),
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

/** One probe. Rejects on timeout / spawn failure / empty list. Always kills the child. */
export async function probeGrokModels(
  bin: string,
  opts: { spawnFn?: ProbeSpawn; timeoutMs?: number } = {},
): Promise<ModelDescriptor[]> {
  const spawnFn: ProbeSpawn = opts.spawnFn ?? ((cmd, args, o) => spawn(cmd, args, {
    stdio: ['pipe', 'pipe', 'ignore'],
    cwd: o.cwd,
    env: buildChildEnv(undefined, undefined, 'grok-build'),
    detached: true,
  }));
  const proc = spawnFn(bin, ['agent', 'stdio'], { cwd: tmpdir() });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (!proc.stdin || !proc.stdout) throw new Error('grok probe: no stdio');
    const rpc = new GrokRpc(proc.stdin, proc.stdout);
    const run = (async () => {
      await rpc.initialize();
      const res = await rpc.send('session/new', { cwd: tmpdir(), mcpServers: [] });
      const models = parseAvailableModels(res);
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

let cached: { at: number; bin: string; models: ModelDescriptor[]; failed?: boolean } | null = null;
let inflight: Promise<ModelDescriptor[]> | null = null;

/** Cached + deduped probe; `[]` on any failure (caller falls back). */
export async function discoverGrokModels(
  bin: string,
  opts: { spawnFn?: ProbeSpawn; timeoutMs?: number; now?: number } = {},
): Promise<ModelDescriptor[]> {
  const now = opts.now ?? Date.now();
  if (cached && cached.bin === bin && now - cached.at < (cached.failed ? PROBE_FAIL_TTL_MS : PROBE_TTL_MS)) return cached.models;
  if (!inflight) {
    inflight = probeGrokModels(bin, opts)
      .then((models) => { cached = { at: Date.now(), bin, models }; return models; })
      .catch(() => { cached = { at: Date.now(), bin, models: [], failed: true }; return [] as ModelDescriptor[]; })
      .finally(() => { inflight = null; });
  }
  return inflight;
}

/** Last successful probe result, no spawn (start() must not launch a second CLI). */
export function peekGrokModels(bin: string): ModelDescriptor[] {
  return cached && cached.bin === bin ? cached.models : [];
}

/** Test hook. */
export function resetGrokModelsProbeCache(): void { cached = null; inflight = null; effortCaps.clear(); }
