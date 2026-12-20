/**
 * Adapter-only prefix for voice-forwarded prompts and steers.
 * Persisted event text stays the operator's verbatim words.
 */

export const VOICE_CALL_FRAME =
  '[Voice call: the operator\'s own words, transcribed by speech-to-text, so names and technical terms may be misheard. "The agent" means you.]';

/** Join an existing adapterPrefix (e.g. updated operator rules) with the voice frame. */
export function joinVoiceFrame(existing: string | undefined, voiceCall?: boolean): string | undefined {
  const prior = existing?.trim() ? existing : undefined;
  if (!voiceCall) return prior;
  return prior ? `${prior}\n\n${VOICE_CALL_FRAME}` : VOICE_CALL_FRAME;
}

/** Prefix adapter-bound user text for a fresh-session voice prompt. */
export function voiceCallAdapterText(userText: string, voiceCall?: boolean): string {
  return voiceCall ? `${VOICE_CALL_FRAME}\n\n${userText}` : userText;
}
