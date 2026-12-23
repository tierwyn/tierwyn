import { describe, it, expect } from 'vitest';
import type { SpawnMarker } from '@tierwyn/shared';
import { spawnCardNote, spawnResultBody } from './spawnCard.js';

const note = 'Started on B because A was disabled';
const base: SpawnMarker = { kind: 'spawned', childConversationId: 'c', text: `⇪ spawned → x — ${note}`, fallbackNote: note };

describe('spawn card fallback note', () => {
  it('shows the note on the parent spawned card, not the raw marker text', () => {
    expect(spawnCardNote(base)).toBe(note);
    expect(spawnCardNote({ ...base, fallbackNote: undefined })).toBeUndefined();
    expect(spawnCardNote({ ...base, kind: 'handover', text: 'moved' })).toBe('moved');
  });

  it('keeps the note and prefix out of the result body', () => {
    expect(spawnResultBody({ ...base, kind: 'result', text: `${note}\n\n◀ result: ok` })).toBe('ok');
    expect(spawnResultBody({ ...base, kind: 'result', text: '◀ result: ok', fallbackNote: undefined })).toBe('ok');
  });
});
