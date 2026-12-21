/** Delay a voice-call forward so the operator can cancel it. */

export function clampSendDelayMs(raw: unknown): number {
  const n = Math.round(Number(raw));
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(5000, n);
}

export function isScratchThat(text: string): boolean {
  const n = text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return n === 'scratch that' || n === 'cancel' || n === 'no wait' || n === 'stop that';
}

export interface PendingSend {
  text: string;
  reading?: string;
  readOnly?: true;
}

export interface SendWindow {
  arm(opts: {
    text: string;
    reading?: string;
    readOnly?: true;
    delayMs: number;
    onSend: (pending: PendingSend) => void;
  }): void;
  /** Cancel a pending send. Returns true if something was cancelled. */
  cancel(): boolean;
  /** Fire immediately if pending (used when a newer forward arrives). */
  flush(): boolean;
  /**
   * Operator started speaking: stop the countdown and hold the send until
   * the caller flushes or cancels (that utterance decides). `maxMs` is a
   * safety net that fires anyway. Returns true if a send was pending.
   */
  pause(maxMs?: number): boolean;
  readonly pending: PendingSend | null;
}

export function createSendWindow(): SendWindow {
  let handle: ReturnType<typeof setTimeout> | undefined;
  let pending: PendingSend | null = null;
  let onSend: ((pending: PendingSend) => void) | undefined;
  let generation = 0;

  function clearTimer(): void {
    if (handle != null) {
      clearTimeout(handle);
      handle = undefined;
    }
  }

  function fire(): boolean {
    const cur = pending;
    const send = onSend;
    pending = null;
    onSend = undefined;
    clearTimer();
    if (!cur || !send) return false;
    send(cur);
    return true;
  }

  return {
    arm(opts) {
      if (pending) fire();
      const delay = clampSendDelayMs(opts.delayMs);
      const next: PendingSend = {
        text: opts.text,
        ...(opts.reading ? { reading: opts.reading } : {}),
        ...(opts.readOnly ? { readOnly: true as const } : {}),
      };
      if (delay <= 0) {
        opts.onSend(next);
        return;
      }
      generation += 1;
      const token = generation;
      pending = next;
      onSend = opts.onSend;
      handle = setTimeout(() => {
        if (token !== generation) return;
        fire();
      }, delay);
    },
    cancel() {
      if (!pending) return false;
      generation += 1;
      pending = null;
      onSend = undefined;
      clearTimer();
      return true;
    },
    flush() {
      return fire();
    },
    pause(maxMs = 10_000) {  // ponytail: fixed safety net; a 'scratch that' round trip is ~4 s
      if (!pending) return false;
      clearTimer();
      generation += 1;
      const token = generation;
      handle = setTimeout(() => {
        if (token !== generation) return;
        fire();
      }, maxMs);
      return true;
    },
    get pending() {
      return pending;
    },
  };
}
