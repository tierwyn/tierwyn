/** Which client turn is in flight, and what to do with a new one. */

export type VoiceTurnKind = 'hello' | 'report' | 'utterance' | 'flush';

export type TurnGateAction = 'send' | 'queue' | 'skip' | 'barge';

/**
 * Reports never abort an utterance (the operator's words would be dropped).
 * A new utterance while one is in flight is queued so a short pause + more
 * speech keeps both halves. Barge-in (TTS playing) aborts the spoken reply.
 */
export function decideIncomingTurn(
  kind: VoiceTurnKind,
  inFlight: VoiceTurnKind | null,
  ttsPlaying: boolean,
): TurnGateAction {
  if (kind === 'report') {
    if (inFlight === 'utterance') return 'queue';
    if (inFlight) return 'skip';
    return 'send';
  }
  if (kind === 'utterance') {
    if (ttsPlaying) return 'barge';
    if (inFlight) return 'queue';
    return 'send';
  }
  if (inFlight) return 'skip';
  return 'send';
}
