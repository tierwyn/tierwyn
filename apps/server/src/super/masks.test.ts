import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { DEFAULT_SUPER_MASKS, SUPER_ALWAYS_MASKS } from '@tierwyn/shared';
import { SuperError } from './errors.js';
import { collectMaskedPaths } from './masks.js';

describe('collectMaskedPaths', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'tierwyn-super-mask-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('collects masked files and dirs and skips node_modules plus unmasked files', () => {
    writeFileSync(join(root, '.env'), 'secret=1');
    mkdirSync(join(root, 'a'));
    writeFileSync(join(root, 'a/.env.local'), 'x=1');
    mkdirSync(join(root, 'k'));
    writeFileSync(join(root, 'k/x.pem'), 'pem');
    mkdirSync(join(root, 'data'));
    writeFileSync(join(root, 'data/secret.txt'), 'no');
    mkdirSync(join(root, '.git'));
    writeFileSync(join(root, '.git/config'), '[core]');
    writeFileSync(join(root, '.git/HEAD'), 'ref');
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src/ok.ts'), 'ok');
    mkdirSync(join(root, 'node_modules/p'), { recursive: true });
    writeFileSync(join(root, 'node_modules/p/.env'), 'nope');

    const { maskedFiles, maskedDirs } = collectMaskedPaths(root, [
      ...DEFAULT_SUPER_MASKS,
      ...SUPER_ALWAYS_MASKS,
    ]);

    expect([...maskedFiles].sort()).toEqual([
      join(root, '.env'),
      join(root, '.git/config'),
      join(root, 'a/.env.local'),
      join(root, 'k/x.pem'),
    ].sort());
    expect(maskedDirs).toEqual([join(root, 'data')]);
    expect(maskedFiles.some((f) => f.includes('node_modules'))).toBe(false);
    expect(maskedFiles).not.toContain(join(root, 'src/ok.ts'));
    expect(maskedFiles).not.toContain(join(root, '.git/HEAD'));
  });

  it('throws mask_walk_limit past the visited-entry cap', () => {
    for (let i = 0; i < 10; i++) writeFileSync(join(root, `f${i}.txt`), 'x');
    expect(() => collectMaskedPaths(root, DEFAULT_SUPER_MASKS, { limit: 3 })).toThrow(SuperError);
    try {
      collectMaskedPaths(root, DEFAULT_SUPER_MASKS, { limit: 3 });
    } catch (e) {
      expect(e).toBeInstanceOf(SuperError);
      expect((e as SuperError).code).toBe('mask_walk_limit');
    }
  });
});
