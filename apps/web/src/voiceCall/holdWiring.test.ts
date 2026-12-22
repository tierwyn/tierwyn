import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const src = readFileSync(new URL('../useVoiceCall.ts', import.meta.url), 'utf8');
const app = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');
const body = (name: string) => {
  const i = src.indexOf(`const ${name} = useCallback(`);
  expect(i).toBeGreaterThan(-1);
  return src.slice(i, src.indexOf('\n  }, [', i));
};

describe('hold wiring', () => {
  it('hold ends push-to-talk before detaching, and settles after', () => {
    const b = body('holdCurrent');
    const order = ['finishPtt(', 'holdLine(', 'lineRef.current = null', 'settleLine(', '.stop()'].map((s) => b.indexOf(s));
    expect(order.every((n) => n > -1)).toBe(true);
    expect(order.slice(0, 4)).toEqual([...order.slice(0, 4)].sort((x, y) => x - y));
  });
  it('starting holds the current call first and tells the server what to keep', () => {
    const b = body('startCall');
    expect(b.indexOf('holdCurrent(')).toBeGreaterThan(-1);
    expect(b.indexOf('holdCurrent(')).toBeLessThan(b.indexOf('api.startVoiceCall('));
    expect(b).toMatch(/api\.startVoiceCall\([^;]*keep/s);
  });
  it('no confirm-before-replace is left, and navigation never moves the line', () => {
    expect(src).not.toContain('window.confirm');
    expect(app).toContain('voiceCall.pressCall(');
    expect(app).not.toContain('callButtonAction');
  });
  it('the call limit is a toast, not a call error', () => {
    expect(body('pressCall')).toContain("noticeRef.current(CALL_LIMIT_NOTICE)");
    expect(body('pressCall')).not.toContain('setError(');
    expect(body('startCall')).toContain("err.code === 'call_limit'");
    expect(app).toContain('onNotice: showToast');
  });
  it('btw frames reach the call from any chat, and only refetch the list on screen', () => {
    const ws = readFileSync(new URL('../ws.ts', import.meta.url), 'utf8');
    const branch = ws.slice(ws.indexOf("frame.type === 'btw_updated'"), ws.indexOf("frame.type === 'spawn_request_updated'"));
    expect(branch).toContain('onBtwUpdatedRef.current?.(frame)');
    expect(branch).not.toContain('subscribedRef');
    expect(app).toContain('convId !== frame.conversationId');
  });
});

const fn = (start: string, end: string) => {
  const i = src.indexOf(start);
  expect(i).toBeGreaterThan(-1);
  return src.slice(i, src.indexOf(end, i));
};
describe('locked recording wiring', () => {
  it('release and window blur go through pttRelease, so a locked recording survives them', () => {
    expect(body('pttUp')).toContain('pttRelease(pttHoldRef.current, lastAudioTRef.current, tapLocks)');
    // Called with no argument: a blur must never lock.
    expect(src).toContain('const onBlur = () => pttUp();');
    expect(src).toContain("window.addEventListener('blur', onBlur)");
  });
  it('send takes the same path as a release, cancel posts nothing', () => {
    expect(body('pttSend')).toContain('finishPtt(lastAudioTRef.current)');
    expect(body('pttCancel')).toContain('finishPtt(null)');
  });
  it('segments are always held turns: a long prefix must not submit half a recording', () => {
    const b = fn('const tickRecording = ', '\n  };');
    expect(b).toContain('postSlice(seg.startT, seg.endT, true, hold.pressT)');
    expect(b).not.toContain('PREFIX_HOLD_MAX_CHARS');
  });
  it('held words are not flushed as a turn while the recording continues', () => {
    expect(fn('line.flushTimer.arm(', 'onFire:')).toContain('pttHoldRef.current');
  });
  it('cancel discards the recording; a silent last clip still sends the earlier segments', () => {
    expect(fn('const finishPtt = ', '\n  };')).toContain('discardRecording(line, hold.pressT)');
    expect(fn('const postSlice = ', '\n  };')).toContain('flushHeld(line)');
  });
});
describe('announcement wiring', () => {
  const vad = () => fn('const handleVad = ', 'handleVadRef.current = handleVad');
  it('the guard is read when speech starts, before anything is stopped', () => {
    for (const b of [vad(), body('pttDown')]) {
      expect(b.indexOf('markSpeechStart(')).toBeGreaterThan(-1);
      expect(b.indexOf('markSpeechStart(')).toBeLessThan(b.indexOf('.stop()'));
    }
  });
  it('barge-in aborts the turn only when the line itself was talking', () => {
    for (const b of [vad(), body('pttDown')]) expect(b).toMatch(/if \(talking\) abortTurn\(line\)/);
  });
  it('audio and flush turns both carry the guard; a wait or a confirmation keeps it', () => {
    const b = fn('const postTurn = async', 'postTurnRef.current = postTurn');
    expect(b).toContain("fd.append('guard', '1')");
    expect(b).toMatch(/kind: 'flush'[\s\S]{0,200}guard: true/);
    expect(b).toContain('line.guardNext = guard && Boolean(nd.wait || nd.confirm)');
  });
  it('a confirmation nobody can answer is reported, not dropped', () => {
    expect(src).toMatch(/nd\.confirm && !attached\(\)[\s\S]{0,80}markHeldError\(/);
  });
  it('switching calls clears the guard after push-to-talk has been posted', () => {
    const b = body('startCall');
    expect(b.indexOf('announceEndedAtRef.current = null')).toBeGreaterThan(b.indexOf('holdCurrent('));
  });
  it('announcing goes through the quiet rule and never through speak()', () => {
    const b = fn('const tryAnnounce = ', '\n  };');
    expect(b).toContain('canAnnounce(');
    expect(b).toContain('settleAnnouncement(');
    expect(b).not.toContain('speak(');
    expect(b).not.toContain('postTurn');
  });
});

describe('named pickup', () => {
  it('a held call never starts a model turn for a side answer', () => {
    const b = body('onBtwUpdated');
    expect(b).toContain('answerHeld(');
    expect(b).not.toContain('heldLinesRef');
  });
  it('resume names the report, then asks for each side answer', () => {
    const b = body('startCall');
    expect(b).toContain('line.nameNext = true');
    expect(b).toMatch(/for \(const btwId of .*btwIds/);
    expect(b.lastIndexOf("kind: 'btw'")).toBeGreaterThan(b.lastIndexOf("kind: 'report'"));
    expect(src).toContain('`${voiceCallName(line.title)}. ${nd.text}`');
  });
});
