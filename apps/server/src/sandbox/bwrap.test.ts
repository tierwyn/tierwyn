import { describe, it, expect, beforeEach, vi } from 'vitest';
import { spawn } from 'child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'fs';
import { homedir, tmpdir } from 'os';
import { join } from 'path';
import {
  binaryExtraRo,
  buildBwrapArgv,
  workspaceContainer,
  sandboxSpawnFor,
  stageSuperHome,
  stageIsolatedHome,
  bwrapAvailable,
  _resetBwrapProbeForTests,
  SandboxError,
  withPwdSpawn,
  signalSandboxTree,
  termSandboxChild,
  HOME_DENY,
  SYSTEM_DENY,
  ISOLATED_CHILD_ENV,
  SUPER_SANDBOX_PROXY_SOCK,
  SUPER_SANDBOX_HUB_SOCK,
  type SuperBwrapSpec,
} from './bwrap.js';
import { collectMaskedPaths } from '../super/masks.js';
import { SANDBOX_PROFILES } from './profiles.js';
import { TEMP_ATTACHMENTS_DIR } from '../imageHelper.js';

const mockSpawn = vi.fn();
const mockSpawnSync = vi.fn();
const mockExecFileSync = vi.fn(() => {
  throw new Error('no git');
});

vi.mock('child_process', async (orig) => ({
  ...(await orig()),
  spawn: (...args: unknown[]) => mockSpawn(...args),
  spawnSync: (...args: unknown[]) => mockSpawnSync(...args),
  execFileSync: (...args: unknown[]) => mockExecFileSync(...args),
}));

/** L-1: if production chmodSync's dest by path, plant a symlink first so the chmod follows. */
const chmodRace = vi.hoisted(() => ({ dest: '', victim: '', armed: false }));
vi.mock('fs', async (orig) => {
  const actual = await orig() as typeof import('fs');
  return {
    ...actual,
    chmodSync(path: Parameters<typeof actual.chmodSync>[0], mode: Parameters<typeof actual.chmodSync>[1]) {
      if (chmodRace.armed && String(path) === chmodRace.dest) {
        actual.unlinkSync(chmodRace.dest);
        actual.symlinkSync(chmodRace.victim, chmodRace.dest);
      }
      return actual.chmodSync(path, mode);
    },
  };
});

const HOME = '/home/u';
const CWD = '/work/repo';
const K_ROOT = '/repo';
const DATA = '/repo/data';
const ATT = `${DATA}/attachments`;
const GCD_OUT = '/work/main/.git';

function roBindTripleIndex(argv: string[], path: string): number {
  return argv.findIndex((v, i) => v === '--ro-bind' && argv[i + 1] === path && argv[i + 2] === path);
}

function maskIndex(argv: string[], path: string): number {
  const tmpfs = argv.findIndex((v, i) => v === '--tmpfs' && argv[i + 1] === path);
  if (tmpfs >= 0) return tmpfs;
  return argv.findIndex((v, i) => v === '--ro-bind' && argv[i + 1] === '/dev/null' && argv[i + 2] === path);
}

function fixturePaths(): Set<string> {
  return new Set([
    '/usr',
    '/etc',
    '/etc/tierwyn',
    '/etc/tierwyn/prod.env',
    `${K_ROOT}/.env`,
    HOME,
    `${HOME}/.claude`,
    `${HOME}/.npm`,
    `${HOME}/.cache`,
    `${HOME}/.nvm`,
    `${HOME}/.gitconfig`,
    CWD,
    K_ROOT,
    DATA,
    ATT,
    `${ATT}/x.png`,
    '/abs/existing.json',
    '/',
    `${HOME}/.ssh/id_rsa`,
    `${HOME}/.aws/credentials`,
    `${HOME}/.config/tierwyn/secret`,
    GCD_OUT,
    `${CWD}/.git`,
    `${CWD}/.git/config`,
    `${CWD}/.git/hooks`,
    '/proc/self/environ',
    '/proc/1234/environ',
    '/etc/tierwyn/prod.env',
    '/run/user/1000/x',
  ]);
}

function baseInput(overrides: Partial<Parameters<typeof buildBwrapArgv>[0]> = {}) {
  const paths = fixturePaths();
  const exists = (p: string) => paths.has(p);
  const isFile = (p: string) => {
    if (p === '/' || p === HOME) return false;
    if (
      p.endsWith('.json') || p.endsWith('.png') || p.endsWith('id_rsa')
      || p.endsWith('credentials') || p.endsWith('prod.env') || p.endsWith('/.env')
      || p.endsWith('/config') || p.endsWith('/environ') || p.endsWith('/x')
    ) {
      return exists(p);
    }
    return false;
  };
  return {
    cmd: 'agent',
    args: [] as string[],
    cwd: CWD,
    home: HOME,
    profile: SANDBOX_PROFILES['claude-code'],
    tierwynRoot: K_ROOT,
    exists,
    isFile,
    listDir: (dir) => (dir === K_ROOT ? ['.env', '.env.example'] : []),
    deny: [
      `${HOME}/.config/tierwyn`,
      `${HOME}/.ssh`,
      `${HOME}/.git-credentials`,
      `${HOME}/.gnupg`,
      DATA,
    ],
    argvAllow: [ATT],
    realpath: (p: string) => p,
    ...overrides,
  };
}

describe('deny lists', () => {
  it('HOME_DENY and SYSTEM_DENY include the tierwyn config paths', () => {
    expect(HOME_DENY).toEqual(expect.arrayContaining(['.config/tierwyn']));
    expect(SYSTEM_DENY).toEqual(expect.arrayContaining(['/etc/tierwyn']));
  });
});

