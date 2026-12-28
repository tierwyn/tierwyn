import { describe, it, expect } from 'vitest';
import { speakable } from './ttsSpeak.js';

describe('speakable (shared)', () => {
  it('strips markdown headings, emphasis, inline code, fences, and tables', () => {
    const md = [
      '# Heading',
      'Some **bold** and `inline` text.',
      '```ts',
      'const x = 1;',
      '```',
      '| A | B |',
      '|---|---|',
      '| 1 | 2 |',
    ].join('\n');
    const out = speakable(md);
    expect(out).not.toContain('#');
    expect(out).not.toContain('**');
    expect(out).not.toContain('`');
    expect(out).not.toContain('const x = 1');
    expect(out).toContain('Heading');
    expect(out).toContain('bold');
    expect(out).toContain('inline');
    expect(out).toContain('(ts code block skipped)');
    expect(out).toContain('(table skipped)');
  });

  it('preserves non-Latin scripts (Chinese, Russian, Arabic)', () => {
    expect(speakable('你好世界')).toBe('你好世界');
    expect(speakable('Привет мир')).toBe('Привет мир');
    expect(speakable('مرحبا بالعالم')).toBe('مرحبا بالعالم');
  });

  it('returns empty string when only punctuation remains', () => {
    expect(speakable('*** --- ` `')).toBe('');
  });
});
