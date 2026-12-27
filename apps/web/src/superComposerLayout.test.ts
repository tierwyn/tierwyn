import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

describe('Super composer layout', () => {
  it('InputBar.tsx uses locked SandboxPill (desktop + mobile) for Coordinator and Assistant and drops super-sandbox-chip', () => {
    const src = readFileSync(new URL('./components/InputBar.tsx', import.meta.url), 'utf8');
    expect(src).not.toContain('super-sandbox-chip');
    expect(src).not.toContain('>Super sandbox<');
    const matches = src.match(/state=\{lockedSandboxState\}/g) ?? [];
    expect(matches).toHaveLength(2);
    expect(src).toContain("lockedTitle: 'Coordinator sandbox — locked'");
    expect(src).toContain("lockedTitle: 'Assistant sandbox — locked'");
  });

  it('index.css defines .sandbox-pill-locked and .remote-agent-badge--model (flex: 1 1 auto)', () => {
    const css = readFileSync(new URL('./styles/index.css', import.meta.url), 'utf8');
    expect(css).not.toContain('.super-sandbox-chip');
    expect(css).toMatch(/\.sandbox-pill-locked\s+\.effort-pill-trigger\s*\{/);
    expect(css).toMatch(/\.remote-agent-badge--model\s*\{[^}]*flex:\s*1\s+1\s+auto/s);
  });
});
