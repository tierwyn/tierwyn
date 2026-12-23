import type { SpawnMarker } from '@tierwyn/shared';
import { spawnResultSpeakText } from './speak.js';

/** Plain line shown at the top of a marker card, above the child link. */
export function spawnCardNote(sm: SpawnMarker): string | undefined {
  if (sm.kind === 'handover') return sm.text || undefined;
  return sm.fallbackNote;
}

/** Result prose without the fallback note (shown separately) or the `◀ result:` prefix. */
export function spawnResultBody(sm: SpawnMarker): string {
  const text = sm.text ?? '';
  const prefix = sm.fallbackNote ? `${sm.fallbackNote}\n\n` : '';
  return spawnResultSpeakText(text.startsWith(prefix) ? text.slice(prefix.length) : text);
}
