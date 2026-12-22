/** Which client turn is in flight, and what to do with a new one. */

export type VoiceTurnKind = 'hello' | 'report' | 'progress' | 'utterance' | 'flush' | 'btw';

export type TurnGateAction = 'send' | 'queue' | 'skip' | 'barge';

/**
 * Reports and BTW answers never abort an utterance (the operator's words would be dropped).
 * Progress updates skip whenever any turn is in flight (a stale progress line
 * is worthless and the end-of-turn report will cover it).
 * A new utterance while one is in flight is queued so a short pause + more
 * speech keeps both halves. Barge-in (TTS playing) aborts the spoken reply;
 * VoiceTurnQueue.offer() rules it out while an utterance is still undecided.
 */
export function decideIncomingTurn(
  kind: VoiceTurnKind,
  inFlight: VoiceTurnKind | null,
  ttsPlaying: boolean,
): TurnGateAction {
  if (kind === 'btw') {
    return inFlight ? 'queue' : 'send';
  }
  if (kind === 'report') {
    if (inFlight === 'utterance' || inFlight === 'progress') return 'queue';
    if (inFlight) return 'skip';
    return 'send';
  }
  if (kind === 'progress') {
    return inFlight ? 'skip' : 'send';
  }
  if (kind === 'utterance') {
    if (ttsPlaying) return 'barge';
    if (inFlight) return 'queue';
    return 'send';
  }
  if (inFlight) return 'skip';
  return 'send';
}
