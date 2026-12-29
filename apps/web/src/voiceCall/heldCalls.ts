import type { AgentStatus } from '@tierwyn/shared';
import type { CallLine, PickupReport } from './callLine.js';
import { IDLE_TURN_WATCH, stepTurnWatch, type TurnWatch } from './turnWatch.js';

export const MAX_CALLS = 3;
export const CALLS_KEY = 'tierwyn.voiceCall.calls';
const LEGACY_KEY = 'tierwyn.voiceCall.active';

export type HeldFact = 'approval' | 'error' | 'answer' | 'finished';

export interface HeldNews {
  at: number;
  tries: number;
}

export interface HeldCall {
  callId: string;
  conversationId: string;
  title: string;
  fact: HeldFact | null;
  replay: boolean;
  heardTs?: number;
  watch: TurnWatch;
  news: HeldNews | null;
  btwIds: string[];
}

export interface SavedLine {
  callId: string;
  conversationId: string;
  title: string;
}

/**
 * Holding never asks for a re-read, even when it cuts speech off. A report still queued
 * or in flight has moved the cursor without being spoken, so the server's own cursor decides;
 * if it finishes while held, speak() marks the row for replay.
 */
export function holdLine(line: CallLine): HeldCall {
  return {
    callId: line.callId,
    conversationId: line.conversationId,
    title: line.title,
    fact: line.spokenInteraction ? 'approval' : null,
    replay: false,
    ...(line.lastSpokenMsgTs != null && !line.turnQueue.reportPending ? { heardTs: line.lastSpokenMsgTs } : {}),
    watch: { sawRunning: line.watch.sawRunning, gap: line.watch.gap },
    news: null,
    btwIds: [...line.pendingBtw],
  };
}

export function pickupFor(row: HeldCall): PickupReport {
  if (row.replay) return { replay: true };
  return { ifFresh: true, ...(row.heardTs != null ? { heardTs: row.heardTs } : {}) };
}

export function stepHeldCalls(
  rows: HeldCall[],
  i: { statuses: Record<string, AgentStatus>; synced: boolean; now: number; onScreen?: string },
): HeldCall[] {
  let changed = false;
  const next = rows.map((row) => {
    const st = i.statuses[row.conversationId];
    const running = st === 'running' || st === 'waiting';
    const { watch, edge } = stepTurnWatch(row.watch, { running, synced: i.synced });
    let fact = row.fact;
    let news = row.news;
    if (i.synced) {
      if (st === 'waiting') {
        if (fact !== 'approval') news = { at: i.now, tries: 0 };
        fact = 'approval';
      } else if (edge === 'end' || edge === 'end-after-gap') {
        fact = st === 'error' ? 'error' : 'finished';
        news = { at: i.now, tries: 0 };
      } else if (fact === 'approval') {
        fact = null;
        news = null;
      }
      if (edge === 'start' && st !== 'waiting') news = null;
    }
    if (i.onScreen === row.conversationId) news = null;
    const watchSame = watch.sawRunning === row.watch.sawRunning && watch.gap === row.watch.gap;
    if (watchSame && fact === row.fact && news === row.news) return row;
    changed = true;
    return { ...row, fact, news, watch };
  });
  return changed ? next : rows;
}

export function answerHeld(rows: HeldCall[], btwId: string, now: number): HeldCall[] {
  if (!rows.some((r) => r.btwIds.includes(btwId))) return rows;
  return rows.map((r) => {
    if (!r.btwIds.includes(btwId)) return r;
    return {
      ...r,
      fact: r.fact === 'approval' ? 'approval' : 'answer',
      news: { at: now, tries: 0 },
    };
  });
}

export function planCallPress(i: {
  conversationId: string;
  lineConversationId: string | null;
  starting: boolean;
  held: HeldCall[];
}): 'hangup' | 'resume' | 'start' | 'full' {
  if (i.starting) return 'hangup';
  if (i.lineConversationId === i.conversationId) return 'hangup';
  if (i.held.some((r) => r.conversationId === i.conversationId)) return 'resume';
  const live = i.lineConversationId ? 1 : 0;
  if (live + i.held.length >= MAX_CALLS) return 'full';
  return 'start';
}

export function heldLabel(row: HeldCall): string {
  if (row.fact === 'approval') return 'Needs approval';
  if (row.fact === 'error') return 'Hit an error';
  if (row.fact === 'answer') return 'Has an answer';
  if (row.fact === 'finished') return 'Has an update';
  if (row.replay) return 'Has an update';
  return 'On hold';
}

function parseHeld(raw: unknown): HeldCall | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.callId !== 'string' || typeof o.conversationId !== 'string' || typeof o.title !== 'string') return null;
  const fact = o.fact === 'approval' || o.fact === 'error' || o.fact === 'finished' || o.fact === 'answer' ? o.fact : null;
  const replay = o.replay === true;
  const watchRaw = o.watch && typeof o.watch === 'object' ? o.watch as Record<string, unknown> : null;
  const watch: TurnWatch = watchRaw
    ? { sawRunning: watchRaw.sawRunning === true, gap: watchRaw.gap === true }
    : IDLE_TURN_WATCH;
  const heardTs = typeof o.heardTs === 'number' && Number.isFinite(o.heardTs) ? o.heardTs : undefined;
  let news: HeldNews | null = null;
  if (o.news && typeof o.news === 'object') {
    const n = o.news as Record<string, unknown>;
    if (typeof n.at === 'number' && Number.isFinite(n.at) && typeof n.tries === 'number' && Number.isFinite(n.tries)) {
      news = { at: n.at, tries: n.tries };
    }
  }
  const btwIds = Array.isArray(o.btwIds)
    ? o.btwIds.filter((x): x is string => typeof x === 'string')
    : [];
  return {
    callId: o.callId,
    conversationId: o.conversationId,
    title: o.title,
    fact,
    replay,
    ...(heardTs != null ? { heardTs } : {}),
    watch,
    news,
    btwIds,
  };
}

export function saveCalls(s: Pick<Storage, 'setItem'>, line: SavedLine | null, held: HeldCall[]): void {
  try {
    s.setItem(CALLS_KEY, JSON.stringify({ line, held }));
  } catch { /* ignore */ }
}

export function loadCalls(s: Pick<Storage, 'getItem' | 'removeItem'>): { held: HeldCall[]; rejoin: string | null } {
  try { s.removeItem(LEGACY_KEY); } catch { /* ignore */ }
  try {
    const raw = s.getItem(CALLS_KEY);
    if (!raw) return { held: [], rejoin: null };
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { held: [], rejoin: null };
    const doc = parsed as { held?: unknown; line?: unknown };
    if (!Array.isArray(doc.held)) return { held: [], rejoin: null };
    const held = doc.held.map(parseHeld).filter((r): r is HeldCall => r != null);
    let rejoin: string | null = null;
    const line = parseHeld(doc.line) ?? (doc.line && typeof doc.line === 'object'
      ? parseHeld({ ...(doc.line as object), fact: null, replay: false, watch: IDLE_TURN_WATCH })
      : null);
    if (line) {
      held.push({
        callId: line.callId,
        conversationId: line.conversationId,
        title: line.title,
        fact: null,
        replay: false,
        watch: IDLE_TURN_WATCH,
        news: null,
        btwIds: [],
      });
      rejoin = line.conversationId;
    }
    return { held, rejoin };
  } catch {
    return { held: [], rejoin: null };
  }
}
