import { describe, expect, it } from 'vitest';
import { joinVoiceFrame, voiceCallAdapterText, VOICE_CALL_FRAME } from './frame.js';

describe('joinVoiceFrame', () => {
  it('returns the frame alone when voiceCall is set and there is no prior prefix', () => {
    expect(joinVoiceFrame(undefined, true)).toBe(VOICE_CALL_FRAME);
    expect(joinVoiceFrame('', true)).toBe(VOICE_CALL_FRAME);
    expect(joinVoiceFrame('   ', true)).toBe(VOICE_CALL_FRAME);
  });

  it('joins an existing prefix with a blank line', () => {
    const rules = '## Operator rules\nalways worktrees\n---';
    expect(joinVoiceFrame(rules, true)).toBe(`${rules}\n\n${VOICE_CALL_FRAME}`);
  });

  it('leaves a non-voice prefix unchanged and returns undefined when empty', () => {
    expect(joinVoiceFrame('rules here', false)).toBe('rules here');
    expect(joinVoiceFrame(undefined, false)).toBeUndefined();
    expect(joinVoiceFrame(undefined)).toBeUndefined();
  });
});

describe('voiceCallAdapterText', () => {
  it('prefixes the operator text for voice turns', () => {
    expect(voiceCallAdapterText('run the tests', true)).toBe(
      `${VOICE_CALL_FRAME}\n\nrun the tests`,
    );
  });

  it('leaves non-voice text unchanged', () => {
    expect(voiceCallAdapterText('run the tests')).toBe('run the tests');
    expect(voiceCallAdapterText('run the tests', false)).toBe('run the tests');
  });
});
