import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, utimesSync, existsSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { issueSpawnToken, revokeSpawnTokensForConversation } from '../spawn/tokens.js';
import {
  appendVoiceCallLog,
  formatJournalLine,
  logVoiceCallTurn,
  parseMicStats,
  sweepVoiceCallLogs,
  VOICE_CALL_LOG_TTL_MS,
} from './callLog.js';

describe('formatJournalLine', () => {
  it('is content-free: no transcript, prefix, or prompt text', () => {
    const fields = {
      kind: 'utterance',
      durationSec: 1.4,
      sttModel: 'small',
      sttLang: 'en',
      sttMs: 220,
      tag: 'F' as const,
      frontMs: 80,
      totalMs: 310,
      prefixLen: 12,
      vocabLen: 44,
    };
    const line = formatJournalLine(fields);
    expect(line).toBe(
      '[voice-call] turn kind=utterance dur=1.4s stt=small/en sttMs=220 tag=F frontMs=80 totalMs=310 prefixLen=12 vocabLen=44',
    );
    expect(line).not.toMatch(/please run|and then|Bristol|whisper prompt/i);
    expect(formatJournalLine({ ...fields, callId: '12345678-aaaa-bbbb-cccc-1234567890ab' })).toBe(
      '[voice-call] turn kind=utterance dur=1.4s stt=small/en sttMs=220 tag=F frontMs=80 totalMs=310 prefixLen=12 vocabLen=44 call=12345678',
    );
    expect(formatJournalLine({ ...fields, tagMiss: 0 })).not.toContain('tagMiss=');
    expect(formatJournalLine({ ...fields, callId: '12345678-aaaa-bbbb-cccc-1234567890ab', tagMiss: 2 })).toBe(
      '[voice-call] turn kind=utterance dur=1.4s stt=small/en sttMs=220 tag=F frontMs=80 totalMs=310 prefixLen=12 vocabLen=44 call=12345678 tagMiss=2',
    );
  });
});

describe('appendVoiceCallLog + sweep', () => {
  let dir: string;
  afterEach(() => {
    revokeSpawnTokensForConversation('log-conv');
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('writes a redacted JSONL row and sweeps files older than 48 h', () => {
    dir = mkdtempSync(join(tmpdir(), 'voice-call-log-'));
    const token = issueSpawnToken('log-conv', 'sess-log');
    const callId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    appendVoiceCallLog(dir, callId, {
      ts: 1,
      kind: 'utterance',
      heard: `run the tests Bearer ${token}`,
      prefix: 'and then ',
      whisperPrompt: `Bristol Bearer ${token}`,
      frontRaw: 'F\nOn it.',
      decision: { forward: true, text: 'run the tests' },
      digestLen: 12,
      forward: true,
    });
    const file = join(dir, 'voice-call-log', `${callId}.jsonl`);
    const raw = readFileSync(file, 'utf8');
    expect(raw).not.toContain(token);
    expect(raw).toContain('[REDACTED]');
    expect(raw).toContain('run the tests');
    expect(raw).toContain('"kind":"utterance"');

    const oldId = '11111111-2222-4333-8444-555555555555';
    const oldFile = join(dir, 'voice-call-log', `${oldId}.jsonl`);
    writeFileSync(oldFile, '{"ts":1}\n');
    const old = (Date.now() - VOICE_CALL_LOG_TTL_MS - 1000) / 1000;
    utimesSync(oldFile, old, old);
    expect(sweepVoiceCallLogs(dir)).toBe(1);
    expect(existsSync(oldFile)).toBe(false);
    expect(existsSync(file)).toBe(true);
  });

  it('skips JSONL when debugLog is off but still journals', () => {
    dir = mkdtempSync(join(tmpdir(), 'voice-call-log-'));
    const logs: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });
    try {
      const callId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
      logVoiceCallTurn({
        dataDir: dir,
        callId,
        debugLog: false,
        journal: { kind: 'hello', tag: 'N', totalMs: 12 },
        content: { ts: 1, kind: 'hello', heard: 'secret words' },
      });
      expect(logs.some((l) => l.startsWith('[voice-call]'))).toBe(true);
      expect(existsSync(join(dir, 'voice-call-log', `${callId}.jsonl`))).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it('keeps only known numeric mic fields', () => {
    expect(parseMicStats(JSON.stringify({
      clipRms: 0.0123456, note: 'text', onsets: [{ rms: 0.05, tts: true, ttsMs: 1240, floor: 'x', heard: 'secret' }],
    }))).toEqual({ clipRms: 0.01235, onsets: [{ rms: 0.05, tts: true, ttsMs: 1240 }] });
    for (const bad of [undefined, 'nope', 'null', '1', 'x'.repeat(5000)]) expect(parseMicStats(bad)).toBeUndefined();
  });

  it('ignores a non-uuid call id', () => {
    dir = mkdtempSync(join(tmpdir(), 'voice-call-log-'));
    mkdirSync(join(dir, 'voice-call-log'), { recursive: true });
    appendVoiceCallLog(dir, '../escape', { ts: 1, kind: 'hello' });
    expect(existsSync(join(dir, 'escape.jsonl'))).toBe(false);
  });
});
