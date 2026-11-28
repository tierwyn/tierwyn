import { execFileSync } from 'child_process';
import { existsSync, statSync } from 'fs';
import { join } from 'path';
import { describe, expect, it } from 'vitest';
import { loginSpawnEnv } from './loginRunner.js';

describe('loginSpawnEnv', () => {
  it('puts a no-op xdg-open and open first on PATH', () => {
    const env = loginSpawnEnv();
    const entries = (env.PATH ?? '').split(':');
    const dir = entries[0]!;
    expect(dir).toBeTruthy();

    for (const bin of ['xdg-open', 'open']) {
      const binPath = join(dir, bin);
      expect(existsSync(binPath)).toBe(true);
      expect(statSync(binPath).mode & 0o111).not.toBe(0);
      expect(() => execFileSync(binPath, ['https://x'])).not.toThrow();
    }

    if (process.env.PATH) {
      expect(entries.slice(1).join(':')).toBe(process.env.PATH);
    }
  });

  it('keeps extra env', () => {
    expect(loginSpawnEnv({ BROWSER: 'true' }).BROWSER).toBe('true');
  });
});
