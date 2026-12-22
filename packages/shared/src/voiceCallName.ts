/** Spoken name for a voice call: first five words of the chat title. */
export function voiceCallName(title: string): string {
  const words = title.trim().split(/\s+/).filter(Boolean).slice(0, 5);
  if (words.length === 0) return 'Untitled chat';
  const name = words.join(' ').replace(/[\p{P}\p{S}]+$/u, '').trim();
  return name || 'Untitled chat';
}
