import type { Database } from 'better-sqlite3';
import type { NeedsYouItem, ServerFrame, SuperUpdatedFrame } from '@tierwyn/shared';
import { listSupers } from '../repositories/super.js';
import { computeNeedsYou, EMPTY_NEEDS_YOU_PROBE, type NeedsYouProbe } from './compute.js';

const DEFAULT_DEBOUNCE_MS = 2000;
const DEFAULT_TICK_MS = 5 * 60_000;

const NEEDS_YOU_POKE_TYPES = new Set([
  'session_ended',
  'conversation_updated',
  'conversations_changed',
  'global_task_updated',
  'timers_changed',
  'spawn_request_updated',
  'schedule_updated',
]);

export function shouldPokeNeedsYou(payload: object): boolean {
  const type = (payload as { type?: string }).type;
  return !!type && NEEDS_YOU_POKE_TYPES.has(type);
}

function signature(items: readonly NeedsYouItem[]): string {
  return items
    .map((i) => `${i.kind}:${i.refId}:${i.since}:${i.title}:${i.projectName ?? ''}:${i.superName ?? ''}:${i.action}:${i.detail ?? ''}`)
    .join('\n');
}

function mergeChanged(
  a: SuperUpdatedFrame['changed'] | undefined,
  b: SuperUpdatedFrame['changed'] | undefined,
): SuperUpdatedFrame['changed'] | undefined {
  if (!a && !b) return undefined;
  const cardIds = [...new Set([...(a?.cardIds ?? []), ...(b?.cardIds ?? [])])];
  const requestIds = [...new Set([...(a?.requestIds ?? []), ...(b?.requestIds ?? [])])];
  const out: NonNullable<SuperUpdatedFrame['changed']> = {};
  if (cardIds.length) out.cardIds = cardIds;
  if (requestIds.length) out.requestIds = requestIds;
  return Object.keys(out).length ? out : undefined;
}

export function createNeedsYouScheduler(i: {
  getDb(): Database;
  broadcastAll(f: ServerFrame): void;
  debounceMs?: number;
  tickMs?: number;
  probe?: NeedsYouProbe;
  now?: () => number;
}): { poke(changed?: SuperUpdatedFrame['changed']): void; stop(): void } {
  const debounceMs = i.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const tickMs = i.tickMs ?? DEFAULT_TICK_MS;
  const probe = i.probe ?? EMPTY_NEEDS_YOU_PROBE;
  const getNow = i.now ?? (() => Date.now());
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pendingChanged: SuperUpdatedFrame['changed'] | undefined;
  let lastGlobalSig: string | undefined;
  const lastSuperSigs = new Map<string, string>();

  function flush(): void {
    timer = null;
    const changed = pendingChanged;
    pendingChanged = undefined;
    try {
      const db = i.getDb();
      const now = getNow();
      const items = computeNeedsYou(db, now, probe);
      const globalSig = signature(items);
      if (globalSig !== lastGlobalSig) {
        lastGlobalSig = globalSig;
        i.broadcastAll({ type: 'needs_you_updated' });
      }

      const supers = listSupers(db);
      const activeIds = new Set(supers.map((s) => s.id));
      for (const k of lastSuperSigs.keys()) {
        if (!activeIds.has(k)) lastSuperSigs.delete(k);
      }
      for (const row of supers) {
        const superItems = items.filter((item) => item.superId === row.id);
        const superSig = signature(superItems);
        if (!changed && superSig === lastSuperSigs.get(row.id)) continue;
        lastSuperSigs.set(row.id, superSig);
        const frame: SuperUpdatedFrame = {
          type: 'super_updated',
          superId: row.id,
          needsYou: superItems.length,
        };
        if (changed) frame.changed = changed;
        i.broadcastAll(frame);
      }
    } catch (err) {
      console.warn('[needs-you] flush failed:', err instanceof Error ? err.message : err);
      if (changed) {
        try {
          for (const row of listSupers(i.getDb())) {
            i.broadcastAll({ type: 'super_updated', superId: row.id, needsYou: 0, changed });
          }
        } catch { /* ignore secondary failure */ }
      }
    }
  }

  function poke(changed?: SuperUpdatedFrame['changed']): void {
    pendingChanged = mergeChanged(pendingChanged, changed);
    if (timer) return;
    timer = setTimeout(flush, debounceMs);
  }

  const interval = tickMs > 0 ? setInterval(() => poke(), tickMs) : null;
  interval?.unref?.();

  return {
    poke,
    stop() {
      if (timer) clearTimeout(timer);
      timer = null;
      if (interval) clearInterval(interval);
    },
  };
}
