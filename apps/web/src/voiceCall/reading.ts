const BARE_VOICE_REPLY = /^(?:yes|yeah|yep|yup|sure|ok|okay|please|go\s+ahead|ask(?:\s+it|\s+that)?|do\s+(?:it|that)|send\s+it|that\s+one|the\s+other\s+one|sounds\s+good)(?:[.,!?\s]+(?:please|ask|go\s+ahead|do\s+(?:it|that)|send\s+it|thanks|thank\s+you))*[.,!?]*$/i;

/** Wrap a voice-forwarded prompt with an optional labelled reading. */
export function wrapForwardedText(verbatim: string, reading?: string): string {
  const v = verbatim.trim();
  const r = reading?.trim();
  if (!r) return v;
  // Short bare replies ("yes, please", "yes, ask") are addressed to the voice assistant;
  // promote the resolved reading to the primary prompt so the agent sees the real request first.
  const words = v.split(/\s+/);
  if (words.length <= 4 && BARE_VOICE_REPLY.test(v)) {
    return `${r}\n\n(Operator replied "${v}" to the voice assistant.)`;
  }
  return `${v}\n\n(Voice assistant's reading, may be wrong; the operator's words above take precedence: ${r})`;
}
