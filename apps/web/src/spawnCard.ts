import type { AgentStatus, SpawnMarker } from '@tierwyn/shared';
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

/** Status word for the line under a spawned card. A child that is busy now wins
 *  over 'stalled' (a stuck work request may just be waiting on the operator). */
export function spawnStatus(terminalKind: string | undefined, live: AgentStatus | undefined): string {
  const busy = live === 'running' ? 'running' : live === 'waiting' ? 'waiting for input' : undefined;
  if (terminalKind && !(terminalKind === 'stalled' && busy)) {
    return terminalKind === 'result' ? 'completed' : terminalKind;
  }
  return busy ?? (live === 'error' ? 'error' : 'idle');
}
