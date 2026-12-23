import { describe, it, expect } from 'vitest';
import { parseWhisperJsonFull, isSpecialWhisperToken } from '../adapters/whisper.js';
import {
  confidenceFromTokens,
  isReferentialOnly,
  shouldConfirm,
  matchConfirmReply,
  confirmPromptSay,
} from './confidence.js';

/** Spec §1.4 IT clip: "Can you rest our (0.22) tier (0.15) wing (0.17) please?", mean ~0.58. */
const IT_TOKENS = [
  { text: ' Can', p: 0.9 },
  { text: ' you', p: 0.9 },
  { text: ' rest', p: 0.8 },
  { text: ' our', p: 0.22 },
  { text: ' tier', p: 0.15 },
  { text: ' wing', p: 0.17 },
  { text: ' please', p: 0.9 },
];

/** Spec §1.4 US clip: mean 0.84, min 0.42 on "Tier". */
const US_TOKENS = [
  { text: ' Can', p: 0.95 },
  { text: ' you', p: 0.92 },
  { text: ' restart', p: 0.88 },
  { text: ' Tier', p: 0.42 },
  { text: ' wyn', p: 0.81 },
  { text: ' please', p: 0.9 },
];

describe('parseWhisperJsonFull', () => {
  it('reads tokens from transcription[].tokens and skips [_…] specials', () => {
    const tokens = parseWhisperJsonFull({
      result: { text: ' hello world' },
      transcription: [
        {
          text: ' hello world',
          tokens: [
            { text: '[_BEG_]', p: 1, id: 1 },
            { text: ' hello', p: 0.91, id: 2 },
            { text: ' world', p: 0.4, id: 3 },
            { text: '[_EOT_]', p: 1, id: 4 },
          ],
        },
      ],
    });
    expect(tokens).toEqual([
      { text: ' hello', p: 0.91 },
      { text: ' world', p: 0.4 },
    ]);
  });

  it('returns [] for missing or empty json', () => {
    expect(parseWhisperJsonFull(null)).toEqual([]);
    expect(parseWhisperJsonFull({})).toEqual([]);
  });
});

describe('isSpecialWhisperToken', () => {
  it('matches bracket-underscore whisper specials only', () => {
    expect(isSpecialWhisperToken('[_BEG_]')).toBe(true);
    expect(isSpecialWhisperToken('[_TT_123]')).toBe(true);
    expect(isSpecialWhisperToken('hello')).toBe(false);
    expect(isSpecialWhisperToken('[quietly]')).toBe(false);
  });
});

describe('confidenceFromTokens', () => {
  it('flags the IT fixture as low (content word p < 0.3)', () => {
    const s = confidenceFromTokens(IT_TOKENS);
    expect(s.low).toBe(true);
    expect(s.minP).toBe(0.15);
    expect(s.meanP).toBeCloseTo(0.577, 2);
    expect(s.lowTokens).toEqual(['tier', 'wing']);
  });

  it('does not flag the US fixture (min 0.42, mean ~0.81)', () => {
    const s = confidenceFromTokens(US_TOKENS);
    expect(s.low).toBe(false);
    expect(s.minP).toBe(0.42);
    expect(s.meanP).toBeGreaterThan(0.55);
    expect(s.lowTokens).toEqual([]);
  });

  it('flags low when mean p < 0.55 even without a sub-0.3 content word', () => {
    const s = confidenceFromTokens([
      { text: ' hi', p: 0.5 },
      { text: ' there', p: 0.5 },
    ]);
    expect(s.low).toBe(true);
    expect(s.lowTokens).toEqual([]);
  });

  it('is not low when there are no tokens', () => {
    expect(confidenceFromTokens([])).toEqual({ lowTokens: [], low: false });
  });
});

describe('isReferentialOnly', () => {
  it('matches short yes/go-ahead phrases with no reading', () => {
    expect(isReferentialOnly('Yes, go ahead.')).toBe(true);
    expect(isReferentialOnly('that one')).toBe(true);
    expect(isReferentialOnly('the other one')).toBe(true);
    expect(isReferentialOnly('do that')).toBe(true);
  });

  it('rejects when a reading exists, the phrase is long, or it is not in the list', () => {
    expect(isReferentialOnly('yes', 'agree to run tests')).toBe(false);
    expect(isReferentialOnly("Yeah. That's what I meant.")).toBe(false);
    expect(isReferentialOnly('run the tests please')).toBe(false);
  });
});

