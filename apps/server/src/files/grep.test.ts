import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { DEFAULT_SUPER_MASKS } from '@tierwyn/shared';
import { grepTree, GREP_LIMITS } from './grep.js';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'tierwyn-grep-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('grepTree', () => {
  it('finds needle in src/a.ts with the correct line', () => {
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src/a.ts'), 'const x = 1;\nconst needle = 2;\n');
    const res = grepTree(root, undefined, 'needle', DEFAULT_SUPER_MASKS);
    expect(res.truncated).toBe(false);
    expect(res.matches).toEqual([{ path: 'src/a.ts', line: 2, text: 'const needle = 2;' }]);
  });

  it('skips .env that contains needle', () => {
    writeFileSync(join(root, '.env'), 'needle=secret\n');
    writeFileSync(join(root, 'ok.ts'), 'needle here\n');
    const res = grepTree(root, undefined, 'needle', DEFAULT_SUPER_MASKS);
    expect(res.matches.map((m) => m.path)).toEqual(['ok.ts']);
  });

  it('skips a symlink to an outside file containing needle', () => {
    const outside = mkdtempSync(join(tmpdir(), 'tierwyn-grep-out-'));
    try {
      writeFileSync(join(outside, 'secret.ts'), 'needle outside\n');
      symlinkSync(join(outside, 'secret.ts'), join(root, 'link.ts'));
      writeFileSync(join(root, 'inside.ts'), 'needle inside\n');
      const res = grepTree(root, undefined, 'needle', DEFAULT_SUPER_MASKS);
      expect(res.matches.map((m) => m.path)).toEqual(['inside.ts']);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('reports truncated past 200 matches', () => {
    const lines = Array.from({ length: GREP_LIMITS.maxMatches + 5 }, (_, i) => `needle ${i}`).join('\n');
    writeFileSync(join(root, 'many.ts'), lines);
    const res = grepTree(root, undefined, 'needle', []);
    expect(res.truncated).toBe(true);
    expect(res.matches).toHaveLength(GREP_LIMITS.maxMatches);
  });

  it("throws on rel='../x'", () => {
    expect(() => grepTree(root, '../x', 'needle', [])).toThrow();
  });
});
