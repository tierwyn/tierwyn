/**
 * Detects the start and end of the call agent's turn. While the socket is down,
 * or up but not yet resynced, statuses are unknown: ws.ts has dropped the
 * running/waiting entries, which must not read as "turn ended".
 */

export interface TurnWatch {
  sawRunning: boolean;
  /** Statuses were unknown at some point during this turn. */
  gap: boolean;
}

export interface TurnWatchInput {
  running: boolean;
  synced: boolean;
}

/** `end-after-gap`: ended while disconnected, so on-screen events may be stale. */
export type TurnEdge = 'start' | 'end' | 'end-after-gap';

export const IDLE_TURN_WATCH: TurnWatch = { sawRunning: false, gap: false };

export function stepTurnWatch(watch: TurnWatch, i: TurnWatchInput): { watch: TurnWatch; edge: TurnEdge | null } {
  if (!i.synced) return { watch: { sawRunning: watch.sawRunning, gap: watch.sawRunning }, edge: null };
  if (i.running) return { watch: { sawRunning: true, gap: false }, edge: watch.sawRunning ? null : 'start' };
  if (!watch.sawRunning) return { watch: IDLE_TURN_WATCH, edge: null };
  return { watch: IDLE_TURN_WATCH, edge: watch.gap ? 'end-after-gap' : 'end' };
}
