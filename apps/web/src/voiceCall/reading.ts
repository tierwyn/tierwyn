/** Wrap a voice-forwarded prompt with an optional labelled reading. */
export function wrapForwardedText(verbatim: string, reading?: string): string {
  const v = verbatim.trim();
  const r = reading?.trim();
  if (!r) return v;
  return `${v}\n\n(Voice assistant's reading, may be wrong; the operator's words above take precedence: ${r})`;
}
