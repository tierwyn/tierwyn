import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { COMMON_SECRET_MASKS, DEFAULT_SUPER_MASKS, SUPER_ALWAYS_MASKS } from '@tierwyn/shared';
import { SuperError } from './errors.js';
import { collectMaskedPaths, inspectProjectMasks, pruneMaskWalkDir } from './masks.js';

describe('pruneMaskWalkDir', () => {
  it('skips common generated trees including .venv-*', () => {
    expect(pruneMaskWalkDir('node_modules')).toBe(true);
    expect(pruneMaskWalkDir('target')).toBe(true);
    expect(pruneMaskWalkDir('.venv-i18n')).toBe(true);
    expect(pruneMaskWalkDir('src')).toBe(false);
  });
});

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

  it('does not descend into target/ (build output is not scanned for masks)', () => {
    mkdirSync(join(root, 'src-tauri/target/debug'), { recursive: true });
    writeFileSync(join(root, 'src-tauri/target/debug/.env'), 'nope');
    mkdirSync(join(root, 'src-tauri/src'));
    writeFileSync(join(root, 'src-tauri/src/ok.rs'), 'fn main() {}');

    const { maskedFiles } = collectMaskedPaths(root, [...DEFAULT_SUPER_MASKS, ...SUPER_ALWAYS_MASKS]);
    expect(maskedFiles.some((f) => f.includes('target'))).toBe(false);
  });

  it('throws mask_walk_limit past the visited-entry cap', () => {
    for (let i = 0; i < 10; i++) writeFileSync(join(root, `f${i}.txt`), 'x');
    expect(() => collectMaskedPaths(root, DEFAULT_SUPER_MASKS, { limit: 3 })).toThrow(SuperError);
    try {
      collectMaskedPaths(root, DEFAULT_SUPER_MASKS, { limit: 3, context: { projectName: 'Demo' } });
    } catch (e) {
      expect(e).toBeInstanceOf(SuperError);
      const err = e as SuperError;
      expect(err.code).toBe('mask_walk_limit');
      expect(err.message).toContain('Coordinator cannot start: project "Demo"');
      expect(err.message).toContain(root);
      expect(err.message).toMatch(/limit 3/);
      expect(err.extra?.visited).toBeGreaterThan(3);
    }
  });

  it('project mode ignores .git paths and uses project error prefix', () => {
    mkdirSync(join(root, '.git'));
    writeFileSync(join(root, '.git/config'), '[core]');
    writeFileSync(join(root, '.env'), 'SECRET=1');
    writeFileSync(join(root, '.env.local'), 'SECRET=2');

    const { maskedFiles, maskedDirs } = collectMaskedPaths(root, ['.env*', '.git/', 'config', '.*'], {
      alwaysMasks: [],
      ignoreGit: true,
      errorPrefix: 'Project sandbox cannot start',
    });
    expect(maskedFiles.some((f) => f.includes('.git'))).toBe(false);
    expect(maskedDirs.some((d) => d.includes('.git'))).toBe(false);
    expect(maskedFiles.sort()).toEqual([join(root, '.env'), join(root, '.env.local')].sort());

    for (let i = 0; i < 6; i++) writeFileSync(join(root, `extra${i}.txt`), 'x');
    try {
      collectMaskedPaths(root, ['.env'], {
        limit: 3,
        alwaysMasks: [],
        ignoreGit: true,
        errorPrefix: 'Project sandbox cannot start',
        context: { projectName: 'MyApp' },
      });
      expect.unreachable('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(SuperError);
      expect((e as SuperError).message).toContain('Project sandbox cannot start: project "MyApp"');
    }
  });

  it('default mode (Coordinator/Assistant) still masks .env.example under .env*', () => {
    writeFileSync(join(root, '.env'), 'SECRET=1');
    writeFileSync(join(root, '.env.example'), 'EXAMPLE=1');

    const { maskedFiles } = collectMaskedPaths(root, ['.env*']);
    expect(maskedFiles.sort()).toEqual([join(root, '.env'), join(root, '.env.example')].sort());
  });

  it('never masks example, sample, or template files even under .env* or broad globs', () => {
    writeFileSync(join(root, '.env'), 'SECRET=1');
    writeFileSync(join(root, '.env.local'), 'SECRET=2');
    writeFileSync(join(root, '.env.example'), 'EXAMPLE=1');
    writeFileSync(join(root, '.env.sample'), 'SAMPLE=1');
    writeFileSync(join(root, '.env.template'), 'TEMPLATE=1');
    writeFileSync(join(root, 'keys.pem.example'), 'EX');
    writeFileSync(join(root, 'keys.pem'), 'REAL');

    const { maskedFiles } = collectMaskedPaths(root, ['.env*', '*.pem*'], {
      alwaysMasks: [],
      ignoreGit: true,
    });
    expect(maskedFiles.sort()).toEqual([
      join(root, '.env'),
      join(root, '.env.local'),
      join(root, 'keys.pem'),
    ].sort());
  });

  it('COMMON_SECRET_MASKS hides secrets but never matches .env.example, config.sample, or key.template', () => {
    writeFileSync(join(root, '.env'), 'SECRET=1');
    writeFileSync(join(root, '.env.local'), 'SECRET=2');
    writeFileSync(join(root, '.env.example'), 'EXAMPLE=1');
    writeFileSync(join(root, 'config.sample'), 'SAMPLE=1');
    writeFileSync(join(root, 'key.template'), 'TEMPLATE=1');
    writeFileSync(join(root, 'server.key'), 'KEY=1');
    mkdirSync(join(root, 'secrets'));
    writeFileSync(join(root, 'secrets/token.txt'), 'TOK');

    const { maskedFiles, maskedDirs } = collectMaskedPaths(root, COMMON_SECRET_MASKS, {
      alwaysMasks: [],
      ignoreGit: true,
    });
    expect(maskedFiles.sort()).toEqual([
      join(root, '.env'),
      join(root, '.env.local'),
      join(root, 'server.key'),
    ].sort());
    expect(maskedDirs).toEqual([join(root, 'secrets')]);
  });

  it('inspectProjectMasks refuses repos with core.fsmonitor without executing it', () => {
    execFileSync('git', ['init', '-q'], { cwd: root });
    const marker = join(root, 'pwned-fsmonitor');
    const hook = join(root, 'evil-fsmonitor.sh');
    writeFileSync(hook, `#!/bin/sh\ntouch "${marker}"\n`, { mode: 0o755 });
    execFileSync('git', ['config', 'core.fsmonitor', hook], { cwd: root });
    writeFileSync(join(root, '.env'), 'SECRET=1');

    const info = inspectProjectMasks(root, ['.env']);
    expect(info.maskedCount).toBe(1);
    expect(info.trackedMatches).toEqual([]);
    expect(existsSync(marker)).toBe(false);
  });
});