describe('shouldConfirm', () => {
  const high = confidenceFromTokens(US_TOKENS);
  const low = confidenceFromTokens(IT_TOKENS);

  it('confirms an F with low token p when enabled', () => {
    expect(shouldConfirm({ enabled: true, heard: 'restart tier wing', stats: low })).toBe(true);
  });

  it('confirms a referential-only F with no reading even when tokens are high', () => {
    expect(shouldConfirm({ enabled: true, heard: 'yes go ahead', reading: undefined, stats: high })).toBe(true);
  });

  it('does not confirm when disabled, empty, or a confident non-referential F', () => {
    expect(shouldConfirm({ enabled: false, heard: 'restart tier wing', stats: low })).toBe(false);
    expect(shouldConfirm({ enabled: true, heard: '', stats: low })).toBe(false);
    expect(shouldConfirm({ enabled: true, heard: 'restart Tierwyn please', stats: high })).toBe(false);
  });

  const LONG = 'Okay, can you send the whole transcript to the agent, I mean, to the conversation so that we can figure out why this is happening, when they, you know, coming through twice thing?';

  it('does not confirm a long heard sentence when stats are only mildly low', () => {
    const oneWeak = { minP: 0.27, meanP: 0.8, lowTokens: ['twice'], low: true };
    const meanJustUnder = { minP: 0.35, meanP: 0.53, lowTokens: [], low: true };
    expect(shouldConfirm({ enabled: true, heard: LONG, stats: oneWeak })).toBe(false);
    expect(shouldConfirm({ enabled: true, heard: LONG, stats: meanJustUnder })).toBe(false);
  });

  it('still confirms a long sentence that is badly unsure', () => {
    expect(shouldConfirm({ enabled: true, heard: LONG, stats: { meanP: 0.3, lowTokens: [], low: true } })).toBe(true);
  });

  it('still confirms short low-confidence and referential-only phrases', () => {
    expect(shouldConfirm({ enabled: true, heard: 'restart tier wing please', stats: low })).toBe(true);
    expect(shouldConfirm({ enabled: true, heard: 'yes go ahead', stats: high })).toBe(true);
  });
});

describe('matchConfirmReply', () => {
  it('maps yes/yeah/send/go/correct to yes', () => {
    expect(matchConfirmReply('Yes.')).toBe('yes');
    expect(matchConfirmReply('yeah')).toBe('yes');
    expect(matchConfirmReply('send')).toBe('yes');
    expect(matchConfirmReply('go')).toBe('yes');
    expect(matchConfirmReply('correct please')).toBe('yes');
  });

  it('maps no/cancel/scratch that to no', () => {
    expect(matchConfirmReply('No')).toBe('no');
    expect(matchConfirmReply('cancel')).toBe('no');
    expect(matchConfirmReply('scratch that')).toBe('no');
  });

  it('treats a correction as other', () => {
    expect(matchConfirmReply('weather in Acme')).toBe('other');
    expect(matchConfirmReply('yes run the tests')).toBe('other');
  });

  it('accepts a padded yes that adds no new instruction', () => {
    expect(matchConfirmReply('Yes, you can send it.')).toBe('yes');
    expect(matchConfirmReply('okay send it')).toBe('yes');
    expect(matchConfirmReply('Go ahead.')).toBe('yes');
    expect(matchConfirmReply('Yes, send this for me.')).toBe('yes');
    expect(matchConfirmReply('yes you should')).toBe('yes');
    expect(matchConfirmReply('Send this for you?')).toBe('other');
    expect(matchConfirmReply('yes go ahead please')).toBe('yes');
    expect(matchConfirmReply("Yeah, that's because you haven't sent it.")).toBe('other');
  });
});

describe('confirmPromptSay', () => {
  it('is the server-authored confirm line', () => {
    expect(confirmPromptSay('weather in coffee, Italy')).toBe(
      'I heard: weather in coffee, Italy. Should I send this for you?',
    );
  });
});
