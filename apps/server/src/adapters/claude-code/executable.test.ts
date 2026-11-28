import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { PACKAGED } from '../../installSource.js';
import { resolveOnPath } from '../../discovery.js';
import { bundledClaudeCliVersion, claudeExecutableOpt, claudeSupportsInitializeMcp } from './executable.js';

const here = dirname(fileURLToPath(import.meta.url));

describe('claudeExecutableOpt', () => {
  it('not packaged → {}', () => {
    // Inject versionOf=undefined so a real PATH claude cannot flip this to PATH.
    expect(claudeExecutableOpt(false, () => '/usr/bin/claude', () => undefined, undefined, {})).toEqual({});
  });

  it('unpackaged, PATH newer than bundle → PATH', () => {
    expect(claudeExecutableOpt(false, () => '/u/claude', () => '2.1.340', '2.1.332', {}))
      .toEqual({ pathToClaudeCodeExecutable: '/u/claude' });
  });
  it('unpackaged, PATH equal to bundle → PATH', () => {
    expect(claudeExecutableOpt(false, () => '/u/claude', () => '2.1.332', '2.1.332', {}))
      .toEqual({ pathToClaudeCodeExecutable: '/u/claude' });
  });
  it('unpackaged, PATH older than bundle → bundled ({})', () => {
    expect(claudeExecutableOpt(false, () => '/u/claude', () => '2.1.301', '2.1.332', {})).toEqual({});
  });
  it('unpackaged, PATH version unknown → bundled', () => {
    expect(claudeExecutableOpt(false, () => '/u/claude', () => undefined, '2.1.332', {})).toEqual({});
  });
  it('TIERWYN_CLAUDE_CLI=bundled forces bundle even when PATH is newer', () => {
    expect(claudeExecutableOpt(false, () => '/u/claude', () => '2.1.400', '2.1.332', { TIERWYN_CLAUDE_CLI: 'bundled' })).toEqual({});
  });
  it('TIERWYN_CLAUDE_CLI=path forces PATH even when older', () => {
    expect(claudeExecutableOpt(false, () => '/u/claude', () => '2.1.1', '2.1.332', { TIERWYN_CLAUDE_CLI: 'path' }))
      .toEqual({ pathToClaudeCodeExecutable: '/u/claude' });
  });
  it('bundledClaudeCliVersion tracks the SDK patch', () => {
    expect(bundledClaudeCliVersion()).toBe('2.1.332');
  });

  it('packaged with claude on PATH → absolute path', () => {
    expect(claudeExecutableOpt(true, () => '/usr/bin/claude')).toEqual({
      pathToClaudeCodeExecutable: '/usr/bin/claude',
    });
  });

  it('packaged without claude → {}', () => {
    expect(claudeExecutableOpt(true, () => undefined)).toEqual({});
  });

  it('PACKAGED is false under vitest', () => {
    expect(PACKAGED).toBe(false);
  });

  it('resolveOnPath returns first PATH hit', () => {
    const prev = process.env.PATH;
    process.env.PATH = '/opt/a:/opt/b:/opt/c';
    try {
      const exists = (p: string) => p === '/opt/b/claude' || p === '/opt/c/claude';
      expect(resolveOnPath('claude', exists)).toBe('/opt/b/claude');
    } finally {
      process.env.PATH = prev;
    }
  });

  it('every SDK query call site spreads claudeExecutableOpt', () => {
    const indexSrc = readFileSync(join(here, 'index.ts'), 'utf8');
    const probeSrc = readFileSync(join(here, 'probeUsage.ts'), 'utf8');
    const src = indexSrc + '\n' + probeSrc;
    const queryCalls = (src.match(/(?:query|_queryFn)\(\{/g) ?? []).length;
    const spreads = (src.match(/claudeExecutableOpt\(/g) ?? []).length;
    expect(queryCalls).toBeGreaterThan(0);
    expect(spreads).toBe(queryCalls);
  });
});

describe('claudeSupportsInitializeMcp', () => {
  it('bundled ({}) → true without probing version', () => {
    let probed = false;
    expect(claudeSupportsInitializeMcp({}, () => { probed = true; return undefined; }, '2.1.332')).toBe(true);
    expect(probed).toBe(false);
  });

  it('PATH newer or equal to bundled → true', () => {
    expect(claudeSupportsInitializeMcp({ pathToClaudeCodeExecutable: '/u/claude' }, () => '2.1.340', '2.1.332')).toBe(true);
    expect(claudeSupportsInitializeMcp({ pathToClaudeCodeExecutable: '/u/claude' }, () => '2.1.332', '2.1.332')).toBe(true);
  });

  it('PATH older than bundled → false', () => {
    expect(claudeSupportsInitializeMcp({ pathToClaudeCodeExecutable: '/u/claude' }, () => '2.1.260', '2.1.332')).toBe(false);
  });

  it('PATH version unknown or bundled unknown → false', () => {
    expect(claudeSupportsInitializeMcp({ pathToClaudeCodeExecutable: '/u/claude' }, () => undefined, '2.1.332')).toBe(false);
    expect(claudeSupportsInitializeMcp({ pathToClaudeCodeExecutable: '/u/claude' }, () => '2.1.340', null)).toBe(false);
  });

  it('packaged + old PATH keeps PATH binary but gates off initialize delivery', () => {
    const opt = claudeExecutableOpt(true, () => '/usr/bin/claude', () => '2.1.200', '2.1.332', {});
    expect(opt).toEqual({ pathToClaudeCodeExecutable: '/usr/bin/claude' });
    expect(claudeSupportsInitializeMcp(opt, () => '2.1.200', '2.1.332')).toBe(false);
  });

  it('TIERWYN_CLAUDE_CLI=path + old PATH keeps PATH binary but gates off initialize delivery', () => {
    const opt = claudeExecutableOpt(false, () => '/u/claude', () => '2.1.1', '2.1.332', { TIERWYN_CLAUDE_CLI: 'path' });
    expect(opt).toEqual({ pathToClaudeCodeExecutable: '/u/claude' });
    expect(claudeSupportsInitializeMcp(opt, () => '2.1.1', '2.1.332')).toBe(false);
  });
});
