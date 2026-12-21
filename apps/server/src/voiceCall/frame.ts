import type { VoiceCallFlag } from '@tierwyn/shared';

/**
 * Adapter-only prefix for voice-forwarded prompts and steers.
 * Persisted event text stays the operator's verbatim words.
 */

export const VOICE_CALL_FRAME =
  '[Voice call: the operator\'s own words, transcribed by speech-to-text, so names and technical terms may be misheard. "The agent" means you.]';

export const VOICE_READONLY_NOTE =
  '[Voice-call side question: answer in at most two sentences. Read only: do not modify files, commit, install, or run commands that change state.]';

function frameFor(voiceCall?: VoiceCallFlag | boolean): string | undefined {
  if (!voiceCall) return undefined;
  return voiceCall === 'readonly' ? `${VOICE_CALL_FRAME}\n${VOICE_READONLY_NOTE}` : VOICE_CALL_FRAME;
}

/** Join an existing adapterPrefix (e.g. updated operator rules) with the voice frame. */
export function joinVoiceFrame(existing: string | undefined, voiceCall?: VoiceCallFlag | boolean): string | undefined {
  const prior = existing?.trim() ? existing : undefined;
  const frame = frameFor(voiceCall);
  if (!frame) return prior;
  return prior ? `${prior}\n\n${frame}` : frame;
}

/** Prefix adapter-bound user text for a fresh-session voice prompt. */
export function voiceCallAdapterText(userText: string, voiceCall?: VoiceCallFlag | boolean): string {
  const frame = frameFor(voiceCall);
  return frame ? `${frame}\n\n${userText}` : userText;
}
