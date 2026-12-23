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

/**
 * Spoken-message cursor once a turn's report is posted. The server's report covers
 * everything up to now, so the same reply must not be reported again when it lands
 * on screen later (chat switched back, transcript refetched, late event flush).
 * `viewedTs` is the call chat's latest message, null when another chat is on screen;
 * it wins when this device's clock runs behind the server's.
 */
export function cursorAfterReport(viewedTs: number | null, now: number): number {
  return Math.max(viewedTs ?? 0, now);
}