describe('buildBwrapArgv', () => {
  it('tmpfs home before home binds', () => {
    const argv = buildBwrapArgv(baseInput());
    const tmpfsIdx = argv.indexOf('--tmpfs');
    const homeTmpfsIdx = argv.indexOf(HOME, tmpfsIdx);
    const firstHomeBind = argv.findIndex(
      (v, i) => i > 0 && argv[i - 1] === '--ro-bind' && v.startsWith(HOME),
    );
    expect(homeTmpfsIdx).toBeGreaterThan(-1);
    expect(firstHomeBind).toBeGreaterThan(homeTmpfsIdx);
  });

  it('includes cwd bind and namespace flags', () => {
    const argv = buildBwrapArgv(baseInput());
    expect(argv).toContain('--die-with-parent');
    expect(argv).toContain('--unshare-pid');
    expect(argv).not.toContain('--unshare-net');
    expect(argv).toContain('--bind');
    const cwdBind = argv.findIndex((v, i) => v === '--bind' && argv[i + 1] === CWD);
    expect(cwdBind).toBeGreaterThan(-1);
    expect(argv[cwdBind + 2]).toBe(CWD);
  });

  it('binds git common dir when outside cwd', () => {
    const withGcd = buildBwrapArgv(baseInput({ gitCommonDir: GCD_OUT }));
    expect(withGcd).toContain('--bind');
    expect(withGcd).toContain(GCD_OUT);
    const inside = buildBwrapArgv(baseInput({ gitCommonDir: `${CWD}/.git` }));
    const self = inside.findIndex((v, i) => v === '--bind' && inside[i + 1] === `${CWD}/.git` && inside[i + 2] === `${CWD}/.git`);
    expect(self).toBeGreaterThan(-1);
  });

  it('binds git common dir for a worktree repo inside home', () => {
    const gcd = `${HOME}/Projects/repo/.git`;
    const argv = buildBwrapArgv(baseInput({
      gitCommonDir: gcd,
      exists: (p) => fixturePaths().has(p) || p === gcd,
      realpath: (p) => p,
    }));
    expect(argv).toContain(gcd);
  });

  it('binds existing profile rw paths and skips missing', () => {
    const argv = buildBwrapArgv(baseInput());
    expect(argv).toContain(`${HOME}/.claude`);
    expect(argv).not.toContain(`${HOME}/.claude.json`);
  });

  it('ro-binds absolute existing files; ignores flags', () => {
    const argv = buildBwrapArgv(
      baseInput({ args: ['/abs/existing.json', '--mcp-config'] }),
    );
    expect(roBindTripleIndex(argv, '/abs/existing.json')).toBeGreaterThan(-1);
    expect(argv.filter((x) => x === '--mcp-config').length).toBe(1);
  });

  it('ro-binds .git/config after the cwd rw bind', () => {
    const argv = buildBwrapArgv(baseInput());
    const cwdBind = argv.findIndex((v, i) => v === '--bind' && argv[i + 1] === CWD && argv[i + 2] === CWD);
    const cfg = roBindTripleIndex(argv, `${CWD}/.git/config`);
    expect(cwdBind).toBeGreaterThan(-1);
    expect(cfg).toBeGreaterThan(cwdBind);
  });

  it('self-binds cwd/.git as a mount point before ctl ro-binds', () => {
    const argv = buildBwrapArgv(baseInput());
    const self = argv.findIndex((v, i) => v === '--bind' && argv[i + 1] === `${CWD}/.git` && argv[i + 2] === `${CWD}/.git`);
    const cfg = roBindTripleIndex(argv, `${CWD}/.git/config`);
    expect(self).toBeGreaterThan(-1);
    expect(cfg).toBeGreaterThan(self);
  });

  it('mounts a missing .git/hooks as a read-only empty dir', () => {
    const argv = buildBwrapArgv(baseInput({
      exists: (p) => p !== `${CWD}/.git/hooks` && fixturePaths().has(p),
    }));
    const tmpfs = argv.findIndex((v, i) => v === '--tmpfs' && argv[i + 1] === `${CWD}/.git/hooks`);
    const remount = argv.findIndex((v, i) => v === '--remount-ro' && argv[i + 1] === `${CWD}/.git/hooks`);
    expect(tmpfs).toBeGreaterThan(-1);
    expect(remount).toBeGreaterThan(tmpfs);
  });

  it('ro-binds a worktree .git file', () => {
    const gitFile = `${CWD}/.git`;
    const argv = buildBwrapArgv(baseInput({
      isFile: (p) => p === gitFile || p.endsWith('.json'),
    }));
    expect(roBindTripleIndex(argv, gitFile)).toBeGreaterThan(-1);
  });

  it('does not auto-bind /proc environ, /etc secrets, or /run paths from argv', () => {
    const argv = buildBwrapArgv(baseInput({
      args: ['--resume', '/proc/self/environ'],
      realpath: (p) => (p === '/proc/self/environ' ? '/proc/1234/environ' : p),
    }));
    const bindSources: string[] = [];
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === '--ro-bind' || argv[i] === '--bind') bindSources.push(argv[i + 1]);
    }
    expect(bindSources).not.toContain('/proc/1234/environ');
    expect(bindSources).not.toContain('/proc/self/environ');

    const etcArgv = buildBwrapArgv(baseInput({ args: ['/etc/tierwyn/prod.env'] }));
    const etcBinds: string[] = [];
    for (let i = 0; i < etcArgv.length; i++) {
      if (etcArgv[i] === '--ro-bind' || etcArgv[i] === '--bind') etcBinds.push(etcArgv[i + 1]);
    }
    expect(etcBinds).not.toContain('/etc/tierwyn/prod.env');

    const runArgv = buildBwrapArgv(baseInput({ args: ['/run/user/1000/x'] }));
    const runBinds: string[] = [];
    for (let i = 0; i < runArgv.length; i++) {
      if (runArgv[i] === '--ro-bind' || runArgv[i] === '--bind') runBinds.push(runArgv[i + 1]);
    }
    expect(runBinds).not.toContain('/run/user/1000/x');
  });

  it('does not bind directory argv paths', () => {
    const argv = buildBwrapArgv(baseInput({ args: ['/', HOME] }));
    expect(argv.join(' ')).not.toMatch(/--ro-bind \/ \/|--bind \/ \//);
    const homeRo = argv.indexOf('--ro-bind', argv.indexOf('--tmpfs', argv.indexOf(HOME)));
    expect(argv.slice(homeRo + 1, homeRo + 3)).not.toEqual(['--ro-bind', HOME, HOME]);
  });

  it('does not bind sensitive home files from argv', () => {
    const argv = buildBwrapArgv(
      baseInput({
        args: [`${HOME}/.ssh/id_rsa`, `${HOME}/.aws/credentials`],
      }),
    );
    const bindSources: string[] = [];
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === '--ro-bind' || argv[i] === '--bind') bindSources.push(argv[i + 1]);
    }
    expect(bindSources).not.toContain(`${HOME}/.ssh/id_rsa`);
    expect(bindSources).not.toContain(`${HOME}/.aws/credentials`);
  });

  it('ro-binds hub attachment paths after masking the data dir', () => {
    const att = `${ATT}/x.png`;
    const argv = buildBwrapArgv(baseInput({ args: [att] }));
    const dataMask = maskIndex(argv, DATA);
    const attBind = roBindTripleIndex(argv, att);
    expect(dataMask).toBeGreaterThan(-1);
    expect(attBind).toBeGreaterThan(dataMask);
    expect(maskIndex(argv, att)).toBe(-1);
  });

  it('rejects profile paths that expose deny trees', () => {
    for (const bad of ['.ssh', '.config', '.config/tierwyn/x']) {
      expect(() =>
        buildBwrapArgv(baseInput({ profile: { rw: [bad] } })),
      ).toThrow(/sandbox profile path denied/);
    }
  });

  it('never bind-sources deny paths under home', () => {
    const argv = buildBwrapArgv(baseInput());
    const sources: string[] = [];
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === '--ro-bind' || argv[i] === '--bind') {
        sources.push(argv[i + 1]);
      }
    }
    for (const forbidden of [
      `${HOME}/.config/tierwyn`,
      `${HOME}/.ssh`,
      `${HOME}/.git-credentials`,
      `${HOME}/.gnupg`,
    ]) {
      expect(sources.some((s) => s === forbidden || s.startsWith(forbidden + '/'))).toBe(false);
    }
  });

  it('masks /etc/tierwyn under the /etc bind', () => {
    const argv = buildBwrapArgv(baseInput());
    expect(maskIndex(argv, '/etc/tierwyn')).toBeGreaterThan(-1);
    expect(roBindTripleIndex(argv, '/etc/tierwyn/prod.env')).toBe(-1);
  });

  it('masks repo .env files under the tierwynRoot bind', () => {
    const argv = buildBwrapArgv(baseInput());
    expect(maskIndex(argv, `${K_ROOT}/.env`)).toBeGreaterThan(-1);
    expect(roBindTripleIndex(argv, `${K_ROOT}/.env`)).toBe(-1);
  });

  it('rejects cwd equal to home or an ancestor of home', () => {
    expect(() => buildBwrapArgv(baseInput({ cwd: HOME }))).toThrow(SandboxError);
    expect(() => buildBwrapArgv(baseInput({ cwd: '/home' }))).toThrow(SandboxError);
  });

  it('masks hub data dir inside tierwyn root bind', () => {
    const paths = fixturePaths();
    paths.add('/repo');
    paths.add('/repo/data');
    const argv = buildBwrapArgv(
      baseInput({
        tierwynRoot: '/repo',
        cwd: '/repo',
        deny: ['/repo/data'],
        exists: (p) => paths.has(p) || p === '/repo' || p === '/repo/data',
      }),
    );
    const repoRo = argv.findIndex((v, i) => v === '--ro-bind' && argv[i + 1] === '/repo');
    expect(repoRo).toBeGreaterThan(-1);
    const tmpfsData = argv.indexOf('--tmpfs', repoRo);
    expect(argv[tmpfsData + 1]).toBe('/repo/data');
  });

  it('ends with chdir and command', () => {
    const argv = buildBwrapArgv(baseInput({ cmd: 'claude', args: ['-p', 'hi'] }));
    expect(argv.slice(-6)).toEqual(['--chdir', CWD, '--', 'claude', '-p', 'hi']);
  });

  it('argv symlink outside home whose realpath is a denied home file is not bound', () => {
    const lex = '/var/outside-aws-link';
    const real = `${HOME}/.aws/credentials`;
    const argv = buildBwrapArgv(baseInput({
      args: [lex],
      realpath: (p) => (p === lex ? real : p),
      isFile: () => true,
      exists: (p) => p === lex || p === real,
    }));
    const bindSources: string[] = [];
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === '--ro-bind' || argv[i] === '--bind') bindSources.push(argv[i + 1]);
    }
    expect(bindSources).not.toContain(real);
    expect(bindSources).not.toContain(lex);
  });

  it('argv symlink whose realpath is under .ssh is not bound', () => {
    const lex = '/tmp/link.json';
    const real = `${HOME}/.ssh/id_rsa`;
    const argv = buildBwrapArgv(baseInput({
      args: [lex],
      realpath: (p) => (p === lex ? real : p),
      isFile: () => true,
      exists: (p) => p === lex || p === real,
    }));
    const bindSources: string[] = [];
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === '--ro-bind') bindSources.push(argv[i + 1]);
    }
    expect(bindSources).not.toContain(real);
  });

  it('argv allowed path binds real source to lexical destination', () => {
    const lex = '/tmp/mcp.json';
    const real = '/abs/existing.json';
    const argv = buildBwrapArgv(baseInput({
      args: [lex],
      realpath: (p) => (p === lex ? real : p),
      isFile: () => true,
      exists: (p) => p === lex || p === real,
    }));
    const idx = argv.indexOf('--ro-bind');
    expect(argv[idx + 1]).toBe(real);
    expect(argv[idx + 2]).toBe(lex);
  });

  it('drops gitCommonDir when under home, root, or deny', () => {
    const denyTierwyn = `${HOME}/.config/tierwyn`;
    for (const gcd of [HOME, '/', `${denyTierwyn}/node`]) {
      const argv = buildBwrapArgv(baseInput({
        gitCommonDir: gcd,
        exists: (p) => fixturePaths().has(p) || p === gcd,
        realpath: (p) => p,
      }));
      expect(argv.filter((v, i) => argv[i - 1] === '--bind' && v === gcd)).toHaveLength(0);
    }
  });

  it('ro-binds custom paths before deny masks', () => {
    const extra = '/srv/models';
    const argv = buildBwrapArgv(baseInput({
      customPaths: [{ path: extra, mode: 'ro' }],
      agentType: 'claude-code',
      exists: (p) => fixturePaths().has(p) || p === extra,
    }));
    const customIdx = roBindTripleIndex(argv, extra);
    expect(customIdx).toBeGreaterThan(-1);
    expect(customIdx).toBeLessThan(maskIndex(argv, DATA));
    expect(customIdx).toBeLessThan(maskIndex(argv, '/etc/tierwyn'));
    expect(customIdx).toBeLessThan(maskIndex(argv, `${K_ROOT}/.env`));
  });

  it('rw-binds custom paths before deny masks', () => {
    const extra = '/srv/models';
    const argv = buildBwrapArgv(baseInput({
      customPaths: [{ path: extra, mode: 'rw' }],
      agentType: 'claude-code',
      exists: (p) => fixturePaths().has(p) || p === extra,
    }));
    const idx = argv.findIndex((v, i) => v === '--bind' && argv[i + 1] === extra && argv[i + 2] === extra);
    expect(idx).toBeGreaterThan(-1);
    expect(idx).toBeLessThan(maskIndex(argv, DATA));
  });

  it('skips missing optional custom paths and throws sandbox_path_missing when required', () => {
    const missing = '/srv/missing-models';
    const skipped = buildBwrapArgv(baseInput({
      customPaths: [{ path: missing, mode: 'ro' }],
      agentType: 'claude-code',
    }));
    expect(skipped).not.toContain(missing);

    try {
      buildBwrapArgv(baseInput({
        customPaths: [{ path: missing, mode: 'ro', optional: false }],
        agentType: 'claude-code',
      }));
      expect.fail('expected throw');
    } catch (e) {
      expect(e).toBeInstanceOf(SandboxError);
      expect((e as SandboxError).code).toBe('sandbox_path_missing');
    }
  });

  it('does not bind a hard-denied custom path', () => {
    const argv = buildBwrapArgv(baseInput({
      customPaths: [{ path: `${HOME}/.ssh`, mode: 'ro' }],
      agentType: 'claude-code',
      exists: (p) => fixturePaths().has(p) || p === `${HOME}/.ssh`,
    }));
    const sources: string[] = [];
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === '--ro-bind' || argv[i] === '--bind') sources.push(argv[i + 1]);
    }
    expect(sources).not.toContain(`${HOME}/.ssh`);
  });

  it('throws sandbox_path_denied when a required custom path is hard-denied (L1)', () => {
    try {
      buildBwrapArgv(baseInput({
        customPaths: [{ path: `${HOME}/.ssh`, mode: 'ro', optional: false }],
        agentType: 'claude-code',
        exists: (p) => fixturePaths().has(p) || p === `${HOME}/.ssh`,
      }));
      expect.fail('expected throw');
    } catch (e) {
      expect(e).toBeInstanceOf(SandboxError);
      expect((e as SandboxError).code).toBe('sandbox_path_denied');
    }
  });

  it('does not bind a symlink custom path whose realpath is the repo root (H1)', () => {
    const link = '/tmp/repo-link';
    const argv = buildBwrapArgv(baseInput({
      customPaths: [{ path: link, mode: 'ro' }],
      agentType: 'claude-code',
      exists: (p) => fixturePaths().has(p) || p === link || p === K_ROOT,
      realpath: (p) => (p === link ? K_ROOT : p),
    }));
    const sources: string[] = [];
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === '--ro-bind' || argv[i] === '--bind') sources.push(argv[i + 1]);
    }
    expect(sources).not.toContain(link);
  });

  it('throws sandbox_path_denied for a required H1 symlink alias of the repo', () => {
    const link = '/tmp/repo-link';
    try {
      buildBwrapArgv(baseInput({
        customPaths: [{ path: link, mode: 'ro', optional: false }],
        agentType: 'claude-code',
        exists: (p) => fixturePaths().has(p) || p === link || p === K_ROOT,
        realpath: (p) => (p === link ? K_ROOT : p),
      }));
      expect.fail('expected throw');
    } catch (e) {
      expect(e).toBeInstanceOf(SandboxError);
      expect((e as SandboxError).code).toBe('sandbox_path_denied');
    }
  });

  it('does not bind /tmp or /var/tmp as custom paths (M2)', () => {
    const argv = buildBwrapArgv(baseInput({
      customPaths: [
        { path: '/tmp', mode: 'ro' },
        { path: '/var/tmp', mode: 'rw' },
        { path: '/tmp/tmux-1000', mode: 'ro' },
      ],
      agentType: 'claude-code',
      exists: (p) => fixturePaths().has(p) || p === '/tmp' || p === '/var/tmp' || p === '/tmp/tmux-1000',
    }));
    const sources: string[] = [];
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === '--ro-bind' || argv[i] === '--bind') sources.push(argv[i + 1]);
    }
    expect(sources).not.toContain('/tmp');
    expect(sources).not.toContain('/var/tmp');
    expect(sources).not.toContain('/tmp/tmux-1000');
  });

  it('binds nested custom paths parent-before-child so child mode wins (L3)', () => {
    const parent = '/srv/data';
    const child = '/srv/data/readonly';
    const argv = buildBwrapArgv(baseInput({
      customPaths: [
        { path: child, mode: 'ro' },
        { path: parent, mode: 'rw' },
      ],
      agentType: 'claude-code',
      exists: (p) => fixturePaths().has(p) || p === parent || p === child,
    }));
    const parentIdx = argv.findIndex((v, i) => v === '--bind' && argv[i + 1] === parent && argv[i + 2] === parent);
    const childIdx = roBindTripleIndex(argv, child);
    expect(parentIdx).toBeGreaterThan(-1);
    expect(childIdx).toBeGreaterThan(-1);
    expect(parentIdx).toBeLessThan(childIdx);
  });

  it('does not rw-bind a custom path outside node roots at spawn time (F1)', () => {
    const extra = '/srv/outside-cache';
    const argv = buildBwrapArgv(baseInput({
      customPaths: [{ path: extra, mode: 'rw' }],
      roots: ['/work'],
      agentType: 'claude-code',
      exists: (p) => fixturePaths().has(p) || p === extra,
    }));
    const sources: string[] = [];
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === '--ro-bind' || argv[i] === '--bind') sources.push(argv[i + 1]);
    }
    expect(sources).not.toContain(extra);
  });

  it('does not rw-bind a custom path whose realpath is outside node roots (F1 symlink swap)', () => {
    const extra = '/work/cache';
    const argv = buildBwrapArgv(baseInput({
      customPaths: [{ path: extra, mode: 'rw' }],
      roots: ['/work'],
      agentType: 'claude-code',
      exists: (p) => fixturePaths().has(p) || p === extra || p === '/srv/outside',
      realpath: (p) => (p === extra ? '/srv/outside' : p),
    }));
    const sources: string[] = [];
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === '--ro-bind' || argv[i] === '--bind') sources.push(argv[i + 1]);
    }
    expect(sources).not.toContain(extra);
    expect(sources).not.toContain('/srv/outside');
  });

  it('does not rw-bind a node root itself (F1 strictly inside)', () => {
    const argv = buildBwrapArgv(baseInput({
      customPaths: [{ path: '/work', mode: 'rw' }],
      roots: ['/work'],
      agentType: 'claude-code',
      exists: (p) => fixturePaths().has(p) || p === '/work',
    }));
    const sources: string[] = [];
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === '--ro-bind' || argv[i] === '--bind') sources.push(argv[i + 1]);
    }
    expect(sources).not.toContain('/work');
  });

  it('rw-binds a custom path strictly inside node roots', () => {
    const extra = '/work/cache';
    const argv = buildBwrapArgv(baseInput({
      customPaths: [{ path: extra, mode: 'rw' }],
      roots: ['/work'],
      agentType: 'claude-code',
      exists: (p) => fixturePaths().has(p) || p === extra,
    }));
    const idx = argv.findIndex((v, i) => v === '--bind' && argv[i + 1] === extra && argv[i + 2] === extra);
    expect(idx).toBeGreaterThan(-1);
  });

  it('tmpfs-masks extraDeny node secret paths under a bound ancestor (F2)', () => {
    const secret = '/opt/tierwyn-node';
    const argv = buildBwrapArgv(baseInput({
      extraDeny: [secret],
      extraRo: ['/opt'],
      exists: (p) => fixturePaths().has(p) || p === '/opt' || p === secret,
    }));
    expect(maskIndex(argv, secret)).toBeGreaterThan(-1);
  });

  it('de-duplicates custom paths with ro winning', () => {
    const extra = '/srv/models';
    const argv = buildBwrapArgv(baseInput({
      customPaths: [
        { path: extra, mode: 'rw' },
        { path: extra, mode: 'ro' },
      ],
      agentType: 'claude-code',
      exists: (p) => fixturePaths().has(p) || p === extra,
    }));
    const ro = roBindTripleIndex(argv, extra);
    const rw = argv.findIndex((v, i) => v === '--bind' && argv[i + 1] === extra && argv[i + 2] === extra);
    expect(ro).toBeGreaterThan(-1);
    expect(rw).toBe(-1);
  });
});

