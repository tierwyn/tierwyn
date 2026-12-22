import type { VoiceCallChip } from '../useVoiceCall.js';

/** Which state the call chip shows. In push mode the chip is also the talk button. */
export function deriveChip(s: {
  muted: boolean;
  holding: boolean;
  ttsPlaying: boolean;
  thinking: boolean;
  hearing: boolean;
  agentRunning: boolean;
}): VoiceCallChip {
  if (s.muted) return 'muted';
  // A press must always show, even while an earlier turn is still in flight.
  if (s.holding) return 'hearing';
  if (s.ttsPlaying) return 'speaking';
  if (s.thinking) return 'thinking';
  if (s.hearing) return 'hearing';
  if (s.agentRunning) return 'agent';
  return 'listening';
}
