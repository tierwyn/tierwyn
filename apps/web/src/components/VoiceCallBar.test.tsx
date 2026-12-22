import React from 'react';
import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { VoiceCallBar } from './VoiceCallBar.js';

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

describe('VoiceCallBar mobile sheet', () => {
  it('hides the in-page bar while the composer sheet is open (no double strip)', () => {
    const css = readFileSync(new URL('../styles/index.css', import.meta.url), 'utf8');
    expect(css).toContain('body:has(.mobile-input-overlay) .voice-call-bar:not(.is-strip):not(.voice-call-away) { display: none; }');
  });
});