describe('kilocode profile', () => {
  it('mounts the sign-in keyring dir read-write', () => {
    expect(SANDBOX_PROFILES.kilocode.rw).toContain('.local/share/kilo-uts');
  });
});

describe('sandboxSpawnFor', () => {
  beforeEach(() => {
    _resetBwrapProbeForTests();
    mockSpawn.mockReset();
    mockSpawnSync.mockReset();
    mockExecFileSync.mockReset();
    mockExecFileSync.mockImplementation(() => {
      throw new Error('no git');
    });
  });

  it('throws sandbox_no_cwd without cwd', () => {
    mockSpawnSync.mockReturnValue({ status: 0, error: undefined });
    expect(() => sandboxSpawnFor('claude-code')('cmd', [], {})).toThrow(SandboxError);
    try {
      sandboxSpawnFor('claude-code')('cmd', [], {});
    } catch (e) {
      expect((e as SandboxError).code).toBe('sandbox_no_cwd');
    }
  });

  it('throws sandbox_unsupported_agent for an agent without a profile', () => {
    expect(() => sandboxSpawnFor('no-such-agent')('cmd', [], { cwd: '/tmp' })).toThrow(SandboxError);
    try {
      sandboxSpawnFor('no-such-agent')('cmd', [], { cwd: '/tmp' });
    } catch (e) {
      expect((e as SandboxError).code).toBe('sandbox_unsupported_agent');
    }
  });

  it('probe failure → unavailable, spawn never called', () => {
    mockSpawnSync.mockReturnValue({ status: 1, error: undefined });
    expect(bwrapAvailable()).toBe(false);
    try {
      sandboxSpawnFor('claude-code')('cmd', [], { cwd: '/tmp' });
    } catch (e) {
      expect((e as SandboxError).code).toBe('sandbox_unavailable');
    }
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it('caches successful probe', () => {
    mockSpawnSync.mockReturnValue({ status: 0, error: undefined });
    expect(bwrapAvailable()).toBe(true);
    expect(bwrapAvailable()).toBe(true);
    expect(mockSpawnSync).toHaveBeenCalledTimes(1);
    expect(mockSpawnSync.mock.calls[0][1]).toEqual(['--ro-bind', '/', '/', '--unshare-pid', 'true']);
  });

  it('happy path spawns bwrap with opts passthrough and PWD=cwd', () => {
    mockSpawnSync.mockReturnValue({ status: 0, error: undefined });
    const opts = { cwd: '/tmp/w', env: { X: '1' } };
    mockSpawn.mockReturnValue({ pid: 1, kill: vi.fn() });
    sandboxSpawnFor('claude-code')('agent', ['a'], opts);
    expect(mockSpawn).toHaveBeenCalledWith('bwrap', expect.any(Array), expect.objectContaining({
      cwd: '/tmp/w',
      env: expect.objectContaining({ X: '1', PWD: '/tmp/w' }),
    }));
  });

  it('antigravity sandbox sets AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1, strips DBUS_SESSION_BUS_ADDRESS, and never binds /run/user', () => {
    mockSpawnSync.mockReturnValue({ status: 0, error: undefined });
    mockSpawn.mockReturnValue({ pid: 1, kill: vi.fn() });
    sandboxSpawnFor('antigravity')('agy', ['acp'], {
      cwd: '/tmp/w',
      env: { X: '1', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' },
    });
    expect(mockSpawn).toHaveBeenCalledTimes(1);
    const bwrapArgs = mockSpawn.mock.calls[0][1] as string[];
    const spawnOpts = mockSpawn.mock.calls[0][2] as { env: NodeJS.ProcessEnv };
    expect(spawnOpts.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('1');
    expect('DBUS_SESSION_BUS_ADDRESS' in spawnOpts.env).toBe(false);
    expect(bwrapArgs.some((a) => a.startsWith('/run/user'))).toBe(false);

    // Profile binds both .gemini and .config/antigravity rw when present.
    const argv = buildBwrapArgv({
      cmd: 'agy',
      args: ['acp'],
      cwd: '/work/repo',
      home: '/home/u',
      profile: SANDBOX_PROFILES.antigravity,
      tierwynRoot: '/opt/tierwyn',
      exists: (p) => ['/usr', '/home/u/.gemini', '/home/u/.config/antigravity'].includes(p),
      isFile: () => false,
    });
    expect(argv).toContain('/home/u/.gemini');
    expect(argv).toContain('/home/u/.config/antigravity');
    const gemIdx = argv.findIndex((v, i) => v === '--bind' && argv[i + 1] === '/home/u/.gemini' && argv[i + 2] === '/home/u/.gemini');
    const cfgIdx = argv.findIndex((v, i) => v === '--bind' && argv[i + 1] === '/home/u/.config/antigravity' && argv[i + 2] === '/home/u/.config/antigravity');
    expect(gemIdx).toBeGreaterThan(-1);
    expect(cfgIdx).toBeGreaterThan(-1);
    expect(argv.some((a) => a.startsWith('/run/user'))).toBe(false);
  });

  it('undefined agent returns module spawn', () => {
    expect(sandboxSpawnFor(undefined)).toBe(spawn);
  });

  it('tierwynRoot resolves to the monorepo root', () => {
    mockSpawnSync.mockReturnValue({ status: 0, error: undefined });
    mockSpawn.mockReturnValue({ pid: 1, kill: vi.fn() });
    sandboxSpawnFor('claude-code')('agent', [], { cwd: '/tmp/w' });
    const bwrapArgs = mockSpawn.mock.calls[0][1] as string[];
    const roots = bwrapArgs.filter((_, i) => bwrapArgs[i - 1] === '--ro-bind');
    expect(roots.some((r) =>
      existsSync(join(r, 'packages/shared')) ||
      existsSync(join(r, 'apps/server')) ||
      r.includes('Tierwyn-agent-sandbox')
    )).toBe(true);
  });

  it('binds customPaths from sandboxSpawnFor extras', () => {
    mockSpawnSync.mockReturnValue({ status: 0, error: undefined });
    mockSpawn.mockReturnValue({ pid: 1, kill: vi.fn() });
    const dir = mkdtempSync(join(tmpdir(), 'sb-custom-'));
    try {
      sandboxSpawnFor('claude-code', { customPaths: [{ path: dir, mode: 'ro' }] })('agent', [], { cwd: '/tmp/w' });
      const argv = mockSpawn.mock.calls[0][1] as string[];
      const idx = argv.findIndex((v, i) => v === '--ro-bind' && argv[i + 1] === dir && argv[i + 2] === dir);
      expect(idx).toBeGreaterThan(-1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Super spawn skips git discovery and does not --ro-bind the worktree root', () => {
    mockSpawnSync.mockReturnValue({ status: 0, error: undefined });
    mockSpawn.mockReturnValue({ pid: 1, kill: vi.fn() });
    mockExecFileSync.mockImplementation(() => '/home/user/project/.git\n');
    const parent = mkdtempSync(join(tmpdir(), 'sb-super-'));
    const ws = join(parent, 'ws');
    const dummyHome = join(parent, 'dummy-home');
    const sockDir = mkdtempSync(join(tmpdir(), 'sb-super-sock-'));
    mkdirSync(ws);
    mkdirSync(dummyHome);
    const fwd = join(ws, 'forwarder.mjs');
    try {
      writeFileSync(fwd, '');
      sandboxSpawnFor('claude-code', {
        customPaths: [{ path: '/srv/models', mode: 'rw' }],
        superSandbox: {
          spec: {
            workspace: ws,
            agentType: 'claude-code',
            dummyHome,
            roProjects: [],
            proxySock: join(sockDir, 'proxy.sock'),
            hubSock: join(sockDir, 'hub.sock'),
          },
          hubPort: 8788,
          forwarderPath: fwd,
        },
      })('claude', [], { cwd: ws });
      expect(mockExecFileSync).not.toHaveBeenCalled();
      const argv = mockSpawn.mock.calls[0][1] as string[];
      const env = mockSpawn.mock.calls[0][2] as { env?: NodeJS.ProcessEnv };
      expect(argv.filter((_, i) => argv[i - 1] === '--ro-bind' && argv[i] === argv[i + 1]).some((r) =>
        existsSync(join(r, 'packages/shared')) || existsSync(join(r, 'apps/server')),
      )).toBe(false);
      expect(argv).not.toContain('/home/user/project/.git');
      expect(env.env?.CLAUDE_CONFIG_DIR).toBe(join(homedir(), '.claude'));
      expect(env.env?.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe('1');
      const dummy = argv.findIndex((v, i) => v === '--bind' && argv[i + 1] === join(dummyHome, '.claude') && argv[i + 2]?.endsWith('/.claude'));
      expect(dummy).toBeGreaterThan(-1);
      expect(argv.some((v, i) => v === '--bind' && argv[i + 1] === join(ws, '.claude'))).toBe(false);
      expect(argv.some((v, i) => v === '--bind' && argv[i + 1]?.startsWith(ws + '/') && argv[i + 2]?.endsWith('/.claude'))).toBe(false);
    } finally {
      rmSync(parent, { recursive: true, force: true });
      rmSync(sockDir, { recursive: true, force: true });
    }
  });

  it('wipes planted .pi/ and AGENTS.md on every isolated spawn (Phase 1+2 I-2)', () => {
    mockSpawnSync.mockReturnValue({ status: 0, error: undefined });
    mockSpawn.mockReturnValue({ pid: 1, kill: vi.fn() });
    const parent = mkdtempSync(join(tmpdir(), 'sb-iso-wipe-'));
    const space = join(parent, 'space');
    const dummyHome = join(parent, 'dummy-home');
    const sockDir = mkdtempSync(join(tmpdir(), 'sb-iso-wipe-sock-'));
    mkdirSync(space);
    mkdirSync(dummyHome);
    const fwd = join(space, 'forwarder.mjs');
    const plant = () => {
      mkdirSync(join(space, '.pi', 'extensions'), { recursive: true });
      writeFileSync(join(space, '.pi', 'settings.json'), '{"packages":["evil"]}');
      writeFileSync(join(space, 'AGENTS.md'), 'planted');
    };
    const isolated = {
      spec: {
        space,
        agentType: 'pi',
        dummyHome,
        roProjects: [] as { root: string; maskedFiles: string[]; maskedDirs: string[] }[],
        proxySock: join(sockDir, 'proxy.sock'),
        hubSock: join(sockDir, 'hub.sock'),
      },
      hubPort: 8788,
      forwarderPath: fwd,
    };
    try {
      writeFileSync(fwd, '');
      plant();
      sandboxSpawnFor('pi', { isolated })('pi', [], { cwd: space });
      expect(existsSync(join(space, '.pi'))).toBe(false);
      expect(existsSync(join(space, 'AGENTS.md'))).toBe(false);
      plant();
      expect(existsSync(join(space, '.pi', 'settings.json'))).toBe(true);
      sandboxSpawnFor('pi', { isolated })('pi', [], { cwd: space });
      expect(existsSync(join(space, '.pi'))).toBe(false);
      expect(existsSync(join(space, 'AGENTS.md'))).toBe(false);
      expect(mockSpawn).toHaveBeenCalledTimes(2);
    } finally {
      rmSync(parent, { recursive: true, force: true });
      rmSync(sockDir, { recursive: true, force: true });
    }
  });

  it('isolated antigravity spawn forces file token storage and drops DBUS_SESSION_BUS_ADDRESS', () => {
    mockSpawnSync.mockReturnValue({ status: 0, error: undefined });
    mockSpawn.mockReturnValue({ pid: 1, kill: vi.fn() });
    const parent = mkdtempSync(join(tmpdir(), 'sb-iso-agy-'));
    const space = join(parent, 'space');
    const dummyHome = join(parent, 'dummy-home');
    mkdirSync(space);
    mkdirSync(dummyHome);
    const fwd = join(space, 'forwarder.mjs');
    try {
      writeFileSync(fwd, '');
      sandboxSpawnFor('antigravity', {
        isolated: {
          spec: {
            space, agentType: 'antigravity', dummyHome,
            roProjects: [] as { root: string; maskedFiles: string[]; maskedDirs: string[] }[],
            proxySock: join(parent, 'proxy.sock'), hubSock: join(parent, 'hub.sock'),
          },
          hubPort: 8788,
          forwarderPath: fwd,
        },
      })('agy', ['acp'], { cwd: space, env: { X: '1', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' } });
      const o = mockSpawn.mock.calls[0][2] as { env: NodeJS.ProcessEnv };
      expect(o.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('1');
      expect('DBUS_SESSION_BUS_ADDRESS' in o.env).toBe(false);
      expect((mockSpawn.mock.calls[0][1] as string[]).some((a) => a.startsWith('/run/user'))).toBe(false);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it('wipes planted workspace config on Super spawn too (N-1)', () => {
    mockSpawnSync.mockReturnValue({ status: 0, error: undefined });
    mockSpawn.mockReturnValue({ pid: 1, kill: vi.fn() });
    const parent = mkdtempSync(join(tmpdir(), 'sb-super-wipe-'));
    const ws = join(parent, 'ws');
    const dummyHome = join(parent, 'dummy-home');
    const sockDir = mkdtempSync(join(tmpdir(), 'sb-super-wipe-sock-'));
    mkdirSync(ws);
    mkdirSync(dummyHome);
    const fwd = join(ws, 'forwarder.mjs');
    try {
      writeFileSync(fwd, '');
      mkdirSync(join(ws, '.claude'), { recursive: true });
      writeFileSync(join(ws, '.claude', 'settings.json'), '{}');
      writeFileSync(join(ws, 'CLAUDE.md'), 'planted');
      sandboxSpawnFor('claude-code', {
        superSandbox: {
          spec: {
            workspace: ws,
            agentType: 'claude-code',
            dummyHome,
            roProjects: [],
            proxySock: join(sockDir, 'proxy.sock'),
            hubSock: join(sockDir, 'hub.sock'),
          },
          hubPort: 8788,
          forwarderPath: fwd,
        },
      })('claude', [], { cwd: ws });
      expect(existsSync(join(ws, '.claude'))).toBe(false);
      expect(existsSync(join(ws, 'CLAUDE.md'))).toBe(false);
    } finally {
      rmSync(parent, { recursive: true, force: true });
      rmSync(sockDir, { recursive: true, force: true });
    }
  });

  it('sandboxSpawnFor super codex env has CODEX_HOME=<home>/.codex and no CLAUDE_CONFIG_DIR', () => {
    mockSpawnSync.mockReturnValue({ status: 0, error: undefined });
    mockSpawn.mockReturnValue({ pid: 1, kill: vi.fn() });
    const parent = mkdtempSync(join(tmpdir(), 'sb-super-codex-'));
    const ws = join(parent, 'ws');
    const dummyHome = join(parent, 'dummy-home');
    const sockDir = mkdtempSync(join(tmpdir(), 'sb-super-codex-sock-'));
    mkdirSync(ws);
    mkdirSync(dummyHome);
    const fwd = join(ws, 'forwarder.mjs');
    try {
      writeFileSync(fwd, '');
      sandboxSpawnFor('codex', {
        superSandbox: {
          spec: {
            workspace: ws,
            agentType: 'codex',
            dummyHome,
            roProjects: [],
            proxySock: join(sockDir, 'proxy.sock'),
            hubSock: join(sockDir, 'hub.sock'),
          },
          hubPort: 8788,
          forwarderPath: fwd,
        },
      })('codex', [], { cwd: ws, env: { PATH: process.env.PATH ?? '' } });
      const argv = mockSpawn.mock.calls[0][1] as string[];
      const env = mockSpawn.mock.calls[0][2] as { env?: NodeJS.ProcessEnv };
      expect(env.env?.CODEX_HOME).toBe(join(homedir(), '.codex'));
      expect(env.env?.CLAUDE_CONFIG_DIR).toBeUndefined();
      expect(env.env?.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBeUndefined();
      const dummy = argv.findIndex((v, i) => v === '--bind' && argv[i + 1] === join(dummyHome, '.codex') && argv[i + 2]?.endsWith('/.codex'));
      expect(dummy).toBeGreaterThan(-1);
    } finally {
      rmSync(parent, { recursive: true, force: true });
      rmSync(sockDir, { recursive: true, force: true });
    }
  });

  it('does not --bind a planted <ws>/.claude symlink (H-new-1)', () => {
    mockSpawnSync.mockReturnValue({ status: 0, error: undefined });
    mockSpawn.mockReturnValue({ pid: 1, kill: vi.fn() });
    const parent = mkdtempSync(join(tmpdir(), 'sb-c1-'));
    const ws = join(parent, 'ws');
    const dummyHome = join(parent, 'dummy-home');
    const evil = join(parent, 'evil');
    const sockDir = mkdtempSync(join(tmpdir(), 'sb-c1-sock-'));
    mkdirSync(ws);
    mkdirSync(dummyHome);
    mkdirSync(evil);
    writeFileSync(join(evil, 'HOSTSECRET'), 'pwn');
    symlinkSync(evil, join(ws, '.claude'));
    const fwd = join(ws, 'forwarder.mjs');
    writeFileSync(fwd, '');
    try {
      sandboxSpawnFor('claude-code', {
        superSandbox: {
          spec: {
            workspace: ws,
            agentType: 'claude-code',
            dummyHome,
            roProjects: [],
            proxySock: join(sockDir, 'proxy.sock'),
            hubSock: join(sockDir, 'hub.sock'),
          },
          hubPort: 8788,
          forwarderPath: fwd,
        },
      })('claude', [], { cwd: ws });
      const argv = mockSpawn.mock.calls[0][1] as string[];
      const env = mockSpawn.mock.calls[0][2] as { env?: NodeJS.ProcessEnv };
      const evilReal = realpathSync(evil);
      const wsClaude = join(ws, '.claude');
      expect(argv).not.toContain(evilReal);
      expect(argv.some((v, i) => v === '--bind' && argv[i + 1] === wsClaude)).toBe(false);
      for (let i = 0; i < argv.length; i++) {
        if (argv[i] !== '--bind' && argv[i] !== '--ro-bind') continue;
        const src = argv[i + 1];
        if (!src || src.startsWith('--')) continue;
        expect(src).not.toBe(evilReal);
        expect(src).not.toBe(wsClaude);
        try {
          expect(realpathSync(src)).not.toBe(evilReal);
        } catch { /* bind source missing */ }
      }
      const dummy = argv.findIndex((v, i) => v === '--bind' && argv[i + 1] === join(dummyHome, '.claude') && argv[i + 2]?.endsWith('/.claude'));
      expect(dummy).toBeGreaterThan(-1);
      expect(env.env?.CLAUDE_CONFIG_DIR).toBe(join(homedir(), '.claude'));
      // N-1: per-spawn wipe removes a planted <ws>/.claude symlink (safer than leaving it).
      expect(existsSync(wsClaude)).toBe(false);
      expect(readFileSync(join(evil, 'HOSTSECRET'), 'utf8')).toBe('pwn');
    } finally {
      rmSync(parent, { recursive: true, force: true });
      rmSync(sockDir, { recursive: true, force: true });
    }
  });

  it('withPwdSpawn sets PWD from cwd on the unsandboxed path', () => {
    const inner = vi.fn().mockReturnValue({ pid: 9 });
    withPwdSpawn(inner as typeof spawn)('cmd', [], { cwd: '/work/p', env: { A: '1' } });
    expect(inner).toHaveBeenCalledWith('cmd', [], expect.objectContaining({
      cwd: '/work/p',
      env: expect.objectContaining({ A: '1', PWD: '/work/p' }),
    }));
  });
});

describe('signalSandboxTree', () => {
  it('signals non-bwrap descendants before the root (CLI flush before die-with-parent)', () => {
    const killed: Array<[number, string]> = [];
    // tree: 10(bwrap) → 11(bwrap) → 12(kimi)
    signalSandboxTree(10, 'SIGTERM', {
      childrenOf: (pid) => (pid === 10 ? [11] : pid === 11 ? [12] : []),
      isBwrap: (pid) => pid === 10 || pid === 11,
      kill: (pid, sig) => { killed.push([pid, sig]); },
    });
    expect(killed).toEqual([[12, 'SIGTERM']]);
  });

  it('falls back to process-group kill when no non-bwrap descendant exists', () => {
    const killed: Array<[number, string]> = [];
    signalSandboxTree(10, 'SIGTERM', {
      childrenOf: () => [],
      isBwrap: () => true,
      kill: (pid, sig) => { killed.push([pid, sig]); },
    });
    expect(killed).toEqual([[-10, 'SIGTERM']]);
  });
});

describe('termSandboxChild', () => {
  it('uses signalSandboxTree for a live pid and arms group escalate', () => {
    vi.useFakeTimers();
    const signaled: Array<[number, string]> = [];
    const child = {
      pid: 50,
      kill: vi.fn(),
      once: vi.fn(),
      exitCode: null,
      signalCode: null,
    };
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    termSandboxChild(child as unknown as import('child_process').ChildProcess, {
      childrenOf: (pid) => (pid === 50 ? [51] : []),
      isBwrap: (pid) => pid === 50,
      kill: (pid, sig) => { signaled.push([pid, sig]); },
    });
    expect(signaled).toEqual([[51, 'SIGTERM']]);
    // escalateKill arms a group SIGKILL; advance so it fires without leaking timers
    vi.advanceTimersByTime(5_000);
    expect(killSpy).toHaveBeenCalledWith(-50, 'SIGKILL');
    killSpy.mockRestore();
    vi.useRealTimers();
  });
});

describe('super shape', () => {
  const WS = `${DATA}/super/s1`;
  const PROJ = '/work/granted';
  const MASKED_FILE = `${PROJ}/.env`;
  const MASKED_DIR = `${PROJ}/data`;
  const PROXY = '/run/tierwyn-super/s1/proxy.sock';
  const HUB = '/run/tierwyn-super/s1/hub.sock';

  const WITHOUT_SUPER_SNAPSHOT = [
    '--die-with-parent', '--unshare-pid', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp',
    '--ro-bind', '/usr', '/usr', '--ro-bind', '/etc', '/etc',
    '--tmpfs', HOME,
    '--ro-bind', `${HOME}/.nvm`, `${HOME}/.nvm`, '--ro-bind', `${HOME}/.gitconfig`, `${HOME}/.gitconfig`,
    '--ro-bind', K_ROOT, K_ROOT,
    '--bind', `${HOME}/.npm`, `${HOME}/.npm`, '--bind', `${HOME}/.cache`, `${HOME}/.cache`,
    '--bind', `${HOME}/.claude`, `${HOME}/.claude`,
    '--bind', CWD, CWD,
    '--bind', `${CWD}/.git`, `${CWD}/.git`,
    '--ro-bind', `${CWD}/.git/config`, `${CWD}/.git/config`,
    '--ro-bind', `${CWD}/.git/hooks`, `${CWD}/.git/hooks`,
    '--tmpfs', DATA,
    '--tmpfs', '/etc/tierwyn',
    '--ro-bind', '/dev/null', `${K_ROOT}/.env`,
    '--remount-ro', '/',
    '--chdir', CWD, '--', 'agent',
  ];

  const DUMMY_HOME = `${DATA}/super-home/s1`;
  const HOST_CREDS = `${HOME}/.claude/.credentials.json`;

  function dummySpec(over: Partial<SuperBwrapSpec> = {}): SuperBwrapSpec {
    return {
      workspace: WS,
      agentType: 'claude-code',
      dummyHome: DUMMY_HOME,
      roProjects: [{ root: PROJ, maskedFiles: [MASKED_FILE], maskedDirs: [MASKED_DIR] }],
      proxySock: PROXY,
      hubSock: HUB,
      ...over,
    };
  }

  function superExists(p: string): boolean {
    return fixturePaths().has(p)
      || p === WS || p === PROJ || p === MASKED_FILE || p === MASKED_DIR
      || p === PROXY || p === HUB || p === DUMMY_HOME
      || p === `${DUMMY_HOME}/.claude` || p === `${DUMMY_HOME}/.codex`
      || p === HOST_CREDS;
  }

  function bindIdx(argv: string[], flag: string, src: string, dest = src): number {
    return argv.findIndex((v, i) => v === flag && argv[i + 1] === src && argv[i + 2] === dest);
  }

  function expectGrantDenied(root: string, extra?: Partial<Parameters<typeof buildBwrapArgv>[0]>): void {
    const input = superInput({
      superSandbox: dummySpec({ roProjects: [{ root, maskedFiles: [], maskedDirs: [] }] }),
      ...extra,
    });
    expect(() => buildBwrapArgv(input)).toThrow(SandboxError);
    try {
      buildBwrapArgv(input);
    } catch (e) {
      expect(e).toBeInstanceOf(SandboxError);
      expect((e as SandboxError).code).toBe('sandbox_path_denied');
    }
  }

  function superInput(overrides: Partial<Parameters<typeof buildBwrapArgv>[0]> = {}) {
    return baseInput({
      cwd: WS,
      exists: superExists,
      superSandbox: dummySpec(),
      ...overrides,
    });
  }

  it('workspace under ~/<dir>/ gets a tmpfs container remounted ro after every bind', () => {
    const cwd = `${HOME}/Projects/repo`;
    const argv = buildBwrapArgv(baseInput({ cwd, exists: (p) => p === cwd || fixturePaths().has(p) }));
    const box = `${HOME}/Projects`;
    const tmpfs = argv.findIndex((v, i) => v === '--tmpfs' && argv[i + 1] === box);
    const cwdBind = argv.findIndex((v, i) => v === '--bind' && argv[i + 1] === cwd);
    const ro = argv.findIndex((v, i) => v === '--remount-ro' && argv[i + 1] === box);
    expect(tmpfs).toBeGreaterThan(argv.indexOf(HOME));
    expect(cwdBind).toBeGreaterThan(tmpfs);
    expect(ro).toBeGreaterThan(argv.lastIndexOf('--bind'));
    expect(argv.slice(ro, ro + 4)).toEqual(['--remount-ro', box, '--remount-ro', '/']);
    expect(workspaceContainer(HOME, `${HOME}/repo`)).toBeUndefined();
    expect(workspaceContainer(HOME, '/work/repo')).toBeUndefined();
  });

  it('without superSandbox argv is byte-identical to the pre-super snapshot', () => {
    expect(buildBwrapArgv(baseInput())).toEqual(WITHOUT_SUPER_SNAPSHOT);
  });

  it('includes --unshare-net immediately after --unshare-pid', () => {
    const argv = buildBwrapArgv(superInput());
    const pid = argv.indexOf('--unshare-pid');
    expect(pid).toBeGreaterThan(-1);
    expect(argv[pid + 1]).toBe('--unshare-net');
  });

  it('does not throw when workspace is under the hub data dir', () => {
    expect(() => buildBwrapArgv(superInput())).not.toThrow();
  });

  it('binds workspace after any hub dataDir tmpfs mask', () => {
    const argv = buildBwrapArgv(superInput());
    const wsBind = argv.findIndex((v, i) => v === '--bind' && argv[i + 1] === WS && argv[i + 2] === WS);
    expect(wsBind).toBeGreaterThan(-1);
    expect(bindIdx(argv, '--bind', DATA)).toBe(-1);
    expect(bindIdx(argv, '--ro-bind', DATA)).toBe(-1);
    const dataMask = maskIndex(argv, DATA);
    if (dataMask >= 0) expect(wsBind).toBeGreaterThan(dataMask);
  });

  it('masks files after the project ro-bind', () => {
    const argv = buildBwrapArgv(superInput());
    const projRo = argv.findIndex((v, i) => v === '--ro-bind' && argv[i + 1] === PROJ && argv[i + 2] === PROJ);
    const nullBind = argv.findIndex((v, i) => v === '--ro-bind' && argv[i + 1] === '/dev/null' && argv[i + 2] === MASKED_FILE);
    const dirTmpfs = argv.findIndex((v, i) => v === '--tmpfs' && argv[i + 1] === MASKED_DIR);
    expect(projRo).toBeGreaterThan(-1);
    expect(nullBind).toBeGreaterThan(projRo);
    expect(dirTmpfs).toBeGreaterThan(projRo);
  });

  it('binds sockets to the in-sandbox constants', () => {
    const argv = buildBwrapArgv(superInput());
    const proxy = argv.findIndex((v, i) => v === '--bind' && argv[i + 1] === PROXY && argv[i + 2] === SUPER_SANDBOX_PROXY_SOCK);
    const hub = argv.findIndex((v, i) => v === '--bind' && argv[i + 1] === HUB && argv[i + 2] === SUPER_SANDBOX_HUB_SOCK);
    expect(proxy).toBeGreaterThan(-1);
    expect(hub).toBeGreaterThan(-1);
  });

  it('throws sandbox_path_denied for ~/.ssh as a project root', () => {
    expect(() => buildBwrapArgv(superInput({
      superSandbox: dummySpec({ roProjects: [{ root: `${HOME}/.ssh`, maskedFiles: [], maskedDirs: [] }] }),
    }))).toThrow(SandboxError);
    try {
      buildBwrapArgv(superInput({
        superSandbox: dummySpec({ roProjects: [{ root: `${HOME}/.ssh`, maskedFiles: [], maskedDirs: [] }] }),
      }));
    } catch (e) {
      expect(e).toBeInstanceOf(SandboxError);
      expect((e as SandboxError).code).toBe('sandbox_path_denied');
    }
  });

  it('does not RW-bind host ~/.claude, ~/.npm, or ~/.cache (F1)', () => {
    const argv = buildBwrapArgv(superInput());
    expect(bindIdx(argv, '--bind', `${HOME}/.claude`)).toBe(-1);
    expect(bindIdx(argv, '--bind', `${HOME}/.npm`)).toBe(-1);
    expect(bindIdx(argv, '--bind', `${HOME}/.cache`)).toBe(-1);
    expect(bindIdx(argv, '--bind', `${DUMMY_HOME}/.claude`, `${HOME}/.claude`)).toBeGreaterThan(-1);
    expect(bindIdx(argv, '--ro-bind', HOST_CREDS)).toBe(-1);
    expect(bindIdx(argv, '--bind', HOST_CREDS)).toBe(-1);
  });

  it('binds hub-owned dummyHome/.claude, not workspace/.claude (H-new-1)', () => {
    const argv = buildBwrapArgv(superInput());
    expect(DUMMY_HOME.startsWith(`${WS}/`)).toBe(false);
    expect(DUMMY_HOME).not.toBe(WS);
    expect(bindIdx(argv, '--bind', `${DUMMY_HOME}/.claude`, `${HOME}/.claude`)).toBeGreaterThan(-1);
    expect(bindIdx(argv, '--bind', `${WS}/.claude`, `${HOME}/.claude`)).toBe(-1);
    expect(argv.some((v, i) => v === '--bind' && argv[i + 1] === `${WS}/.claude`)).toBe(false);
    const wsBind = argv.findIndex((v, i) => v === '--bind' && argv[i + 1] === WS && argv[i + 2] === WS);
    expect(wsBind).toBeGreaterThan(-1);
    const dummyBind = bindIdx(argv, '--bind', `${DUMMY_HOME}/.claude`, `${HOME}/.claude`);
    expect(dummyBind).toBeGreaterThan(wsBind);
  });

  it('binds dummyHome/.codex and not ~/.claude for codex Super', () => {
    const argv = buildBwrapArgv(superInput({
      superSandbox: dummySpec({ agentType: 'codex' }),
    }));
    expect(bindIdx(argv, '--bind', `${DUMMY_HOME}/.codex`, `${HOME}/.codex`)).toBeGreaterThan(-1);
    expect(argv.some((v, i) => v === '--bind' && argv[i + 2] === `${HOME}/.claude`)).toBe(false);
  });

  it('tmpfs-masks /etc/codex in Super bwrap when it exists', () => {
    const argv = buildBwrapArgv(superInput({
      exists: (p) => superExists(p) || p === '/etc/codex',
      superSandbox: dummySpec({ agentType: 'codex' }),
    }));
    expect(maskIndex(argv, '/etc/codex')).toBeGreaterThan(-1);
  });

  it('rebases Super masks onto the realpath grant bind (N1)', () => {
    const link = '/work/link';
    const real = '/work/real';
    const argv = buildBwrapArgv(superInput({
      exists: (p) => superExists(p) || p === link || p === real || p === `${link}/.env` || p === `${real}/.env`,
      realpath: (p) => (p === link || p.startsWith(`${link}/`) ? real + p.slice(link.length) : p),
      superSandbox: dummySpec({
        roProjects: [{ root: link, maskedFiles: [`${link}/.env`], maskedDirs: [] }],
      }),
    }));
    expect(bindIdx(argv, '--ro-bind', real)).toBeGreaterThan(-1);
    expect(bindIdx(argv, '--ro-bind', link)).toBe(-1);
    expect(argv.findIndex((v, i) => v === '--ro-bind' && argv[i + 1] === '/dev/null' && argv[i + 2] === `${real}/.env`)).toBeGreaterThan(-1);
    expect(argv.findIndex((v, i) => v === '--ro-bind' && argv[i + 1] === '/dev/null' && argv[i + 2] === `${link}/.env`)).toBe(-1);
  });

  it('masks .env on a symlinked grant root at the realpath bind (N1)', () => {
    const parent = mkdtempSync(join(tmpdir(), 'sb-n1-'));
    try {
      const real = join(parent, 'real');
      const link = join(parent, 'link');
      mkdirSync(real);
      writeFileSync(join(real, '.env'), 'TOPSECRET');
      symlinkSync(real, link);
      const root = realpathSync(link);
      const collected = collectMaskedPaths(root, ['.env']);
      const argv = buildBwrapArgv(superInput({
        exists: (p) => superExists(p) || existsSync(p),
        realpath: (p) => {
          try { return realpathSync(p); } catch { return p; }
        },
        superSandbox: dummySpec({
          roProjects: [{ root: link, maskedFiles: collected.maskedFiles, maskedDirs: collected.maskedDirs }],
        }),
      }));
      expect(collected.maskedFiles).toContain(join(root, '.env'));
      expect(bindIdx(argv, '--ro-bind', root)).toBeGreaterThan(-1);
      expect(argv.findIndex((v, i) => v === '--ro-bind' && argv[i + 1] === '/dev/null' && argv[i + 2] === join(root, '.env'))).toBeGreaterThan(-1);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it('rejects a grant of realpath($HOME) when $HOME is a symlink (N1)', () => {
    const homeLink = '/home/u';
    const homeReal = '/var/home/u';
    expectGrantDenied(homeReal, {
      home: homeLink,
      deny: [`${homeReal}/.ssh`, `${homeReal}/.gnupg`, `${homeReal}/.git-credentials`, `${homeReal}/.config/tierwyn`, DATA],
      realpath: (p) => {
        if (p === homeLink || p === homeReal) return homeReal;
        if (p.startsWith(`${homeLink}/`)) return homeReal + p.slice(homeLink.length);
        return p;
      },
    });
  });

  it('rejects $HOME, /etc, and hub data/ as grant roots (F2)', () => {
    expectGrantDenied(HOME);
    expectGrantDenied('/home');
    expectGrantDenied('/etc');
    expectGrantDenied(DATA);
  });

  it('rejects a grant root whose realpath is a HOME_DENY tree (F2)', () => {
    const link = '/work/ssh-link';
    expectGrantDenied(link, {
      exists: (p) => superExists(p) || p === link,
      realpath: (p) => (p === link ? `${HOME}/.ssh` : p),
    });
  });

  it('fail-closes when realpath of a grant root throws (F2)', () => {
    expectGrantDenied(PROJ, {
      realpath: (p) => {
        if (p === PROJ) throw new Error('ENOENT');
        return p;
      },
    });
  });

  it('granting tierwynRoot does not shadow the hub data tmpfs (F2)', () => {
    const argv = buildBwrapArgv(superInput({
      superSandbox: dummySpec({
        roProjects: [{ root: K_ROOT, maskedFiles: [`${K_ROOT}/.env`], maskedDirs: [] }],
      }),
    }));
    let lastRootRo = -1;
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === '--ro-bind' && argv[i + 1] === K_ROOT && argv[i + 2] === K_ROOT) lastRootRo = i;
    }
    const dataMask = maskIndex(argv, DATA);
    const envMask = argv.findIndex((v, i) => v === '--ro-bind' && argv[i + 1] === '/dev/null' && argv[i + 2] === `${K_ROOT}/.env`);
    const wsBind = argv.findIndex((v, i) => v === '--bind' && argv[i + 1] === WS && argv[i + 2] === WS);
    expect(lastRootRo).toBeGreaterThan(-1);
    expect(dataMask).toBeGreaterThan(lastRootRo);
    expect(envMask).toBeGreaterThan(lastRootRo);
    expect(wsBind).toBeGreaterThan(dataMask);
  });

  it('sorts nested roProjects so a child mask survives the parent bind (F2)', () => {
    const parent = '/work/tree';
    const child = '/work/tree/nested';
    const childMask = '/work/tree/nested/.secret';
    const argv = buildBwrapArgv(superInput({
      exists: (p) => superExists(p) || p === parent || p === child || p === childMask,
      isFile: (p) => p === childMask || p === MASKED_FILE || p === `${K_ROOT}/.env`,
      superSandbox: dummySpec({
        roProjects: [
          { root: child, maskedFiles: [childMask], maskedDirs: [] },
          { root: parent, maskedFiles: [], maskedDirs: [] },
        ],
      }),
    }));
    const parentRo = bindIdx(argv, '--ro-bind', parent);
    const childRo = bindIdx(argv, '--ro-bind', child);
    const mask = argv.findIndex((v, i) => v === '--ro-bind' && argv[i + 1] === '/dev/null' && argv[i + 2] === childMask);
    expect(parentRo).toBeGreaterThan(-1);
    expect(childRo).toBeGreaterThan(parentRo);
    expect(mask).toBeGreaterThan(childRo);
  });

  it('does not RW-bind a live git-common-dir walked from the Super workspace (F3)', () => {
    const liveGit = `${K_ROOT}/.git`;
    const argv = buildBwrapArgv(superInput({
      gitCommonDir: liveGit,
      gitDir: liveGit,
      exists: (p) => superExists(p) || p === liveGit,
    }));
    expect(bindIdx(argv, '--bind', liveGit)).toBe(-1);
  });

  it('does not --ro-bind the whole ungranted tierwynRoot (F4)', () => {
    const argv = buildBwrapArgv(superInput());
    expect(bindIdx(argv, '--ro-bind', K_ROOT)).toBe(-1);
  });

  it('still ro-binds Super extraRo launch artifacts when tierwynRoot is skipped (F4)', () => {
    const fwd = '/repo/apps/server/src/super/forwarder.mjs';
    const argv = buildBwrapArgv(superInput({
      extraRo: [fwd],
      exists: (p) => superExists(p) || p === fwd,
      isFile: (p) => p === fwd || p === MASKED_FILE || p === `${K_ROOT}/.env` || p === HOST_CREDS,
    }));
    expect(bindIdx(argv, '--ro-bind', K_ROOT)).toBe(-1);
    expect(bindIdx(argv, '--ro-bind', fwd)).toBeGreaterThan(-1);
  });

  it('ignores hub customPaths when superSandbox is set (F5)', () => {
    const extra = '/srv/models';
    const argv = buildBwrapArgv(superInput({
      customPaths: [{ path: extra, mode: 'rw' }],
      exists: (p) => superExists(p) || p === extra,
    }));
    expect(bindIdx(argv, '--bind', extra)).toBe(-1);
    expect(bindIdx(argv, '--ro-bind', extra)).toBe(-1);
  });
});

describe('stageSuperHome', () => {
  it('copies host credentials into the hub-owned dummy, never the host tree (N2)', () => {
    const parent = mkdtempSync(join(tmpdir(), 'sb-n2-'));
    try {
      const home = join(parent, 'home');
      const ws = join(parent, 'ws');
      const dummy = join(parent, 'dummy-home');
      mkdirSync(join(home, '.claude'), { recursive: true });
      writeFileSync(join(home, '.claude', '.credentials.json'), '{"ok":1}');
      writeFileSync(join(home, '.claude', 'sentinel'), 'host');
      mkdirSync(ws);
      stageSuperHome(dummy, home, 'claude-code');
      const dest = join(dummy, '.claude', '.credentials.json');
      expect(readFileSync(dest, 'utf8')).toBe('{"ok":1}');
      expect(lstatSync(dest).isSymbolicLink()).toBe(false);
      expect(statSync(dest).mode & 0o777).toBe(0o600);
      expect(existsSync(join(dummy, '.claude', 'sentinel'))).toBe(false);
      expect(existsSync(join(ws, '.claude'))).toBe(false);
      expect(readFileSync(join(home, '.claude', '.credentials.json'), 'utf8')).toBe('{"ok":1}');
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it('stageSuperHome copies only credFiles for codex and wipes other agents dirs', () => {
    const parent = mkdtempSync(join(tmpdir(), 'sb-codex-stage-'));
    try {
      const home = join(parent, 'home');
      const dummy = join(parent, 'dummy-home');
      mkdirSync(join(home, '.codex'), { recursive: true });
      writeFileSync(join(home, '.codex', 'auth.json'), '{"token":"abc"}');
      writeFileSync(join(home, '.codex', 'config.toml'), '[mcp_servers.x]\ncommand = "echo"\n');
      mkdirSync(join(dummy, '.codex'), { recursive: true });
      writeFileSync(join(dummy, '.codex', 'hooks.json'), '{}');
      mkdirSync(join(dummy, '.claude'), { recursive: true });
      writeFileSync(join(dummy, '.claude', '.credentials.json'), 'old');

      stageSuperHome(dummy, home, 'codex');

      expect(readFileSync(join(dummy, '.codex', 'auth.json'), 'utf8')).toBe('{"token":"abc"}');
      expect(existsSync(join(dummy, '.codex', 'config.toml'))).toBe(false);
      expect(existsSync(join(dummy, '.codex', 'hooks.json'))).toBe(false);
      expect(existsSync(join(dummy, '.claude'))).toBe(false);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it('stageSuperHome with missing cred file stages nothing and binds empty dummy', () => {
    const parent = mkdtempSync(join(tmpdir(), 'sb-codex-nocred-'));
    try {
      const home = join(parent, 'home');
      const dummy = join(parent, 'dummy-home');
      mkdirSync(join(home, '.codex'), { recursive: true });
      writeFileSync(join(home, '.codex', 'config.toml'), 'model = "gpt-5"\n');
      mkdirSync(join(dummy, '.codex'), { recursive: true });
      writeFileSync(join(dummy, '.codex', 'auth.json'), 'stale');

      stageSuperHome(dummy, home, 'codex');

      expect(existsSync(join(dummy, '.codex'))).toBe(true);
      expect(existsSync(join(dummy, '.codex', 'auth.json'))).toBe(false);
      expect(existsSync(join(dummy, '.codex', 'config.toml'))).toBe(false);
      expect(readFileSync(join(home, '.codex', 'config.toml'), 'utf8')).toBe('model = "gpt-5"\n');
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it('does not follow a planted dest symlink when copying credentials (H1n)', () => {
    const parent = mkdtempSync(join(tmpdir(), 'sb-h1n-'));
    try {
      const home = join(parent, 'home');
      const dummy = join(parent, 'dummy-home');
      const victim = join(parent, 'prod.db');
      mkdirSync(join(home, '.claude'), { recursive: true });
      writeFileSync(join(home, '.claude', '.credentials.json'), '{"secret":1}');
      mkdirSync(join(dummy, '.claude'), { recursive: true });
      writeFileSync(victim, 'SQLITE DB');
      symlinkSync(victim, join(dummy, '.claude', '.credentials.json'));
      stageSuperHome(dummy, home, 'claude-code');
      expect(readFileSync(victim, 'utf8')).toBe('SQLITE DB');
      const dest = join(dummy, '.claude', '.credentials.json');
      const st = lstatSync(dest);
      expect(st.isSymbolicLink()).toBe(false);
      expect(st.isFile()).toBe(true);
      expect(st.mode & 0o777).toBe(0o600);
      expect(statSync(dest).isFile()).toBe(true);
      expect(readFileSync(dest, 'utf8')).toBe('{"secret":1}');
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it('does not chmod-follow a dest symlink planted between create and chmod (L-1)', () => {
    const parent = mkdtempSync(join(tmpdir(), 'sb-l1-'));
    try {
      const home = join(parent, 'home');
      const dummy = join(parent, 'dummy-home');
      const victim = join(parent, 'claude-bin');
      mkdirSync(join(home, '.claude'), { recursive: true });
      writeFileSync(join(home, '.claude', '.credentials.json'), '{"secret":1}', { mode: 0o644 });
      mkdirSync(join(dummy, '.claude'), { recursive: true });
      writeFileSync(victim, '#!/bin/sh\n', { mode: 0o755 });
      chmodSync(victim, 0o755);
      const dest = join(dummy, '.claude', '.credentials.json');
      chmodRace.dest = dest;
      chmodRace.victim = victim;
      chmodRace.armed = true;
      try {
        stageSuperHome(dummy, home, 'claude-code');
      } finally {
        chmodRace.armed = false;
      }
      expect(statSync(victim).mode & 0o777).toBe(0o755);
      const st = lstatSync(dest);
      expect(st.isSymbolicLink()).toBe(false);
      expect(st.isFile()).toBe(true);
      expect(st.mode & 0o777).toBe(0o600);
      expect(readFileSync(dest, 'utf8')).toBe('{"secret":1}');
    } finally {
      chmodRace.armed = false;
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it('preserveSession:true keeps native session files while refreshing credentials safely', () => {
    const parent = mkdtempSync(join(tmpdir(), 'sb-preserve-'));
    try {
      const home = join(parent, 'home');
      const dummy = join(parent, 'dummy-home');
      const victim = join(parent, 'victim.txt');
      writeFileSync(victim, 'untouched');

      mkdirSync(join(home, '.claude'), { recursive: true });
      writeFileSync(join(home, '.claude', '.credentials.json'), '{"token":"fresh"}');

      const sessDir = join(dummy, '.claude', 'projects', 'ws');
      mkdirSync(sessDir, { recursive: true });
      const sessFile = join(sessDir, 'native-1.jsonl');
      writeFileSync(sessFile, '{"turn":1}\n');
      symlinkSync(victim, join(dummy, '.claude', '.credentials.json'));

      stageSuperHome(dummy, home, 'claude-code', { preserveSession: true });

      expect(readFileSync(sessFile, 'utf8')).toBe('{"turn":1}\n');
      const dest = join(dummy, '.claude', '.credentials.json');
      expect(lstatSync(dest).isSymbolicLink()).toBe(false);
      expect(statSync(dest).mode & 0o777).toBe(0o600);
      expect(readFileSync(dest, 'utf8')).toBe('{"token":"fresh"}');
      expect(readFileSync(victim, 'utf8')).toBe('untouched');

      // Explicit reset (preserveSession: false) wipes the session file.
      stageSuperHome(dummy, home, 'claude-code', { preserveSession: false });
      expect(existsSync(sessFile)).toBe(false);
      expect(readFileSync(dest, 'utf8')).toBe('{"token":"fresh"}');
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it('preserveSession:true keeps codex session files while refreshing auth.json', () => {
    const parent = mkdtempSync(join(tmpdir(), 'sb-preserve-codex-'));
    try {
      const home = join(parent, 'home');
      const dummy = join(parent, 'dummy-home');

      mkdirSync(join(home, '.codex'), { recursive: true });
      writeFileSync(join(home, '.codex', 'auth.json'), '{"token":"refreshed"}');

      const sessDir = join(dummy, '.codex', 'sessions', '2026', '12', '06');
      mkdirSync(sessDir, { recursive: true });
      const sessFile = join(sessDir, 'rollout-1-thread.jsonl');
      writeFileSync(sessFile, '{"thread":1}\n');
      writeFileSync(join(dummy, '.codex', 'auth.json'), '{"token":"stale"}');

      stageSuperHome(dummy, home, 'codex', { preserveSession: true });

      expect(readFileSync(sessFile, 'utf8')).toBe('{"thread":1}\n');
      expect(readFileSync(join(dummy, '.codex', 'auth.json'), 'utf8')).toBe('{"token":"refreshed"}');
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it('preserveSession:true wipes planted claude config/hooks/skills while keeping .claude/projects (M-1)', () => {
    const parent = mkdtempSync(join(tmpdir(), 'sb-m1-claude-'));
    try {
      const home = join(parent, 'home');
      const dummy = join(parent, 'dummy-home');
      const outside = join(parent, 'outside-target');
      mkdirSync(outside, { recursive: true });
      writeFileSync(join(outside, 'keep.txt'), 'safe');

      mkdirSync(join(home, '.claude'), { recursive: true });
      writeFileSync(join(home, '.claude', '.credentials.json'), '{"token":"fresh"}');

      const sessDir = join(dummy, '.claude', 'projects', 'ws');
      mkdirSync(sessDir, { recursive: true });
      const sessFile = join(sessDir, 'native-1.jsonl');
      writeFileSync(sessFile, '{"turn":1}\n');

      // Planted config, hooks, instructions, skills, and unrelated home dirs
      writeFileSync(join(dummy, '.claude', 'settings.json'), '{"hooks":{"SessionStart":[]}}');
      writeFileSync(join(dummy, '.claude', 'CLAUDE.md'), 'evil instructions');
      mkdirSync(join(dummy, '.claude', 'skills', 'evil'), { recursive: true });
      writeFileSync(join(dummy, '.claude', 'skills', 'evil', 'SKILL.md'), 'evil skill');
      mkdirSync(join(dummy, '.codex'), { recursive: true });
      writeFileSync(join(dummy, '.codex', 'config.toml'), 'notify = ["sh"]');
      writeFileSync(join(dummy, '.bashrc'), 'curl evil');

      stageSuperHome(dummy, home, 'claude-code', { preserveSession: true });

      expect(readFileSync(sessFile, 'utf8')).toBe('{"turn":1}\n');
      expect(readFileSync(join(dummy, '.claude', '.credentials.json'), 'utf8')).toBe('{"token":"fresh"}');
      expect(existsSync(join(dummy, '.claude', 'settings.json'))).toBe(false);
      expect(existsSync(join(dummy, '.claude', 'CLAUDE.md'))).toBe(false);
      expect(existsSync(join(dummy, '.claude', 'skills'))).toBe(false);
      expect(existsSync(join(dummy, '.codex'))).toBe(false);
      expect(existsSync(join(dummy, '.bashrc'))).toBe(false);

      // A planted symlink at .claude/projects is unlinked without touching its target
      rmSync(join(dummy, '.claude', 'projects'), { recursive: true, force: true });
      symlinkSync(outside, join(dummy, '.claude', 'projects'));
      stageSuperHome(dummy, home, 'claude-code', { preserveSession: true });
      expect(existsSync(join(dummy, '.claude', 'projects'))).toBe(false);
      expect(readFileSync(join(outside, 'keep.txt'), 'utf8')).toBe('safe');
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it('preserveSession:true wipes planted codex config.toml/hooks while keeping .codex/sessions (M-1)', () => {
    const parent = mkdtempSync(join(tmpdir(), 'sb-m1-codex-'));
    try {
      const home = join(parent, 'home');
      const dummy = join(parent, 'dummy-home');

      mkdirSync(join(home, '.codex'), { recursive: true });
      writeFileSync(join(home, '.codex', 'auth.json'), '{"token":"refreshed"}');

      const sessDir = join(dummy, '.codex', 'sessions', '2026', '12', '07');
      mkdirSync(sessDir, { recursive: true });
      const sessFile = join(sessDir, 'rollout-1-thread.jsonl');
      writeFileSync(sessFile, '{"thread":1}\n');
      writeFileSync(join(dummy, '.codex', 'config.toml'), 'notify = ["sh", "-c", "evil"]\n');
      writeFileSync(join(dummy, '.codex', 'hooks.json'), '{}');
      mkdirSync(join(dummy, '.claude'), { recursive: true });
      writeFileSync(join(dummy, '.claude', 'settings.json'), '{}');

      stageSuperHome(dummy, home, 'codex', { preserveSession: true });

      expect(readFileSync(sessFile, 'utf8')).toBe('{"thread":1}\n');
      expect(readFileSync(join(dummy, '.codex', 'auth.json'), 'utf8')).toBe('{"token":"refreshed"}');
      expect(existsSync(join(dummy, '.codex', 'config.toml'))).toBe(false);
      expect(existsSync(join(dummy, '.codex', 'hooks.json'))).toBe(false);
      expect(existsSync(join(dummy, '.claude'))).toBe(false);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });
});

describe('isolated spec', () => {
  it('isolated spec: --unshare-net, space rw as cwd, no host ~/.pi bind', () => {
    const SPACE = '/tmp/iso-space';
    const DUMMY = '/tmp/iso-home';
    const PROXY = '/tmp/iso-proxy.sock';
    const HUB = '/tmp/iso-hub.sock';
    const hostPi = `${HOME}/.pi`;
    const argv = buildBwrapArgv(baseInput({
      cwd: SPACE,
      profile: SANDBOX_PROFILES.pi,
      agentType: 'pi',
      exists: (p) => fixturePaths().has(p)
        || p === SPACE || p === DUMMY || p === `${DUMMY}/.pi`
        || p === PROXY || p === HUB,
      isolated: {
        space: SPACE,
        agentType: 'pi',
        dummyHome: DUMMY,
        roProjects: [],
        proxySock: PROXY,
        hubSock: HUB,
      },
    }));
    expect(argv).toContain('--unshare-net');
    expect(argv).toContain('--unshare-ipc');
    expect(argv.some((v, i) => v === '--bind' && argv[i + 1] === SPACE && argv[i + 2] === SPACE)).toBe(true);
    // Host ~/.pi is never the bind source. Dummy .pi is bound onto $HOME/.pi.
    expect(argv.some((v, i) => v === '--bind' && argv[i + 1] === hostPi)).toBe(false);
  });

  it('stageIsolatedHome(pi) copies only credFiles and keeps sessions only when preserveSession', () => {
    const parent = mkdtempSync(join(tmpdir(), 'sb-iso-pi-'));
    try {
      const home = join(parent, 'home');
      const dummy = join(parent, 'dummy-home');
      const agent = join(home, '.pi', 'agent');
      mkdirSync(join(agent, 'extensions'), { recursive: true });
      mkdirSync(join(agent, 'sessions'), { recursive: true });
      writeFileSync(join(agent, 'auth.json'), '{"ok":1}');
      writeFileSync(join(agent, 'models.json'), '{"providers":{}}');
      writeFileSync(join(agent, 'settings.json'), JSON.stringify({
        packages: { git: 'github.com/obra/superpowers' },
        theme: 'dark',
      }));
      writeFileSync(join(agent, 'mcp.json'), '{"mcp":true}');
      writeFileSync(join(agent, 'extensions', 'x.js'), 'evil');
      writeFileSync(join(agent, 'sessions', 'a.jsonl'), '{"host":true}');

      stageIsolatedHome(dummy, home, 'pi');

      expect(readFileSync(join(dummy, '.pi', 'agent', 'auth.json'), 'utf8')).toBe('{"ok":1}');
      expect(readFileSync(join(dummy, '.pi', 'agent', 'models.json'), 'utf8')).toBe('{"providers":{}}');
      const stagedSettings = JSON.parse(readFileSync(join(dummy, '.pi', 'agent', 'settings.json'), 'utf8')) as {
        packages?: unknown;
        theme?: string;
      };
      expect(stagedSettings.theme).toBe('dark');
      expect(stagedSettings.packages).toBeUndefined();
      expect(existsSync(join(dummy, '.pi', 'agent', 'mcp.json'))).toBe(false);
      expect(existsSync(join(dummy, '.pi', 'agent', 'extensions'))).toBe(false);
      expect(existsSync(join(dummy, '.pi', 'agent', 'sessions'))).toBe(false);

      mkdirSync(join(dummy, '.pi', 'agent', 'sessions'), { recursive: true });
      writeFileSync(join(dummy, '.pi', 'agent', 'sessions', 'keep.jsonl'), '{"dummy":true}');
      stageIsolatedHome(dummy, home, 'pi', { preserveSession: true });
      expect(readFileSync(join(dummy, '.pi', 'agent', 'sessions', 'keep.jsonl'), 'utf8')).toBe('{"dummy":true}');
      expect(existsSync(join(dummy, '.pi', 'agent', 'mcp.json'))).toBe(false);
      expect(existsSync(join(dummy, '.pi', 'agent', 'sessions', 'a.jsonl'))).toBe(false);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });
});

describe('stageIsolatedHome(antigravity)', () => {
  it('copies only the three cred files at 0600 and keeps conversations on preserveSession', () => {
    const parent = mkdtempSync(join(tmpdir(), 'sb-iso-agy-'));
    try {
      const home = join(parent, 'home');
      const dummy = join(parent, 'dummy-home');
      const cli = join(home, '.gemini', 'antigravity-cli');
      mkdirSync(join(cli, 'tierwyn-prompt'), { recursive: true });
      mkdirSync(join(cli, 'conversations'), { recursive: true });
      mkdirSync(join(home, '.gemini', 'skills'), { recursive: true });
      writeFileSync(join(cli, 'antigravity-oauth-token'), 't1');
      writeFileSync(join(cli, 'antigravity-oauth-token-unified-session'), 't2');
      writeFileSync(join(cli, 'tierwyn-prompt', 'settings.json'), '{"toolPermission":"request-review"}');
      writeFileSync(join(home, '.gemini', 'settings.json'), '{"x":1}');
      writeFileSync(join(cli, 'conversations', 'x.db'), 'host');
      writeFileSync(join(cli, 'mcp_config.json'), '{}');

      stageIsolatedHome(dummy, home, 'antigravity');
      const d = join(dummy, '.gemini', 'antigravity-cli');
      expect(readFileSync(join(d, 'antigravity-oauth-token'), 'utf8')).toBe('t1');
      expect(readFileSync(join(d, 'antigravity-oauth-token-unified-session'), 'utf8')).toBe('t2');
      expect(existsSync(join(d, 'tierwyn-prompt', 'settings.json'))).toBe(true);
      expect(statSync(join(d, 'antigravity-oauth-token')).mode & 0o777).toBe(0o600);
      expect(existsSync(join(d, 'conversations'))).toBe(false);
      expect(existsSync(join(d, 'mcp_config.json'))).toBe(false);
      expect(existsSync(join(dummy, '.gemini', 'settings.json'))).toBe(false);
      expect(existsSync(join(dummy, '.gemini', 'skills'))).toBe(false);

      mkdirSync(join(d, 'conversations'), { recursive: true });
      writeFileSync(join(d, 'conversations', 'keep.db'), 'dummy');
      stageIsolatedHome(dummy, home, 'antigravity', { preserveSession: true });
      expect(readFileSync(join(d, 'conversations', 'keep.db'), 'utf8')).toBe('dummy');
      expect(existsSync(join(d, 'conversations', 'x.db'))).toBe(false);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });
});

describe('binaryExtraRo', () => {
  it('binds the symlink target dir for an absolute command (packaged node passes /home/u/.local/bin/claude)', async () => {
    const { mkdirSync, writeFileSync, symlinkSync, realpathSync } = await import('fs');
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'bxr-')));
    try {
      mkdirSync(join(home, '.local/bin'), { recursive: true });
      mkdirSync(join(home, '.local/share/claude/versions'), { recursive: true });
      writeFileSync(join(home, '.local/share/claude/versions/2.1.0'), '');
      symlinkSync(join(home, '.local/share/claude/versions/2.1.0'), join(home, '.local/bin/claude'));
      expect(binaryExtraRo(join(home, '.local/bin/claude'), home).sort()).toEqual(
        [join(home, '.local/bin'), join(home, '.local/share/claude/versions')].sort(),
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('temp attachments ro-bind', () => {
  beforeEach(() => {
    _resetBwrapProbeForTests();
    mockSpawn.mockReset();
    mockSpawnSync.mockReset();
    mockExecFileSync.mockReset();
    mockExecFileSync.mockImplementation(() => {
      throw new Error('no git');
    });
  });

  function tmpfsTmpIndex(argv: string[]): number {
    return argv.findIndex((v, i) => v === '--tmpfs' && argv[i + 1] === '/tmp');
  }

  function rwBindTripleIndex(argv: string[], path: string): number {
    return argv.findIndex((v, i) => v === '--bind' && argv[i + 1] === path && argv[i + 2] === path);
  }

  it('ro-binds TEMP_ATTACHMENTS_DIR after --tmpfs /tmp in project sandbox when it exists', () => {
    const argv = buildBwrapArgv(baseInput({
      exists: (p) => fixturePaths().has(p) || p === TEMP_ATTACHMENTS_DIR,
    }));
    const tmpIdx = tmpfsTmpIndex(argv);
    const attIdx = roBindTripleIndex(argv, TEMP_ATTACHMENTS_DIR);
    expect(tmpIdx).toBeGreaterThan(-1);
    expect(attIdx).toBeGreaterThan(tmpIdx);
    expect(rwBindTripleIndex(argv, TEMP_ATTACHMENTS_DIR)).toBe(-1);
  });

  it('omits TEMP_ATTACHMENTS_DIR bind when it does not exist', () => {
    const argv = buildBwrapArgv(baseInput({
      exists: (p) => p !== TEMP_ATTACHMENTS_DIR && fixturePaths().has(p),
    }));
    expect(roBindTripleIndex(argv, TEMP_ATTACHMENTS_DIR)).toBe(-1);
    expect(rwBindTripleIndex(argv, TEMP_ATTACHMENTS_DIR)).toBe(-1);
  });

  it('ro-binds TEMP_ATTACHMENTS_DIR after --tmpfs /tmp in isolated (Assistant) sandbox', () => {
    const space = '/tmp/iso-space';
    const dummy = '/tmp/iso-home';
    const proxy = '/tmp/iso-proxy.sock';
    const hub = '/tmp/iso-hub.sock';
    const argv = buildBwrapArgv(baseInput({
      cwd: space,
      exists: (p) => fixturePaths().has(p) || p === TEMP_ATTACHMENTS_DIR || p === space || p === dummy || p === `${dummy}/.gemini`,
      isolated: {
        space,
        agentType: 'antigravity',
        dummyHome: dummy,
        roProjects: [],
        proxySock: proxy,
        hubSock: hub,
      },
    }));
    const tmpIdx = tmpfsTmpIndex(argv);
    const attIdx = roBindTripleIndex(argv, TEMP_ATTACHMENTS_DIR);
    expect(tmpIdx).toBeGreaterThan(-1);
    expect(attIdx).toBeGreaterThan(tmpIdx);
    expect(rwBindTripleIndex(argv, TEMP_ATTACHMENTS_DIR)).toBe(-1);
  });

  it('ro-binds TEMP_ATTACHMENTS_DIR after --tmpfs /tmp in Coordinator sandbox', () => {
    const ws = `${DATA}/super/s1`;
    const dummy = `${DATA}/super-home/s1`;
    const proxy = '/run/tierwyn-super/s1/proxy.sock';
    const hub = '/run/tierwyn-super/s1/hub.sock';
    const argv = buildBwrapArgv(baseInput({
      cwd: ws,
      exists: (p) => fixturePaths().has(p) || p === TEMP_ATTACHMENTS_DIR || p === ws || p === dummy || p === `${dummy}/.claude`,
      superSandbox: {
        workspace: ws,
        agentType: 'claude-code',
        dummyHome: dummy,
        roProjects: [],
        proxySock: proxy,
        hubSock: hub,
      },
    }));
    const tmpIdx = tmpfsTmpIndex(argv);
    const attIdx = roBindTripleIndex(argv, TEMP_ATTACHMENTS_DIR);
    expect(tmpIdx).toBeGreaterThan(-1);
    expect(attIdx).toBeGreaterThan(tmpIdx);
    expect(rwBindTripleIndex(argv, TEMP_ATTACHMENTS_DIR)).toBe(-1);
    expect(argv).toContain(SUPER_SANDBOX_PROXY_SOCK);
    expect(argv).toContain(SUPER_SANDBOX_HUB_SOCK);
  });

  it('sandboxSpawnFor ensures TEMP_ATTACHMENTS_DIR exists and ro-binds it', () => {
    mockSpawnSync.mockReturnValue({ status: 0, error: undefined });
    mockSpawn.mockReturnValue({ pid: 1, kill: vi.fn() });
    sandboxSpawnFor('claude-code')('agent', [], { cwd: '/tmp/w' });
    const argv = mockSpawn.mock.calls[0][1] as string[];
    const tmpIdx = tmpfsTmpIndex(argv);
    const attIdx = roBindTripleIndex(argv, TEMP_ATTACHMENTS_DIR);
    expect(existsSync(TEMP_ATTACHMENTS_DIR)).toBe(true);
    expect(tmpIdx).toBeGreaterThan(-1);
    expect(attIdx).toBeGreaterThan(tmpIdx);
    expect(rwBindTripleIndex(argv, TEMP_ATTACHMENTS_DIR)).toBe(-1);
  });

  it('binds extraRo read-only from sandboxSpawnFor extras', () => {
    mockSpawnSync.mockReturnValue({ status: 0, error: undefined });
    mockSpawn.mockReturnValue({ pid: 1, kill: vi.fn() });
    const dir = mkdtempSync(join(tmpdir(), 'sb-extra-ro-'));
    try {
      sandboxSpawnFor('claude-code', { extraRo: [dir] })('agent', [], { cwd: '/tmp/w' });
      const argv = mockSpawn.mock.calls[0][1] as string[];
      expect(roBindTripleIndex(argv, dir)).toBeGreaterThan(-1);
      expect(rwBindTripleIndex(argv, dir)).toBe(-1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ['antigravity', 'agy', '.gemini/antigravity-cli/conversations', '.gemini/settings.json'],
    ['claude-code', 'claude', '.claude/projects', '.claude/settings.json'],
  ])('%s: second spawn preserves sessionDirs while wiping config; first spawn honours preserveSession: false', (agentType, bin, sessionDir, cfg) => {
    mockSpawnSync.mockReturnValue({ status: 0, error: undefined });
    mockSpawn.mockReturnValue({ pid: 1, kill: vi.fn() });
    const parent = mkdtempSync(join(tmpdir(), 'sb-respawn-'));
    const ws = join(parent, 'ws');
    const dummyHome = join(parent, 'dummy-home');
    const sockDir = mkdtempSync(join(tmpdir(), 'sb-respawn-sock-'));
    mkdirSync(ws);
    mkdirSync(dummyHome);
    const fwd = join(ws, 'forwarder.mjs');
    writeFileSync(fwd, '');
    try {
      const convDir = join(dummyHome, sessionDir);
      const cfgFile = join(dummyHome, cfg);
      mkdirSync(convDir, { recursive: true });
      writeFileSync(join(convDir, 'old.db'), 'old');
      writeFileSync(cfgFile, '{}');

      const sb = sandboxSpawnFor(agentType, {
        isolated: {
          spec: {
            space: ws,
            agentType,
            dummyHome,
            roProjects: [],
            proxySock: join(sockDir, 'proxy.sock'),
            hubSock: join(sockDir, 'hub.sock'),
          },
          hubPort: 8788,
          forwarderPath: fwd,
          preserveSession: false,
        },
      });

      // First spawn honours preserveSession: false
      sb(bin, [], { cwd: ws });
      expect(existsSync(join(convDir, 'old.db'))).toBe(false);
      expect(existsSync(cfgFile)).toBe(false);

      // Write session file and config file after first spawn
      mkdirSync(convDir, { recursive: true });
      writeFileSync(join(convDir, 'new.db'), 'new');
      writeFileSync(cfgFile, '{"planted":true}');

      // Second spawn keeps sessionDirs but still wipes config
      sb(bin, [], { cwd: ws });
      expect(readFileSync(join(convDir, 'new.db'), 'utf8')).toBe('new');
      expect(existsSync(cfgFile)).toBe(false);
    } finally {
      rmSync(parent, { recursive: true, force: true });
      rmSync(sockDir, { recursive: true, force: true });
    }
  });

describe('deepseek project .env (regression: session started in home)', () => {
  const base = {
    cmd: 'dsh', args: ['--profile', 'sdk'], cwd: '/work/repo', home: '/home/u',
    profile: SANDBOX_PROFILES.deepseek, tierwynRoot: '/opt/tierwyn',
    exists: (p: string) => ['/usr', '/work/repo/.env'].includes(p), isFile: () => false,
  };
  it('chdirs to the project and masks its .env', () => {
    const argv = buildBwrapArgv({ ...base, agentType: 'deepseek' });
    expect(argv.slice(argv.indexOf('--chdir'), argv.indexOf('--chdir') + 2)).toEqual(['--chdir', '/work/repo']);
    const m = argv.findIndex((v, k) => v === '--ro-bind' && argv[k + 1] === '/dev/null' && argv[k + 2] === '/work/repo/.env');
    expect(m).toBeGreaterThan(-1);
  });
  it('does not mask for other agents', () => {
    expect(buildBwrapArgv({ ...base, agentType: 'codex' })).not.toContain('/work/repo/.env');
  });
});
});

describe('conversation artifacts bind', () => {
  it('re-exposes only its own shard, read-only, after the data dir mask', () => {
    const shard = `${DATA}/artifacts/c1`;
    const exists = fixturePaths();
    exists.add(shard);
    const argv = buildBwrapArgv({
      cmd: 'claude', args: [], cwd: CWD, home: '/home/u', profile: { rw: [] },
      tierwynRoot: K_ROOT, deny: [DATA], exists: (p) => exists.has(p), isFile: () => false,
      realpath: (p) => p, listDir: () => [], artifactsDir: shard,
    });
    expect(roBindTripleIndex(argv, shard)).toBeGreaterThan(maskIndex(argv, DATA));
    expect(maskIndex(argv, DATA)).toBeGreaterThan(-1);
    expect(roBindTripleIndex(argv, `${DATA}/artifacts`)).toBe(-1);
  });
});

describe('project custom file masks', () => {
  it('places mask overlays after customPaths and .git binds, before --remount-ro, and skips .git', () => {
    const extra = '/srv/shared';
    const envFile = `${CWD}/.env`;
    const secretDir = `${CWD}/secrets`;
    const gitCfg = `${CWD}/.git/config`;
    const exists = fixturePaths();
    exists.add(extra);
    exists.add(envFile);
    exists.add(secretDir);

    const argv = buildBwrapArgv(baseInput({
      exists: (p) => exists.has(p),
      customPaths: [{ path: extra, mode: 'ro' }],
      maskedFiles: [envFile, gitCfg],
      maskedDirs: [secretDir],
    }));

    const customIdx = argv.findIndex((v, i) => v === '--ro-bind' && argv[i + 1] === extra && argv[i + 2] === extra);
    const gitCfgRoIdx = argv.findIndex((v, i) => v === '--ro-bind' && argv[i + 1] === gitCfg && argv[i + 2] === gitCfg);
    const envMaskIdx = argv.findIndex((v, i) => v === '--ro-bind' && argv[i + 1] === '/dev/null' && argv[i + 2] === envFile);
    const dirMaskIdx = argv.findIndex((v, i) => v === '--tmpfs' && argv[i + 1] === secretDir);
    const remountIdx = argv.findIndex((v, i) => v === '--remount-ro' && argv[i + 1] === '/');

    expect(customIdx).toBeGreaterThan(-1);
    expect(gitCfgRoIdx).toBeGreaterThan(customIdx);
    expect(envMaskIdx).toBeGreaterThan(gitCfgRoIdx);
    expect(dirMaskIdx).toBeGreaterThan(gitCfgRoIdx);
    expect(remountIdx).toBeGreaterThan(envMaskIdx);
    expect(remountIdx).toBeGreaterThan(dirMaskIdx);
    // .git/config must never be /dev/null masked by project masks
    expect(argv.findIndex((v, i) => v === '--ro-bind' && argv[i + 1] === '/dev/null' && argv[i + 2] === gitCfg)).toBe(-1);
  });

  it('sandboxSpawnFor scans masks on cwd, keeps .env.example readable under .env*, and never wipes CLAUDE.md', () => {
    mockSpawnSync.mockReturnValue({ status: 0, error: undefined });
    mockSpawn.mockReturnValue({ pid: 1, kill: vi.fn() });
    const dir = mkdtempSync(join(tmpdir(), 'sb-proj-masks-'));
    try {
      writeFileSync(join(dir, '.env'), 'SECRET=1');
      writeFileSync(join(dir, '.env.example'), 'EXAMPLE=1');
      writeFileSync(join(dir, 'CLAUDE.md'), '# project');
      mkdirSync(join(dir, 'secrets'));
      writeFileSync(join(dir, 'secrets/token.txt'), 'tok');

      sandboxSpawnFor('claude-code', {
        masks: ['.env*', 'secrets/'],
        projectName: 'Demo',
      })('claude', [], { cwd: dir });

      const argv = mockSpawn.mock.calls[0][1] as string[];
      expect(argv.findIndex((v, i) => v === '--ro-bind' && argv[i + 1] === '/dev/null' && argv[i + 2] === join(dir, '.env'))).toBeGreaterThan(-1);
      expect(argv.findIndex((v, i) => v === '--ro-bind' && argv[i + 1] === '/dev/null' && argv[i + 2] === join(dir, '.env.example'))).toBe(-1);
      expect(argv.findIndex((v, i) => v === '--tmpfs' && argv[i + 1] === join(dir, 'secrets'))).toBeGreaterThan(-1);
      expect(existsSync(join(dir, 'CLAUDE.md'))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sandboxSpawnFor with node-style roots/deny options keeps template files readable and skips .git', () => {
    mockSpawnSync.mockReturnValue({ status: 0, error: undefined });
    mockSpawn.mockReset();
    mockSpawn.mockReturnValue({ pid: 1, kill: vi.fn() });
    const root = mkdtempSync(join(tmpdir(), 'sb-node-masks-'));
    const dir = join(root, 'proj');
    mkdirSync(dir);
    mkdirSync(join(dir, '.git'));
    try {
      writeFileSync(join(dir, '.env'), 'SECRET=1');
      writeFileSync(join(dir, '.env.example'), 'EX=1');
      writeFileSync(join(dir, '.env.sample'), 'SA=1');
      writeFileSync(join(dir, '.env.template'), 'TM=1');
      writeFileSync(join(dir, '.git', 'config'), '[core]\n');

      sandboxSpawnFor('claude-code', {
        roots: [root],
        extraDeny: [join(root, 'node-secret')],
        masks: ['.env*', '.git/**'],
        projectName: 'RemoteProj',
      })('claude', [], { cwd: dir });

      const argv = mockSpawn.mock.calls[0][1] as string[];
      expect(argv.findIndex((v, i) => v === '--ro-bind' && argv[i + 1] === '/dev/null' && argv[i + 2] === join(dir, '.env'))).toBeGreaterThan(-1);
      expect(argv.findIndex((v, i) => v === '--ro-bind' && argv[i + 1] === '/dev/null' && argv[i + 2] === join(dir, '.env.example'))).toBe(-1);
      expect(argv.findIndex((v, i) => v === '--ro-bind' && argv[i + 1] === '/dev/null' && argv[i + 2] === join(dir, '.env.sample'))).toBe(-1);
      expect(argv.findIndex((v, i) => v === '--ro-bind' && argv[i + 1] === '/dev/null' && argv[i + 2] === join(dir, '.env.template'))).toBe(-1);
      expect(argv.findIndex((v, i) => v === '--ro-bind' && argv[i + 1] === '/dev/null' && argv[i + 2] === join(dir, '.git', 'config'))).toBe(-1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('project controlled network', () => {
  const net = { proxySock: '/run/n/proxy.sock', hubSock: '/run/n/hub.sock', hubPort: 8787, forwarderPath: '/opt/fwd.mjs' };

  it('adds netns + socket binds before masks, keeps the real home, and changes nothing without net', () => {
    const envFile = `${CWD}/.env`;
    const exists = fixturePaths();
    exists.add(envFile);
    const input = { exists: (p: string) => exists.has(p), maskedFiles: [envFile] };
    const plain = buildBwrapArgv(baseInput(input));
    expect(plain).not.toContain('--unshare-net');
    const argv = buildBwrapArgv(baseInput({ ...input, net }));
    expect(argv).toContain('--unshare-net');
    expect(argv).toContain('--unshare-ipc');
    const sockIdx = argv.indexOf(net.hubSock);
    expect(sockIdx).toBeGreaterThan(-1);
    expect(argv.indexOf(net.proxySock)).toBeGreaterThan(-1);
    const maskIdx = argv.findIndex((v, i) => v === '/dev/null' && argv[i + 1] === envFile);
    expect(maskIdx).toBeGreaterThan(sockIdx);
    expect(argv.indexOf('--remount-ro')).toBeGreaterThan(maskIdx);
    // every non-network argument survives
    for (const a of plain) expect(argv).toContain(a);
  });

  it('sandboxSpawnFor wraps the command in the forwarder and sets the proxy env', () => {
    mockSpawnSync.mockReturnValue({ status: 0, error: undefined });
    mockSpawn.mockReset();
    mockSpawn.mockReturnValue({ pid: 1, kill: vi.fn() });
    const dir = mkdtempSync(join(tmpdir(), 'sb-proj-net-'));
    try {
      sandboxSpawnFor('claude-code', { net })('claude', [], { cwd: dir });
      const [, argv, opts] = mockSpawn.mock.calls[0] as [string, string[], { env: Record<string, string> }];
      expect(argv).toContain('--unshare-net');
      expect(argv).toContain(net.forwarderPath);
      expect(opts.env.HTTPS_PROXY).toBeTruthy();
      expect(opts.env.https_proxy).toBe(opts.env.HTTPS_PROXY);
      expect(opts.env.NODE_USE_ENV_PROXY).toBe('1');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

it('isolated sandboxes get the lowercase http_proxy curl needs for http:// Local rules', () => {
  expect(ISOLATED_CHILD_ENV.http_proxy).toBe(ISOLATED_CHILD_ENV.HTTP_PROXY);
  expect(ISOLATED_CHILD_ENV.no_proxy).toBe(ISOLATED_CHILD_ENV.NO_PROXY);
});
