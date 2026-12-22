import type { VoiceCallCaption } from '../useVoiceCall.js';
import { VoiceTurnQueue } from './turnQueue.js';
import { createFlushTimer, type FlushTimer } from './flushTimer.js';
import { createSendWindow, type SendWindow } from './sendWindow.js';
import { IDLE_TURN_WATCH, type TurnWatch } from './turnWatch.js';

export type PickupReport = { replay: true } | { ifFresh: true; heardTs?: number };

export interface CallLine {
  callId: string;
  readonly conversationId: string;
  title: string;
  ended: boolean;
  turnQueue: VoiceTurnQueue<Blob>;
  abort: AbortController | null;
  prefix: string;
  flushTimer: FlushTimer;
  sendWindow: SendWindow;
  sendHeld: boolean;
  pendingBtw: Set<string>;
  captions: VoiceCallCaption[];
  watch: TurnWatch;
  runningSince: number | null;
  lastSpokenMsgTs: number | null;
  spokenInteraction: string | null;
  lastSpokenAt: number;
  pickup: PickupReport | null;
  /** Line speech jobs not yet ended (announcements do not increment this). */
  speaking: number;
  guardNext: boolean;
  confirming: boolean;
  /** Next report starts with the call's name. */
  nameNext: boolean;
}

export function createCallLine(i: { callId: string; conversationId: string; title: string }): CallLine {
  return {
    callId: i.callId,
    conversationId: i.conversationId,
    title: i.title,
    ended: false,
    turnQueue: new VoiceTurnQueue<Blob>(),
    abort: null,
    prefix: '',
    flushTimer: createFlushTimer(),
    sendWindow: createSendWindow(),
    sendHeld: false,
    pendingBtw: new Set(),
    captions: [],
    watch: IDLE_TURN_WATCH,
    runningSince: null,
    lastSpokenMsgTs: null,
    spokenInteraction: null,
    lastSpokenAt: 0,
    pickup: null,
    speaking: 0,
    guardNext: false,
    confirming: false,
    nameNext: false,
  };
}

export function forwardRoute(line: CallLine, viewedConversationId: string | undefined):
  { via: 'composer' } | { via: 'server'; callId: string } {
  if (line.conversationId === viewedConversationId) return { via: 'composer' };
  return { via: 'server', callId: line.callId };
}

/** Deliver what the operator already said. Safe to call repeatedly. */
export function settleLine(line: CallLine, postFlush: (prefix: string) => void): void {
  if (line.ended || line.turnQueue.inFlightKind) return;
  line.flushTimer.cancel();
  line.sendHeld = false;
  line.sendWindow.flush();
  const prefix = line.prefix;
  line.prefix = '';
  if (prefix.trim()) postFlush(prefix);
}

export function endLine(line: CallLine): void {
  line.ended = true;
  line.abort?.abort();
  line.abort = null;
  line.turnQueue.reset();
  line.flushTimer.cancel();
  line.sendWindow.cancel();
  line.pendingBtw.clear();
}
