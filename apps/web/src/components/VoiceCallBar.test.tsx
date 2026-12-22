import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { HeldCallRows, VoiceCallBar, attachLongPressBlocker, createTapHandlers } from './VoiceCallBar.js';
import type { HeldCall } from '../voiceCall/heldCalls.js';
import { IDLE_TURN_WATCH } from '../voiceCall/turnWatch.js';

const noop = () => {};
const base = {
  chip: 'listening' as const, level: 0.5, muted: false, error: null, agentElapsedSec: 0,
  captions: [{ id: 1, kind: 'you' as const, text: 'hello there' }],
  onMute: noop, onHangup: noop,
};
const html = (p: Partial<React.ComponentProps<typeof VoiceCallBar>> = {}) =>
  renderToStaticMarkup(<VoiceCallBar {...base} {...p} />);

describe('VoiceCallBar transcript collapse', () => {
  it('is compact by default outside narrow screens: controls, toggle, no transcript', () => {
    const out = html();
    expect(out).toContain('Hang up');
    expect(out).toContain('aria-expanded="false"');
    expect(out).not.toContain('voice-call-captions');
  });

  it('expanded shows the transcript below the strip', () => {
    const out = html({ defaultExpanded: true });
    expect(out).toContain('aria-expanded="true"');
    expect(out.indexOf('voice-call-bar-row')).toBeLessThan(out.indexOf('voice-call-captions'));
    expect(out).toContain('hello there');
  });

  it('stripOnly renders controls without transcript or toggle', () => {
    const out = html({ stripOnly: true, defaultExpanded: true });
    expect(out).toContain('is-strip');
    expect(out).toContain('Mute');
    expect(out).not.toContain('voice-call-captions');
    expect(out).not.toContain('voice-call-toggle');
  });

  it('hides the toggle when there are no captions yet', () => {
    expect(html({ captions: [] })).not.toContain('voice-call-toggle');
  });
});

describe('VoiceCallBar push-to-talk icon states', () => {
  it('idle push button renders an outline mic icon with accessible label and no "Hold to talk" text', () => {
    const out = html({ inputMode: 'push', holding: false, lockedSec: null });
    expect(out).toContain('is-ptt');
    expect(out).toContain('voice-call-icon-mic');
    expect(out).not.toContain('is-filled');
    expect(out).not.toContain('voice-call-icon-chevron');
    expect(out).toContain('aria-label="Hold to record — slide up to lock"');
    expect(out).toContain('title="Hold to record — slide up to lock"');
    expect(out).toContain('aria-pressed="false"');
    expect(out).not.toContain('Hold to talk');
    expect(out).not.toContain('Slide up to lock');
  });

  it('held push button renders a filled mic icon, up-chevron affordance, and lock hint', () => {
    const out = html({ inputMode: 'push', chip: 'hearing', holding: true, lockedSec: null });
    expect(out).toContain('is-ptt is-held');
    expect(out).toContain('voice-call-icon-mic is-filled');
    expect(out).toContain('voice-call-icon-chevron');
    expect(out).toContain('voice-call-icon-lock');
    expect(out).toContain('Slide up to lock');
    expect(out).toContain('aria-label="Recording — release to send, slide up to lock"');
    expect(out).toContain('title="Recording — release to send, slide up to lock"');
    expect(out).toContain('aria-pressed="true"');
    expect(out).not.toContain('Hold to talk');
    expect(out).not.toContain('Hearing…');
    expect(out).not.toContain('Recording locked — tap to send');
  });

  it('push mode keeps non-capture status chips (thinking, agent) visible beside the mic button', () => {
    const thinking = html({ inputMode: 'push', chip: 'thinking' });
    expect(thinking).toContain('voice-call-icon-mic');
    expect(thinking).toContain('Thinking…');
    const agent = html({ inputMode: 'push', chip: 'agent', agentElapsedSec: 12 });
    expect(agent).toContain('voice-call-icon-mic');
    expect(agent).toContain('Agent working (0:12)');
  });
});

describe('VoiceCallBar locked recording', () => {
  const push = { inputMode: 'push' as const, holding: true };
  it('a plain hold keeps the talk button and shows the lock hint', () => {
    const out = html({ ...push, lockedSec: null });
    expect(out).toContain('is-ptt');
    expect(out).toContain('Slide up to lock');
    expect(out).not.toContain('Recording locked — tap to send');
    expect(html({ inputMode: 'push' })).not.toContain('Slide up to lock');
  });
  it('locked shows time, lock icon, and SVG cancel/send icon buttons in both the page bar and the sheet strip', () => {
    for (const stripOnly of [false, true]) {
      const out = html({ ...push, lockedSec: 65, stripOnly });
      expect(out).toContain('1:05 / 3:00');
      expect(html({ ...push, lockedSec: 65, lockLimitSec: 90, stripOnly })).toContain('1:05 / 1:30');
      expect(out).toContain('voice-call-icon-lock');
      expect(out).toContain('voice-call-icon-cancel');
      expect(out).toContain('voice-call-icon-send');
      expect(out).toContain('aria-label="Discard recording"');
      expect(out).toContain('title="Discard recording"');
      expect(out).toContain('aria-label="Recording locked — tap to send"');
      expect(out).toContain('title="Recording locked — tap to send"');
      expect(out).not.toContain('is-ptt');
      expect(out).not.toContain('>Mute<');
    }
  });
});

