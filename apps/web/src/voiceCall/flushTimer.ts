/** After a W/hold, flush the stranded prefix if the operator stays silent. */

export function flushDelayMs(silenceMs: number): number {
  const n = Math.round(Number(silenceMs));
  const ms = Number.isFinite(n) && n > 0 ? n : 1400;
  return Math.max(4000, 3 * ms);
}

export interface FlushTimer {
  arm(opts: { prefix: string; silenceMs: number; onFire: (prefix: string) => void }): void;
  cancel(): void;
  readonly pending: boolean;
}

export function createFlushTimer(): FlushTimer {
  let handle: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;

  function cancel(): void {
    generation += 1;
    if (handle != null) {
      clearTimeout(handle);
      handle = undefined;
    }
  }

  function arm(opts: { prefix: string; silenceMs: number; onFire: (prefix: string) => void }): void {
    cancel();
    const prefix = opts.prefix.trim();
    if (!prefix) return;
    const token = generation;
    handle = setTimeout(() => {
      handle = undefined;
      if (token !== generation) return;
      opts.onFire(prefix);
    }, flushDelayMs(opts.silenceMs));
  }

  return {
    arm,
    cancel,
    get pending() {
      return handle != null;
    },
  };
}
