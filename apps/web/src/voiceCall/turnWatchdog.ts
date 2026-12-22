/**
 * Abort a turn that has gone silent. Without it a stalled response keeps the
 * in-flight slot forever and every later utterance queues behind it unheard.
 */

// ponytail: fixed limit. A cold front model has taken 44 s to its first word;
// make it a setting if slower models are used for calls.
export const TURN_STALL_MS = 60_000;

export interface TurnWatchdog {
  /** The server sent something: restart the countdown. */
  touch(): void;
  stop(): void;
  /** True when the watchdog, not the caller, aborted the turn. */
  readonly stalled: boolean;
}

export function startTurnWatchdog(ac: AbortController, ms = TURN_STALL_MS): TurnWatchdog {
  let stalled = false;
  let handle: ReturnType<typeof setTimeout> | undefined;
  const stop = () => clearTimeout(handle);
  const touch = () => {
    stop();
    handle = setTimeout(() => {
      if (ac.signal.aborted) return;
      stalled = true;
      ac.abort();
    }, ms);
  };
  touch();
  return { touch, stop, get stalled() { return stalled; } };
}
