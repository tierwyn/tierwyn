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
