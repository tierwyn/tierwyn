import { describe, it, expect, afterEach } from 'vitest';
import type { TranscriptEvent } from '@tierwyn/shared';
import { issueSpawnToken, revokeSpawnTokensForConversation } from '../spawn/tokens.js';
import { buildWhisperPrompt, isLowYieldTranscript } from './vocab.js';

function ev(over: Partial<TranscriptEvent> & Pick<TranscriptEvent, 'type'>): TranscriptEvent {
  return {
    id: over.id ?? 'e',
    sessionId: over.sessionId ?? 's',
    type: over.type,
    payload: over.payload ?? {},
    sender: over.sender ?? 'agent',
    seq: over.seq ?? 0,
    ts: over.ts ?? 1_000,
  };
}

describe('buildWhisperPrompt', () => {
  afterEach(() => {
    revokeSpawnTokensForConversation('vocab-conv');
  });

  it('puts operator vocabulary first, then title context, then agent labels', () => {
    const out = buildWhisperPrompt({
      vocabulary: 'Acme, Bristol',
      projectName: 'Test 2',
      conversationTitle: 'Weather chat',
      agentLabels: ['Grok Build', 'Claude Code'],
    });
    const parts = out.split(', ');
    expect(parts[0]).toBe('Acme');
    expect(parts[1]).toBe('Bristol');
    expect(parts.slice(2, 5)).toEqual(['Test 2', 'Weather chat', 'Tierwyn']);
    expect(out).toContain('Grok Build');
    expect(out).toContain('Claude Code');
  });

  it('splits vocabulary on commas or newlines and trims empties', () => {
    const out = buildWhisperPrompt({ vocabulary: 'Acme\nFargo,  Bristol\n\n' });
    expect(out.startsWith('Acme, Fargo, Bristol')).toBe(true);
  });

  it('dedupes case-insensitively and keeps the first spelling', () => {
    const out = buildWhisperPrompt({
      vocabulary: 'Tierwyn',
      conversationTitle: 'tierwyn',
      agentLabels: ['Tierwyn'],
    });
    expect(out.match(/tierwyn/gi)?.length).toBe(1);
    expect(out.startsWith('Tierwyn')).toBe(true);
  });

  it('caps at 200 characters without splitting a later token in', () => {
    const vocabulary = Array.from({ length: 80 }, (_, i) => `Name${String(i).padStart(2, '0')}xx`).join(', ');
    const out = buildWhisperPrompt({ vocabulary });
    expect(out.length).toBeLessThanOrEqual(200);
    expect(out.length).toBeGreaterThan(180);
    expect(out.endsWith(',')).toBe(false);
    expect(out).toContain('Name00xx');
    expect(out).not.toContain('Name79xx');
  });

  it('may drop the held prefix when earlier tokens fill the cap', () => {
    const vocabulary = Array.from({ length: 40 }, (_, i) => `Name${String(i).padStart(2, '0')}xx`).join(', ');
    const prefix = 'I want you to check the weather in';
    const out = buildWhisperPrompt({ vocabulary, prefix });
    expect(out.length).toBeLessThanOrEqual(200);
    expect(out).not.toContain(prefix);
  });

  it('includes file basenames and tool targets from events', () => {
    const out = buildWhisperPrompt({
      events: [
        ev({
          type: 'tool_call',
          payload: { toolUseId: 't1', name: 'Read', input: { file_path: '/tmp/sessionManager.ts' } },
        }),
        ev({ type: 'file_change', payload: { path: 'apps/web/src/useVoiceCall.ts', kind: 'modified' } }),
      ],
    });
    expect(out).toContain('sessionManager.ts');
    expect(out).toContain('useVoiceCall.ts');
  });

  it('keeps only path basenames from a shell command, never pipes or flags', () => {
    const out = buildWhisperPrompt({
      events: [
        ev({
          type: 'tool_call',
          payload: {
            toolUseId: 't2',
            name: 'Bash',
            input: { command: 'rg -n foo apps/server/src/index.ts 2>/dev/null | head -20 && ls' },
          },
        }),
        ev({ type: 'tool_call', payload: { toolUseId: 't3', name: 'Bash', input: { command: 'npm test' } } }),
      ],
    });
    expect(out).toContain('index.ts');
    expect(out).not.toContain('|');
    expect(out).not.toContain('head');
    expect(out).not.toContain('-20');
    expect(out).not.toContain('npm');
    expect(out).not.toContain('null');
  });

  it('extracts identifier-like tokens from the last two agent finals and last two prompts', () => {
    const out = buildWhisperPrompt({
      events: [
        ev({
          type: 'prompt',
          sender: 'user',
          payload: { text: 'look at handlePrompt please' },
          ts: 1,
        }),
        ev({
          type: 'prompt',
          sender: 'user',
          payload: { text: 'also rename max_utterance_sec' },
          ts: 2,
        }),
        ev({
          type: 'message',
          payload: { chunk: 'I will open sessionManager.ts in apps/server next.', final: true },
          ts: 3,
        }),
        ev({
          type: 'message',
          payload: { chunk: 'Weather in Bristol looks fine.', final: true },
          ts: 4,
        }),
        ev({
          type: 'message',
          payload: { chunk: 'older ignored camelCaseToken', final: true },
          ts: 0,
        }),
      ],
    });
    expect(out).toContain('handlePrompt');
    expect(out).toContain('max_utterance_sec');
    expect(out).toContain('sessionManager.ts');
    expect(out).toContain('apps/server');
    expect(out).toContain('Bristol');
    expect(out).not.toContain('camelCaseToken');
  });

  it('skips a capitalised word at the start of a sentence', () => {
    const out = buildWhisperPrompt({
      events: [
        ev({
          type: 'message',
          payload: { chunk: 'Bristol is the town. Weather in Acme tomorrow.', final: true },
        }),
      ],
    });
    expect(out).toContain('Acme');
    expect(out).not.toMatch(/(^|, )Bristol(,|$)/);
  });

  it('appends the current W prefix last', () => {
    const out = buildWhisperPrompt({
      vocabulary: 'Acme',
      prefix: 'I want you to check the weather in',
    });
    expect(out.startsWith('Acme')).toBe(true);
    expect(out.endsWith('I want you to check the weather in')).toBe(true);
  });

  it('flags a long clip with fewer than 2.5 characters per second', () => {
    expect(isLowYieldTranscript('and', 8)).toBe(true);
    expect(isLowYieldTranscript('and end.', 4)).toBe(true);
    expect(isLowYieldTranscript('0123456789', 4)).toBe(false);
    expect(isLowYieldTranscript('and', 3.9)).toBe(false);
    expect(isLowYieldTranscript('', 8)).toBe(true);
    expect(isLowYieldTranscript('and', undefined)).toBe(false);
  });

  it('flags a nearly empty transcript on any clip of at least 1s', () => {
    expect(isLowYieldTranscript('', 1)).toBe(true);
    expect(isLowYieldTranscript('  ', 2)).toBe(true);
    expect(isLowYieldTranscript('ab', 1)).toBe(true);
    expect(isLowYieldTranscript('and', 1)).toBe(false);
    expect(isLowYieldTranscript('', 0.9)).toBe(false);
  });

  it('treats punctuation-only transcripts as empty for the yield check', () => {
    expect(isLowYieldTranscript('.', 2)).toBe(true);
    expect(isLowYieldTranscript('...', 1.5)).toBe(true);
    expect(isLowYieldTranscript(' ! ? ', 3)).toBe(true);
    expect(isLowYieldTranscript('.', 0.5)).toBe(false);
  });

  it('redacts secrets before they can land in argv', () => {
    const token = issueSpawnToken('vocab-conv', 'sess-vocab');
    const out = buildWhisperPrompt({
      vocabulary: `Bearer ${token}`,
      prefix: token,
      events: [
        ev({
          type: 'message',
          payload: { chunk: `call this with ${token} please`, final: true },
        }),
      ],
    });
    expect(out).not.toContain(token);
    expect(out).toContain('[REDACTED]');
  });
});
