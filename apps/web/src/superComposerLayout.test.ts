import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

describe('Super composer layout', () => {
  it('InputBar.tsx uses super-sandbox-chip twice (desktop + mobile) and drops >Super sandbox<', () => {
    const src = readFileSync(new URL('./components/InputBar.tsx', import.meta.url), 'utf8');
    const matches = src.match(/super-sandbox-chip/g) ?? [];
    expect(matches).toHaveLength(2);
    expect(src).not.toContain('>Super sandbox<');
  });

  it('index.css defines .super-sandbox-chip (flex: none) and .remote-agent-badge--model (flex: 1 1 auto)', () => {
    const css = readFileSync(new URL('./styles/index.css', import.meta.url), 'utf8');
    expect(css).toMatch(/\.super-sandbox-chip\s*\{[^}]*flex:\s*none/s);
    expect(css).toMatch(/\.remote-agent-badge--model\s*\{[^}]*flex:\s*1\s+1\s+auto/s);
  });
});
