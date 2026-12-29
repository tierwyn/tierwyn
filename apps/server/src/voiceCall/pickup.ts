import type { TranscriptEvent } from '@tierwyn/shared';
import { pendingApprovals } from './facts.js';

function isNews(e: TranscriptEvent): boolean {
  if (e.type === 'error') return true;
  if (e.sender === 'system') return false;
  return e.type === 'message' && (e.payload as { final?: boolean }).final !== false;
}

/** Events a report turn should digest, or `null` when there is nothing new to say. */
export function pickupWindow(
  events: TranscriptEvent[],
  o: { lastReportTs: number | null; heardTs?: number; ifFresh?: boolean; replay?: boolean },
): TranscriptEvent[] | null {
  const full = events.slice(-60);
  const cursorParts: number[] = [];
  if (o.lastReportTs != null && Number.isFinite(o.lastReportTs)) cursorParts.push(o.lastReportTs);
  if (o.heardTs != null && Number.isFinite(o.heardTs)) cursorParts.push(o.heardTs);
  const cursor = cursorParts.length ? Math.max(...cursorParts) : null;
  if (o.replay || cursor == null || (o.ifFresh && pendingApprovals(events).length > 0)) {
    return full;
  }
  const since = events.filter((e) => e.ts > cursor);
  if (since.some(isNews)) return since;
  // Only a status since the cursor: a report would have nothing to say but the last reply again.
  if (o.ifFresh || since.some((e) => e.type === 'prompt') || since.every((e) => e.type === 'status')) return null;
  return since;
}
