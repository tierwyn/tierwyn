/**
 * Client-side voice-call forward routing (§5.2).
 * Voice never force-steers and never answers approval cards.
 */

export type CallSendAction = 'prompt' | 'steer' | 'blocked';

export type CallSteerClass = 'live' | 'force' | 'queue';

export interface CallSendInput {
  agentStatus: string;
  hasProfile: boolean;
  pendingInteraction: boolean;
  steerClass: CallSteerClass;
}

export interface CallSendDecision {
  action: CallSendAction;
  /** Client-authored spoken note. Absent when the front model's own ack is enough. */
  note?: string;
}

const BLOCKED_NO_PROFILE = 'Pick an agent in the app first.';
const BLOCKED_APPROVAL = "It's waiting for your approval on screen.";
const QUEUED_NOTE = "I'll pass it on when it finishes.";

/** Last unresolved interaction_request in transcript order. */
export function lastPendingInteraction<T extends {
  type: string;
  payload?: { requestId?: string };
}>(events: T[]): T | undefined {
  const open = new Map<string, T>();
  for (const e of events) {
    const id = e.payload?.requestId;
    if (e.type === 'interaction_request' && id) open.set(id, e);
    else if (e.type === 'interaction_resolved' && id) open.delete(id);
  }
  return [...open.values()].at(-1);
}

export function decideCallSend(opts: CallSendInput): CallSendDecision {
  if (!opts.hasProfile) {
    return { action: 'blocked', note: BLOCKED_NO_PROFILE };
  }
  if (opts.pendingInteraction) {
    return { action: 'blocked', note: BLOCKED_APPROVAL };
  }
  if (opts.agentStatus === 'running') {
    if (opts.steerClass === 'live') return { action: 'steer' };
    return { action: 'steer', note: QUEUED_NOTE };
  }
  return { action: 'prompt' };
}