describe('VoiceCallBar touch discard/send reliability', () => {
  const ptr = (overrides: Partial<{ pointerId: number; pointerType: string; button: number }> = {}) => ({
    pointerId: 1,
    pointerType: 'touch',
    button: 0,
    ...overrides,
  });

  it('fires on touch pointerdown + pointerup even when synthetic click is suppressed', () => {
    const onCancel = vi.fn();
    const handlers = createTapHandlers(onCancel);
    handlers.onPointerDown(ptr());
    handlers.onPointerUp(ptr());
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('deduplicates the trailing synthetic click after pointerup', () => {
    const onCancel = vi.fn();
    const handlers = createTapHandlers(onCancel);
    handlers.onPointerDown(ptr());
    handlers.onPointerUp(ptr());
    handlers.onClick();
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('ignores a stray pointerup without a matching pointerdown (e.g. finger lift after swipe-to-lock)', () => {
    const onCancel = vi.fn();
    const handlers = createTapHandlers(onCancel);
    handlers.onPointerUp(ptr({ pointerId: 7 }));
    expect(onCancel).not.toHaveBeenCalled();
  });

  it('does not fire after pointercancel or right-click mouse down', () => {
    const onCancel = vi.fn();
    const handlers = createTapHandlers(onCancel);
    handlers.onPointerDown(ptr());
    handlers.onPointerCancel();
    handlers.onPointerUp(ptr());
    handlers.onPointerDown(ptr({ pointerType: 'mouse', button: 2 }));
    handlers.onPointerUp(ptr({ pointerType: 'mouse', button: 2 }));
    expect(onCancel).not.toHaveBeenCalled();
  });

  it('still fires on keyboard or programmatic click without pointer events', () => {
    const onSend = vi.fn();
    const handlers = createTapHandlers(onSend);
    handlers.onClick();
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it('attachLongPressBlocker prevents touchstart while active and cleans up on unmount', () => {
    const target = new EventTarget();
    const cleanup = attachLongPressBlocker(target);
    const ev1 = new Event('touchstart', { cancelable: true });
    target.dispatchEvent(ev1);
    expect(ev1.defaultPrevented).toBe(true);

    cleanup();
    const ev2 = new Event('touchstart', { cancelable: true });
    target.dispatchEvent(ev2);
    expect(ev2.defaultPrevented).toBe(false);
  });

  it('keeps distinct React keys for push vs locked cancel buttons and releases pointer capture on lock', () => {
    const src = readFileSync(new URL('./VoiceCallBar.tsx', import.meta.url), 'utf8');
    expect(src).toContain('key="ptt-cancel"');
    expect(src).toContain('key="ptt-hold"');
    expect(src).toContain('key="ptt-send"');
    expect(src).toContain('releasePointerCapture');
  });
});

describe('VoiceCallBar mobile sheet', () => {
  it('hides the in-page bar while the composer sheet is open (no double strip)', () => {
    const css = readFileSync(new URL('../styles/index.css', import.meta.url), 'utf8');
    expect(css).toContain('body:has(.mobile-input-overlay) .voice-call-bar:not(.is-strip):not(.voice-call-away) { display: none; }');
  });
});

const held = (id: string, patch?: Partial<HeldCall>): HeldCall => ({
  callId: 'call-' + id,
  conversationId: id,
  title: id,
  fact: null,
  replay: false,
  watch: IDLE_TURN_WATCH,
  news: null,
  btwIds: [],
  ...patch,
});

describe('HeldCallRows', () => {
  it('one row per held call, with its label and both controls', () => {
    const out = renderToStaticMarkup(<HeldCallRows rows={[held('a', { fact: 'approval' }), held('b')]} notice={null} onOpen={noop} onResume={noop} onHangup={noop} />);
    expect(out.match(/voice-call-held-row/g)).toHaveLength(2);
    expect(out).toContain('Needs approval');
    expect(out).toContain('On hold');
    expect(out.match(/>Resume</g)).toHaveLength(2);
    expect(out.match(/>Hang up</g)).toHaveLength(2);
  });
  it('shows the notice even with no rows, and nothing when both are empty', () => {
    const r = (notice: string | null) => renderToStaticMarkup(<HeldCallRows rows={[]} notice={notice} onOpen={noop} onResume={noop} onHangup={noop} />);
    expect(r('Could not start')).toContain('role="alert"');
    expect(r(null)).toBe('');
  });
});

describe('VoiceCallBar away and held count', () => {
  it('names the call and offers Return only when away', () => {
    expect(html({ awayTitle: 'Billing', onReturn: noop })).toContain('Billing');
    expect(html({ awayTitle: 'Billing', onReturn: noop })).toContain('>Return<');
    expect(html()).not.toContain('>Return<');
  });
  it('the strip shows the number of held calls', () => {
    expect(html({ stripOnly: true, heldCount: 2 })).toContain('2 on hold');
    expect(html({ stripOnly: true, heldCount: 0 })).not.toContain('on hold');
  });
  it('App derives every badge from the same held list', () => {
    const app = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');
    expect(app).toContain('heldCount: voiceCall.held.length');
    expect(app).toContain('rows={voiceCall.held}');
    expect(app).toMatch(/new Set\(voiceCall\.held\.map\(\(\w+\) => \w+\.conversationId\)\)/);
    expect(app).not.toContain('VoiceCallAwayBanner');
  });
});
