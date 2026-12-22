import { readFileSync } from 'node:fs';
import { VOICE_CALL_DEFAULTS } from '@tierwyn/shared';
import { describe, expect, it } from 'vitest';

const src = readFileSync(new URL('./SettingsModal.tsx', import.meta.url), 'utf8');

/** Stored but read by nothing yet: a control would do nothing. */
const UNUSED = ['speculative'];

describe('Settings → Voice → Voice call', () => {
  it.each(Object.keys(VOICE_CALL_DEFAULTS).filter((k) => !UNUSED.includes(k)))('%s can be changed in the UI', (key) => {
    expect(src).toMatch(new RegExp(`saveVoice\\(\\{ call: \\{ ${key}\\b`));
  });

  it('clearing a number field falls back to the shared default', () => {
    expect(src).toContain('|| VOICE_CALL_DEFAULTS.silenceMs');
    expect(src).toContain('|| VOICE_CALL_DEFAULTS.maxUtteranceSec');
  });
});
