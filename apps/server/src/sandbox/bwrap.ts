import { spawn, spawnSync, type ChildProcess, type SpawnOptions } from 'child_process';
import { gitSync } from '../git/gitExec.js';
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, realpathSync, unlinkSync, writeFileSync } from 'fs';
import { basename, dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';
import os from 'os';
import { ISOLATED_ADAPTERS, type SandboxPath } from '@tierwyn/shared';
import type { SandboxProfile } from './profiles.js';
import { hasSandboxProfile, SANDBOX_PROFILES } from './profiles.js';
import { wipeSpaceConfig } from './wipeSpace.js';
import { checkCustomPath } from './customPaths.js';
import { dbPathFromEnv } from '../config/env.js';
import { escalateKill } from '../adapters/escalateKill.js';
import { applyAgyFileTokenEnv } from '../adapters/antigravity/fileToken.js';
import { TEMP_ATTACHMENTS_DIR } from '../imageHelper.js';
import { collectMaskedPaths } from '../super/masks.js';
import { SuperError } from '../super/errors.js';

export type SpawnLike = typeof spawn;

export const SUPER_SANDBOX_SOCK_DIR = '/tmp/.tierwyn-super';
export const SUPER_SANDBOX_PROXY_SOCK = `${SUPER_SANDBOX_SOCK_DIR}/proxy.sock`;
export const SUPER_SANDBOX_HUB_SOCK = `${SUPER_SANDBOX_SOCK_DIR}/hub.sock`;

export interface IsolatedBwrapSpec {
  /** Isolated space (rw cwd). Super callers may set `workspace` instead. */
  space?: string;
  /** Super alias for `space`. */
  workspace?: string;
  agentType: string;
  /** Hub-owned dummy `$HOME`; not under the space bind. */
  dummyHome: string;
  roProjects: { root: string; maskedFiles: string[]; maskedDirs: string[] }[];
  proxySock: string;
  hubSock: string;
}

export type SuperBwrapSpec = IsolatedBwrapSpec;

export interface IsolatedSandboxLaunch {
  spec: IsolatedBwrapSpec;
  hubPort: number;
  forwarderPath: string;
  /** When true (flowing native-resume turn), keep session files in `dummyHome` and only refresh credentials. */
  preserveSession?: boolean;
}

export type SuperSandboxLaunch = IsolatedSandboxLaunch;

function isolatedSpace(spec: IsolatedBwrapSpec): string {
  const v = spec.space ?? spec.workspace;
  if (!v) throw new SandboxError('sandbox_path_missing', 'isolated space');
  return v;
}

const PROXY_URL = 'http://127.0.0.1:3128';
const NO_PROXY = '127.0.0.1,localhost';
/** Both cases: curl ignores uppercase HTTP_PROXY, so http:// Local rules need the lowercase one. */
const PROXY_ENV = {
  HTTPS_PROXY: PROXY_URL,
  HTTP_PROXY: PROXY_URL,
  NO_PROXY,
  https_proxy: PROXY_URL,
  http_proxy: PROXY_URL,
  no_proxy: NO_PROXY,
};

/** Custom projects keep the real home, so Node needs telling too. */
const PROJECT_NET_ENV: Readonly<Record<string, string>> = {
  ...PROXY_ENV,
  NODE_USE_ENV_PROXY: '1',
};

/** Controlled network on the normal (non-isolated) sandbox: no netns egress, only these sockets. */
export interface SandboxNetLaunch {
  proxySock: string;
  hubSock: string;
  hubPort: number;
  forwarderPath: string;
}

export const SUPER_CHILD_ENV: Readonly<Record<string, string>> = {
  ...PROXY_ENV,
  DISABLE_TELEMETRY: '1',
  DISABLE_ERROR_REPORTING: '1',
  DISABLE_AUTOUPDATER: '1',
};

export const ISOLATED_CHILD_ENV = SUPER_CHILD_ENV;

export type SandboxErrorCode =
  | 'sandbox_unavailable'
  | 'sandbox_unsupported_agent'
  | 'sandbox_no_cwd'
  | 'sandbox_path_missing'
  | 'sandbox_path_denied'
  | 'sandbox_mask_limit';

export class SandboxError extends Error {
  name = 'SandboxError';
  constructor(
    public code: SandboxErrorCode,
    message?: string,
  ) {
    super(message ?? code);
  }
}

export interface BwrapInput {
  cmd: string;
  args: string[];
  cwd: string;
  home: string;
  profile: SandboxProfile;
  gitCommonDir?: string;
  gitDir?: string;
  tierwynRoot: string;
  exists: (p: string) => boolean;
  /** Absolute dirs/files never visible inside. Defaults to defaultDenyPaths(home). */
  deny?: string[];
  /** Absolute dirs whose regular files may be bound from argv even though they are under `deny`. */
  argvAllow?: string[];
  /** Injectable for tests: is p a regular file? */
  isFile?: (p: string) => boolean;
  /** Extra absolute ro binds (e.g. binary dir under home). */
  /** Bound read-only after the deny masks, so it survives the data dir tmpfs. */
  artifactsDir?: string;
  extraRo?: string[];
  /** Host ∪ project custom binds. Deny masks must run after these. */
  customPaths?: SandboxPath[];
  /** Node.json roots; rw custom paths must sit strictly inside one of these. */
  roots?: string[];
  /** Extra hard-deny trees merged into the deny list (node dir, key, storage). */
  extraDeny?: string[];
  /** Current agent type — used to skip that agent's own profile dirs in hard-deny. */
  agentType?: string;
  /** Injectable for tests: list directory entries under tierwynRoot for `.env*` deny. */
  listDir?: (dir: string) => string[];
  /** Injectable for tests (default realpathSync; on throw, skip the arg). */
  realpath?: (p: string) => string;
  /** Project-custom mask overlays inside cwd (non-isolated mode). */
  maskedFiles?: string[];
  maskedDirs?: string[];
  /** Isolated / Super bwrap shape: netns, ro grants, rw space, socket binds. */
  isolated?: IsolatedBwrapSpec;
  /** Super alias for `isolated`. */
  superSandbox?: IsolatedBwrapSpec;
  /** Controlled network for the normal shape; ignored when `isolated` is set. */
  net?: Pick<SandboxNetLaunch, 'proxySock' | 'hubSock'>;
}

export const HOME_DENY: readonly string[] = [
  '.config/tierwyn',
  '.ssh',
  '.git-credentials',
  '.gnupg',
];

export const HOME_TOOLCHAINS: readonly string[] = [
  '.nvm',
  '.local/bin',
  '.local/lib',
  '.npm-global',
  '.bun',
  '.volta',
  '.cargo/bin',
  '.deno',
  'go/bin',
  '.pyenv',
  '.local/share/pnpm',
  '.opencode/bin',
];

/** Host trees never auto-bound from argv, even when they resolve to a regular file. */
export const ARGV_NEVER_BIND = ['/proc', '/sys', '/dev', '/run', '/etc', '/boot', '/root', '/var/lib', '/var/run'] as const;

const SYSTEM_RO = [
  '/usr',
  '/etc',
  '/bin',
  '/sbin',
  '/lib',
  '/lib32',
  '/lib64',
  '/libx32',
  '/opt',
  '/sys',
  '/run/systemd/resolve',
] as const;

let bwrapProbeCache: boolean | undefined;
let bwrapNetProbeCache: boolean | undefined;

function hubDataDir(): string | undefined {
  const dbPath = dbPathFromEnv();
  if (dbPath === ':memory:') return undefined;
  return resolve(dirname(dbPath));
}

/** Hub operator secrets outside $HOME (masked under the `/etc` bind). */
export const SYSTEM_DENY: readonly string[] = ['/etc/tierwyn'];

export function defaultDenyPaths(home: string): string[] {
  const out: string[] = [];
  for (const rel of HOME_DENY) {
    out.push(resolve(home, rel));
  }
  const data = hubDataDir();
  if (data) out.push(data);
  for (const p of SYSTEM_DENY) out.push(p);
  return out;
}

/** `.env*` under the repo root except `.env.example` (masked under the tierwynRoot bind). */
export function tierwynEnvDenyPaths(
  tierwynRoot: string,
  exists: (p: string) => boolean,
  listEntries: (dir: string) => string[] = (d) => {
    try {
      return readdirSync(d);
    } catch {
      return [];
    }
  },
): string[] {
  if (!exists(tierwynRoot)) return [];
  return listEntries(tierwynRoot)
    .filter((name) => name.startsWith('.env') && name !== '.env.example')
    .map((name) => resolve(tierwynRoot, name))
    .filter((p) => exists(p));
}

function mergeDeny(
  home: string,
  tierwynRoot: string,
  exists: (p: string) => boolean,
  override?: string[],
  listDir?: (dir: string) => string[],
  extraDeny?: string[],
): string[] {
  const base = override ?? defaultDenyPaths(home);
  const extra = [
    ...SYSTEM_DENY,
    ...tierwynEnvDenyPaths(tierwynRoot, exists, listDir),
    ...(extraDeny ?? []),
  ];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of [...base, ...extra]) {
    const abs = normAbs(p);
    if (seen.has(abs)) continue;
    seen.add(abs);
    out.push(abs);
  }
  return out;
}

function defaultArgvAllow(home: string): string[] {
  const data = hubDataDir();
  if (!data) return [];
  return [join(data, 'attachments')];
}

function normAbs(p: string): string {
  return resolve(p);
}

function dedupeCustomPaths(paths: readonly SandboxPath[]): SandboxPath[] {
  const by = new Map<string, SandboxPath>();
  for (const p of paths) {
    const abs = normAbs(p.path);
    const existing = by.get(abs);
    if (!existing) {
      by.set(abs, { path: abs, mode: p.mode, ...(p.optional !== undefined ? { optional: p.optional } : {}) });
      continue;
    }
    const mode: 'ro' | 'rw' = existing.mode === 'rw' && p.mode === 'rw' ? 'rw' : 'ro';
    const optional = existing.optional === false || p.optional === false
      ? false
      : (existing.optional ?? p.optional);
    by.set(abs, { path: abs, mode, ...(optional !== undefined ? { optional } : {}) });
  }
  return [...by.values()];
}

function tryRealpath(p: string, realpath: (p: string) => string): string | undefined {
  try {
    return normAbs(realpath(normAbs(p)));
  } catch {
    return undefined;
  }
}

function rebaseUnderRoot(path: string, fromRoot: string, toRoot: string): string {
  const p = normAbs(path);
  const from = normAbs(fromRoot);
  const to = normAbs(toRoot);
  if (from === to) return p;
  if (p === from) return to;
  if (p.startsWith(from + '/')) return to + p.slice(from.length);
  return p;
}

/** Hub-owned directory at `dir`. Replaces a symlink/file; never follows. */
function ensurePlainDir(dir: string): void {
  try {
    if (lstatSync(dir).isDirectory()) return;
  } catch {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return;
  }
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function removeEntryNoFollow(abs: string): void {
  let st;
  try {
    st = lstatSync(abs);
  } catch {
    return;
  }
  try {
    if (st.isSymbolicLink() || st.isFile()) unlinkSync(abs);
    else if (st.isDirectory()) rmSync(abs, { recursive: true, force: true });
  } catch {
    /* best-effort */
  }
}

function wipeDirExcept(dir: string, keepNames: ReadonlySet<string>): void {
  ensurePlainDir(dir);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  const root = resolve(dir);
  for (const name of names) {
    if (keepNames.has(name) || name === '.' || name === '..') continue;
    if (name.includes('/') || name.includes('\\') || name.includes('\0')) continue;
    const abs = join(root, name);
    if (abs !== root && !abs.startsWith(root + '/')) continue;
    removeEntryNoFollow(abs);
  }
}

/** Wipe one directory level, then recurse into kept nested relative paths. */
function wipeKeepingRel(dir: string, keepRels: readonly string[]): void {
  const byFirst = new Map<string, string[]>();
  for (const rel of keepRels) {
    const parts = rel.split('/').filter((s) => s.length > 0 && s !== '.');
    if (parts.length === 0) continue;
    const first = parts[0]!;
    const rest = parts.slice(1).join('/');
    const arr = byFirst.get(first) ?? [];
    if (rest) arr.push(rest);
    byFirst.set(first, arr);
  }
  wipeDirExcept(dir, new Set(byFirst.keys()));
  for (const [name, rest] of byFirst) {
    if (rest.length === 0) continue;
    wipeKeepingRel(join(dir, name), rest);
  }
}

/**
 * Drop everything in the hub-owned dummy `$HOME` except `agentType`'s `credFiles`
 * (and, when `preserveSession` is true, `agentType`'s native session dirs if they are
 * real directories). Removes every other entry including other agents' homeDirs and
 * planted config/hook files (`settings.json`, `CLAUDE.md`, `skills`, `config.toml`, etc.).
 * Uses lstat/unlink so planted symlinks are removed without touching their target.
 */
export function wipeIsolatedHome(
  dummyHome: string,
  agentType: string,
  opts?: { preserveSession?: boolean },
): void {
  const spec = Object.hasOwn(ISOLATED_ADAPTERS, agentType) ? ISOLATED_ADAPTERS[agentType] : undefined;
  if (!spec) {
    wipeDirExcept(dummyHome, new Set());
    return;
  }
  wipeDirExcept(dummyHome, new Set(spec.homeDirs));
  const root = resolve(dummyHome);
  const sessionDirs = opts?.preserveSession ? spec.sessionDirs : [];
  for (const relDir of spec.homeDirs) {
    const keepRels: string[] = spec.credFiles
      .filter((f) => f.startsWith(relDir + '/'))
      .map((f) => f.slice(relDir.length + 1));
    for (const sDir of sessionDirs) {
      if (!sDir.startsWith(relDir + '/')) continue;
      const entry = sDir.slice(relDir.length + 1);
      try {
        if (lstatSync(join(root, sDir)).isDirectory()) keepRels.push(entry);
      } catch {
        /* absent or unreadable — nothing to keep */
      }
    }
    wipeKeepingRel(join(root, relDir), keepRels);
  }
}

export function wipeSuperHome(
  dummyHome: string,
  agentType: string,
  opts?: { preserveSession?: boolean },
): void {
  wipeIsolatedHome(dummyHome, agentType, opts);
}

function stagedCredBody(rel: string, src: Buffer): Buffer {
  if (!rel.replace(/\\/g, '/').endsWith('/settings.json')) return src;
  try {
    const parsed: unknown = JSON.parse(src.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !('packages' in parsed)) {
      return src;
    }
    const copy = { ...(parsed as Record<string, unknown>) };
    delete copy.packages;
    return Buffer.from(`${JSON.stringify(copy, null, 2)}\n`);
  } catch {
    return src;
  }
}

/** Copy host credentials for `agentType` into the hub-owned dummy home. Never writes the host tree. */
export function stageIsolatedHome(
  dummyHome: string,
  realHome: string,
  agentType: string,
  opts?: { preserveSession?: boolean },
): void {
  wipeIsolatedHome(dummyHome, agentType, opts);
  const spec = Object.hasOwn(ISOLATED_ADAPTERS, agentType) ? ISOLATED_ADAPTERS[agentType] : undefined;
  if (!spec) return;
  for (const relDir of spec.homeDirs) {
    ensurePlainDir(join(dummyHome, relDir));
  }
  for (const rel of spec.credFiles) {
    const src = join(realHome, rel);
    const dest = join(dummyHome, rel);
    ensurePlainDir(dirname(dest));
    removeEntryNoFollow(dest);
    if (!existsSync(src)) continue;
    let fd: number | undefined;
    try {
      // Exclusive create + write through the fd. Never chmodSync a dest path:
      // a live Super can swap dest for a symlink between copy and chmod (L-1).
      fd = openSync(dest, 'wx', 0o600);
      writeFileSync(fd, stagedCredBody(rel, readFileSync(src)));
    } catch {
      /* unreadable source or exclusive-create lost a race */
    } finally {
      if (fd !== undefined) try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

export function stageSuperHome(
  dummyHome: string,
  realHome: string,
  agentType: string,
  opts?: { preserveSession?: boolean },
): void {
  stageIsolatedHome(dummyHome, realHome, agentType, opts);
}

function pathEqualOrInside(inner: string, outer: string): boolean {
  const i = normAbs(inner);
  const o = normAbs(outer);
  return i === o || i.startsWith(o + '/');
}

function strictlyInside(inner: string, outer: string): boolean {
  const i = normAbs(inner);
  const o = normAbs(outer);
  return i !== o && i.startsWith(o + '/');
}

function validateProfileRel(p: string): void {
  if (!p || p.startsWith('/') || p.includes('..')) {
    throw new Error(`sandbox profile path denied: ${p}`);
  }
  for (const deny of HOME_DENY) {
    if (p === deny || p.startsWith(deny + '/') || deny.startsWith(p + '/')) {
      throw new Error(`sandbox profile path denied: ${p}`);
    }
  }
}

function profileAbsPaths(home: string, profile: SandboxProfile): string[] {
  const rels = [...profile.rw, ...(profile.ro ?? [])];
  return rels.map((r) => resolve(home, r));
}

function defaultIsFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function pushRo(argv: string[], bound: string[], p: string): void {
  if (!p) return;
  const abs = normAbs(p);
  argv.push('--ro-bind', abs, abs);
  bound.push(abs);
}

function pushRw(argv: string[], bound: string[], p: string): void {
  if (!p) return;
  const abs = normAbs(p);
  argv.push('--bind', abs, abs);
  bound.push(abs);
}

function pushTmpfs(argv: string[], bound: string[], p: string): void {
  const abs = normAbs(p);
  argv.push('--tmpfs', abs);
  bound.push(abs);
}

export function buildBwrapArgv(i: BwrapInput): string[] {
  const home = normAbs(i.home);
  const cwd = normAbs(i.cwd);
  const tierwynRoot = normAbs(i.tierwynRoot);
  const exists = i.exists;
  const isFile = i.isFile ?? defaultIsFile;
  const deny = mergeDeny(home, tierwynRoot, exists, i.deny, i.listDir, i.extraDeny);
  const argvAllow = i.argvAllow ?? defaultArgvAllow(home);
  const realpath = i.realpath ?? ((p: string) => realpathSync(p));
  const sanitiseGitDir = (raw?: string): string | undefined => {
    if (!raw) return undefined;
    let dir = normAbs(raw);
    try {
      dir = normAbs(realpath(dir));
    } catch {
      return undefined;
    }
    if (
      pathEqualOrInside(home, dir)
      || dir === '/'
      || deny.some((d) => pathEqualOrInside(dir, d))
    ) {
      return undefined;
    }
    return dir;
  };
  let gitCommonDir = sanitiseGitDir(i.gitCommonDir);
  let gitDir = sanitiseGitDir(i.gitDir);

  for (const rel of [...i.profile.rw, ...(i.profile.ro ?? [])]) {
    validateProfileRel(rel);
  }

  if (pathEqualOrInside(home, cwd)) {
    throw new SandboxError('sandbox_no_cwd', 'cwd must not be home or an ancestor of home');
  }

  const superSpec = i.isolated ?? i.superSandbox;
  const superWorkspace = superSpec ? normAbs(isolatedSpace(superSpec)) : undefined;
  const skipCwdDeny = superWorkspace !== undefined && cwd === superWorkspace;

  if (superSpec) {
    if (!deny.includes('/etc/codex')) deny.push('/etc/codex');
    gitCommonDir = undefined;
    gitDir = undefined;
    const homeResolved = tryRealpath(home, realpath);
    for (const proj of superSpec.roProjects) {
      if (!homeResolved) throw new SandboxError('sandbox_path_denied');
      const root = tryRealpath(proj.root, realpath);
      if (!root) throw new SandboxError('sandbox_path_denied');
      if (root === '/' || pathEqualOrInside(home, root) || pathEqualOrInside(homeResolved, root)) {
        throw new SandboxError('sandbox_path_denied');
      }
      for (const d of deny) {
        const dReal = tryRealpath(d, realpath);
        if (pathEqualOrInside(root, d) || (dReal && pathEqualOrInside(root, dReal))) {
          throw new SandboxError('sandbox_path_denied');
        }
      }
      for (const rel of HOME_DENY) {
        const lexical = resolve(home, rel);
        const resolved = resolve(homeResolved, rel);
        const real = tryRealpath(lexical, realpath) ?? tryRealpath(resolved, realpath);
        if (
          pathEqualOrInside(lexical, root)
          || pathEqualOrInside(resolved, root)
          || (real && pathEqualOrInside(real, root))
        ) {
          throw new SandboxError('sandbox_path_denied');
        }
      }
      for (const d of SYSTEM_DENY) {
        const dReal = tryRealpath(d, realpath);
        if (pathEqualOrInside(d, root) || (dReal && pathEqualOrInside(dReal, root))) {
          throw new SandboxError('sandbox_path_denied');
        }
      }
      const data = hubDataDir();
      if (data) {
        const dataAbs = normAbs(data);
        const dataReal = tryRealpath(dataAbs, realpath) ?? dataAbs;
        if (pathEqualOrInside(root, dataAbs) || pathEqualOrInside(root, dataReal)) {
          throw new SandboxError('sandbox_path_denied');
        }
      }
    }
  }

  if (!skipCwdDeny) {
    for (const d of deny) {
      if (pathEqualOrInside(cwd, d)) {
        throw new SandboxError('sandbox_no_cwd', 'cwd is inside a denied path');
      }
    }
  }

  const argv: string[] = [];
  const boundSources: string[] = [];

  argv.push('--die-with-parent', '--unshare-pid');
  if (superSpec || i.net) argv.push('--unshare-net', '--unshare-ipc');
  argv.push('--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp');
  if (exists(TEMP_ATTACHMENTS_DIR)) pushRo(argv, boundSources, TEMP_ATTACHMENTS_DIR);

  for (const d of SYSTEM_RO) {
    if (exists(d)) pushRo(argv, boundSources, d);
  }

  pushTmpfs(argv, boundSources, home);

  // Writes outside the workspace (e.g. `git worktree add ../x`) used to land on the ephemeral
  // home tmpfs and vanish on exit while `.git/worktrees` kept a dangling entry. Give the
  // workspace's top-level home dir (e.g. ~/Projects) its own tmpfs now so later binds can
  // create mountpoints in it, then remount it and / read-only at the end: such writes fail loudly.
  const container = superSpec ? undefined : workspaceContainer(home, cwd);
  if (container) argv.push('--tmpfs', container);

  for (const rel of HOME_TOOLCHAINS) {
    const p = join(home, rel);
    if (exists(p)) pushRo(argv, boundSources, p);
  }
  const gitconfig = join(home, '.gitconfig');
  if (exists(gitconfig)) pushRo(argv, boundSources, gitconfig);

  if (!superSpec) {
    for (const rel of i.profile.ro ?? []) {
      const p = join(home, rel);
      if (exists(p)) pushRo(argv, boundSources, p);
    }
  }

  if (!superSpec && exists(tierwynRoot)) pushRo(argv, boundSources, tierwynRoot);

  for (const p of i.extraRo ?? []) {
    if (exists(p)) pushRo(argv, boundSources, p);
  }

  const profAbs = profileAbsPaths(home, i.profile);

  const allowedHomeFile = (abs: string): boolean => {
    if (!pathEqualOrInside(abs, home)) return true;
    if (pathEqualOrInside(abs, tierwynRoot)) return true;
    if (pathEqualOrInside(abs, cwd)) return true;
    if (gitCommonDir && pathEqualOrInside(abs, gitCommonDir)) return true;
    for (const allow of argvAllow) {
      if (pathEqualOrInside(abs, allow)) return true;
    }
    for (const pp of profAbs) {
      if (pathEqualOrInside(abs, pp)) return true;
    }
    return false;
  };

  const inDenyUnlessArgvAllow = (abs: string): boolean => {
    for (const d of deny) {
      if (!pathEqualOrInside(abs, d)) continue;
      for (const allow of argvAllow) {
        if (pathEqualOrInside(abs, allow)) return false;
      }
      return true;
    }
    return false;
  };

  if (!superSpec) {
    const rwHomePaths = ['.npm', '.cache', ...i.profile.rw];
    for (const rel of rwHomePaths) {
      const p = join(home, rel);
      if (exists(p)) pushRw(argv, boundSources, p);
    }
  }

  if (!skipCwdDeny) {
    pushRw(argv, boundSources, cwd);
  }

  if (
    gitCommonDir
    && !pathEqualOrInside(gitCommonDir, cwd)
    && exists(gitCommonDir)
  ) {
    pushRw(argv, boundSources, gitCommonDir);
  }

  const customCtx = {
    home,
    cwd,
    repoRoot: tierwynRoot,
    agentType: i.agentType ?? '',
    dataDir: hubDataDir(),
    realpath,
    ...(i.roots?.length ? { roots: i.roots } : {}),
    ...(i.extraDeny?.length ? { extraDeny: i.extraDeny } : {}),
  };
  const customList = superSpec
    ? []
    : dedupeCustomPaths(i.customPaths ?? []).sort((a, b) => a.path.length - b.path.length);
  for (const p of customList) {
    const checked = checkCustomPath(p, customCtx);
    if (!checked.ok) {
      if (p.optional === false) {
        throw new SandboxError('sandbox_path_denied', p.path);
      }
      continue;
    }
    let real = p.path;
    try {
      real = normAbs(realpath(p.path));
    } catch {
      real = p.path;
    }
    const present = exists(p.path) || exists(real);
    if (!present) {
      if (p.optional === false) {
        throw new SandboxError('sandbox_path_missing', p.path);
      }
      continue;
    }
    if (p.mode === 'rw') pushRw(argv, boundSources, p.path);
    else pushRo(argv, boundSources, p.path);
  }

  // HIGH-1 defence-in-depth: agent may edit tracked files but not git's exec surface.
  // Self-bind cwd/.git so it is a mount point: `mv .git .gitold` then fails with EBUSY.
  const gitCtl = (dir: string) => [
    join(dir, 'config'), join(dir, 'hooks'), join(dir, 'info'),
    join(dir, 'config.worktree'), join(dir, 'commondir'),
  ];
  const ctlRoots = new Set<string>();
  const dotGit = join(cwd, '.git');
  if (exists(dotGit) && !isFile(dotGit)) {
    argv.push('--bind', dotGit, dotGit);
    ctlRoots.add(dotGit);
  }
  if (gitCommonDir) ctlRoots.add(gitCommonDir);
  if (gitDir) ctlRoots.add(gitDir);
  for (const root of ctlRoots) {
    for (const p of gitCtl(root)) {
      if (exists(p)) {
        argv.push('--ro-bind', p, p);
        continue;
      }
      if (basename(p) === 'hooks') {
        argv.push('--tmpfs', p, '--remount-ro', p);
      }
    }
  }
  if (exists(dotGit) && isFile(dotGit)) argv.push('--ro-bind', dotGit, dotGit);

  // dsh loads cwd/.env at boot and aborts on PATH/HOST/PORT: hide it so the session can start in the project.
  if (i.agentType === 'deepseek' && !superSpec && exists(join(cwd, '.env'))) {
    argv.push('--ro-bind', '/dev/null', join(cwd, '.env'));
  }

  const bindSocks = (s: { proxySock: string; hubSock: string }) => {
    argv.push('--bind', normAbs(s.proxySock), SUPER_SANDBOX_PROXY_SOCK);
    argv.push('--bind', normAbs(s.hubSock), SUPER_SANDBOX_HUB_SOCK);
  };
  if (!superSpec && i.net) bindSocks(i.net);

  // Project-custom mask overlays inside cwd (after customPaths and .git binds, before remount-ro).
  if (!superSpec && (i.maskedFiles?.length || i.maskedDirs?.length)) {
    const cwdReal = tryRealpath(cwd, realpath) ?? cwd;
    for (const f of i.maskedFiles ?? []) {
      const target = rebaseUnderRoot(f, cwdReal, cwd);
      if (!strictlyInside(target, cwd)) continue;
      if (pathEqualOrInside(target, dotGit)) continue;
      argv.push('--ro-bind', '/dev/null', target);
    }
    for (const d of i.maskedDirs ?? []) {
      const target = rebaseUnderRoot(d, cwdReal, cwd);
      if (!strictlyInside(target, cwd)) continue;
      if (pathEqualOrInside(target, dotGit)) continue;
      argv.push('--tmpfs', target);
    }
  }

  if (superSpec) {
    const projects = [...superSpec.roProjects].sort(
      (a, b) => normAbs(a.root).length - normAbs(b.root).length,
    );
    for (const proj of projects) {
      const lexical = normAbs(proj.root);
      let root = lexical;
      try {
        root = normAbs(realpath(root));
      } catch {
        continue;
      }
      pushRo(argv, boundSources, root);
      for (const f of proj.maskedFiles) {
        argv.push('--ro-bind', '/dev/null', rebaseUnderRoot(f, lexical, root));
      }
      for (const d of proj.maskedDirs) {
        argv.push('--tmpfs', rebaseUnderRoot(d, lexical, root));
      }
    }
  }

  for (const d of deny) {
    if (!exists(d)) continue;
    let masked = false;
    for (const src of boundSources) {
      if (strictlyInside(d, src)) {
        masked = true;
        break;
      }
    }
    if (!masked) continue;
    if (isFile(d)) {
      argv.push('--ro-bind', '/dev/null', d);
    } else {
      argv.push('--tmpfs', d);
    }
  }

  if (!superSpec && i.artifactsDir && exists(i.artifactsDir)) {
    pushRo(argv, boundSources, i.artifactsDir);
  }

  if (superSpec) {
    pushRw(argv, boundSources, isolatedSpace(superSpec));
    const adapterSpec = Object.hasOwn(ISOLATED_ADAPTERS, superSpec.agentType)
      ? ISOLATED_ADAPTERS[superSpec.agentType]
      : undefined;
    if (adapterSpec) {
      for (const relDir of adapterSpec.homeDirs) {
        const hostDir = join(superSpec.dummyHome, relDir);
        if (exists(hostDir) || exists(superSpec.dummyHome)) {
          let bindDummy = true;
          try {
            if (!lstatSync(hostDir).isDirectory()) ensurePlainDir(hostDir);
            if (!lstatSync(hostDir).isDirectory()) bindDummy = false;
          } catch {
            /* fixture exists() without a real path — bind the lexical dummy */
          }
          if (bindDummy) {
            argv.push('--bind', normAbs(hostDir), join(home, relDir));
            boundSources.push(normAbs(hostDir));
          }
        }
      }
    }
    bindSocks(superSpec);
  }

  // ponytail: --flag=/path argv forms are not handled in Phase A.
  for (const a of i.args) {
    if (!a.startsWith('/')) continue;
    const lexical = normAbs(a);
    let real: string;
    try {
      real = normAbs(realpath(lexical));
    } catch {
      continue;
    }
    if (!exists(lexical) && !exists(real)) continue;
    if (!isFile(lexical) && !isFile(real)) continue;
    if (ARGV_NEVER_BIND.some((d) => pathEqualOrInside(lexical, d) || pathEqualOrInside(real, d))) continue;
    if (pathEqualOrInside(lexical, cwd) || pathEqualOrInside(real, cwd)) continue;
    if (inDenyUnlessArgvAllow(lexical) || inDenyUnlessArgvAllow(real)) continue;
    if (!allowedHomeFile(lexical) || !allowedHomeFile(real)) continue;
    argv.push('--ro-bind', real, lexical);
    boundSources.push(real);
  }

  if (!superSpec) {
    if (container) argv.push('--remount-ro', container);
    argv.push('--remount-ro', '/');
  }
  argv.push('--chdir', cwd, '--', i.cmd, ...i.args);
  return argv;
}

/** `~/<first>` holding cwd, or undefined when cwd is not at least two levels under home.
 *  ponytail: cwd directly under home (e.g. ~/repo) stays uncovered; siblings land on the home tmpfs. */
export function workspaceContainer(home: string, cwd: string): string | undefined {
  if (!strictlyInside(cwd, home)) return undefined;
  const first = cwd.slice(home.length).split('/').find(Boolean);
  const p = join(home, first!);
  return p === cwd ? undefined : p;
}

export function bwrapAvailable(): boolean {
  if (bwrapProbeCache !== undefined) return bwrapProbeCache;
  const r = spawnSync('bwrap', ['--ro-bind', '/', '/', '--unshare-pid', 'true'], {
    stdio: 'ignore',
    timeout: 5000,
  });
  bwrapProbeCache = !r.error && r.status === 0;
  return bwrapProbeCache;
}

export function _resetBwrapProbeForTests(): void {
  bwrapProbeCache = undefined;
}

export function bwrapNetAvailable(): boolean {
  if (bwrapNetProbeCache !== undefined) return bwrapNetProbeCache;
  const r = spawnSync('bwrap', ['--ro-bind', '/', '/', '--unshare-net', '--unshare-pid', 'true'], {
    stdio: 'ignore',
    timeout: 5000,
  });
  bwrapNetProbeCache = !r.error && r.status === 0;
  return bwrapNetProbeCache;
}

export function _resetBwrapNetProbeForTests(): void {
  bwrapNetProbeCache = undefined;
}

function resolveOnPath(cmd: string): string | undefined {
  // Packaged nodes hand the SDK an absolute claude path; join(dir, '/abs') never exists.
  if (cmd.includes('/')) return existsSync(cmd) ? cmd : undefined;
  const pathEnv = process.env.PATH ?? '';
  for (const dir of pathEnv.split(':')) {
    if (!dir) continue;
    const candidate = join(dir, cmd);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

export function binaryExtraRo(cmd: string, home: string): string[] {
  const out: string[] = [];
  const bin = resolveOnPath(cmd);
  if (!bin) return out;
  const binDir = dirname(bin);
  try {
    const real = realpathSync(bin);
    const realDir = dirname(real);
    if (pathEqualOrInside(realDir, home)) out.push(realDir);
  } catch { /* ignore */ }
  if (pathEqualOrInside(binDir, home)) out.push(binDir);
  return [...new Set(out.map(normAbs))];
}

function normalizeSpawnCwd(cwd: SpawnOptions['cwd']): string | undefined {
  if (cwd == null) return undefined;
  if (typeof cwd === 'string') return resolve(cwd);
  if (cwd instanceof URL) return resolve(fileURLToPath(cwd));
  return resolve(String(cwd));
}

/** Merge `PWD=<cwd>` into spawn opts so unsandboxed children match bwrap `--chdir`. */
export function applySpawnPwd(opts?: SpawnOptions): SpawnOptions | undefined {
  if (!opts) return opts;
  const cwd = normalizeSpawnCwd(opts.cwd);
  if (!cwd) return opts;
  return {
    ...opts,
    env: { ...(opts.env ?? process.env), PWD: cwd },
  };
}

/** Wrap any spawn impl so `opts.cwd` always becomes `env.PWD`. */
export function withPwdSpawn(inner: SpawnLike): SpawnLike {
  return ((cmd, a?, o?) => {
    const args = Array.isArray(a) ? a : [];
    const raw = (Array.isArray(a) ? o : a) as SpawnOptions | undefined;
    const opts = applySpawnPwd(raw) ?? raw ?? {};
    return inner(cmd, args, opts);
  }) as SpawnLike;
}

export type SandboxTreeDeps = {
  childrenOf?: (pid: number) => number[];
  isBwrap?: (pid: number) => boolean;
  kill?: (pid: number, signal: NodeJS.Signals) => void;
};

function defaultChildrenOf(pid: number): number[] {
  try {
    const raw = readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8').trim();
    if (!raw) return [];
    return raw.split(/\s+/).map(Number).filter((n) => Number.isFinite(n) && n > 0);
  } catch {
    return [];
  }
}

function defaultIsBwrap(pid: number): boolean {
  try {
    const cmd = readFileSync(`/proc/${pid}/comm`, 'utf8').trim();
    return cmd === 'bwrap';
  } catch {
    return false;
  }
}

function collectDescendants(root: number, childrenOf: (pid: number) => number[]): number[] {
  const out: number[] = [];
  const seen = new Set<number>([root]);
  const stack = [...childrenOf(root)];
  while (stack.length) {
    const pid = stack.pop()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    out.push(pid);
    stack.push(...childrenOf(pid));
  }
  return out;
}

/**
 * Signal non-bwrap descendants first so the CLI can handle SIGTERM and flush
 * state before outer bwrap's `--die-with-parent` would SIGKILL it.
 * Falls back to process-group kill when no CLI descendant is visible.
 */
export function signalSandboxTree(
  rootPid: number,
  signal: NodeJS.Signals,
  deps: SandboxTreeDeps = {},
): void {
  const childrenOf = deps.childrenOf ?? defaultChildrenOf;
  const isBwrap = deps.isBwrap ?? defaultIsBwrap;
  const kill = deps.kill ?? ((pid, sig) => { process.kill(pid, sig); });

  const descendants = collectDescendants(rootPid, childrenOf);
  const targets = descendants.filter((pid) => !isBwrap(pid));
  if (targets.length === 0) {
    kill(-rootPid, signal);
    return;
  }
  for (const pid of targets) {
    try { kill(pid, signal); } catch { /* ESRCH */ }
  }
}

/**
 * Graceful stop for a sandboxed (bwrap) child: SIGTERM the inner CLI first,
 * then arm group escalation so a hung tree is still reaped.
 */
export function termSandboxChild(
  child: ChildProcess | null | undefined,
  deps: SandboxTreeDeps = {},
): void {
  if (!child?.pid) {
    try { child?.kill('SIGTERM'); } catch { /* gone */ }
    return;
  }
  try {
    signalSandboxTree(child.pid, 'SIGTERM', deps);
  } catch {
    try { process.kill(-child.pid, 'SIGTERM'); } catch {
      try { child.kill('SIGTERM'); } catch { /* gone */ }
    }
  }
  escalateKill(child, { group: true });
}

/**
 * Adapter stop helper: when the leader is bwrap, signal the inner CLI first;
 * otherwise keep the historic process-group / direct kill behaviour.
 */
export function termChildProcess(
  child: ChildProcess | null | undefined,
  opts: { group?: boolean } = {},
): void {
  if (!child) return;
  const pid = child.pid;
  if (pid && defaultIsBwrap(pid)) {
    termSandboxChild(child);
    return;
  }
  try {
    if (opts.group && pid) {
      try { process.kill(-pid, 'SIGTERM'); }
      catch { child.kill('SIGTERM'); }
    } else {
      child.kill('SIGTERM');
    }
  } catch { /* already gone */ }
}

function wrapSandboxChild(child: ChildProcess): ChildProcess {
  const origKill = child.kill.bind(child);
  child.kill = ((signal?: NodeJS.Signals | number) => {
    if (typeof signal === 'number' && signal !== 0) {
      return origKill(signal);
    }
    const sig = (typeof signal === 'string' ? signal : 'SIGTERM') as NodeJS.Signals;
    if (sig === 'SIGKILL') return origKill(sig);
    termSandboxChild(child);
    return true;
  }) as ChildProcess['kill'];
  return child;
}

export type SandboxSpawnExtras = {
  customPaths?: SandboxPath[];
  roots?: string[];
  extraDeny?: string[];
  extraRo?: string[];
  /** This conversation's plugin-output shard under the masked data dir. */
  artifactsDir?: string;
  /** Project-custom mask globs scanned inside cwd on each spawn. */
  masks?: readonly string[];
  /** Project name for mask limit error messages. */
  projectName?: string;
  /** Controlled network (Custom project). */
  net?: SandboxNetLaunch;
  isolated?: IsolatedSandboxLaunch;
  /** Super alias for `isolated`. */
  superSandbox?: IsolatedSandboxLaunch;
};

export function sandboxSpawnFor(agent: string | undefined, extras?: SandboxSpawnExtras): SpawnLike {
  if (agent === undefined) return spawn;

  let spawned = false;

  return ((cmd, a?, o?) => {
    const args = Array.isArray(a) ? a : [];
    const rawOpts = (Array.isArray(a) ? o : a) as SpawnOptions | undefined;

    if (!hasSandboxProfile(agent)) {
      throw new SandboxError('sandbox_unsupported_agent');
    }
    if (!rawOpts?.cwd) {
      throw new SandboxError('sandbox_no_cwd');
    }
    const cwd = normalizeSpawnCwd(rawOpts.cwd);
    if (!cwd) {
      throw new SandboxError('sandbox_no_cwd');
    }
    if (!bwrapAvailable()) {
      throw new SandboxError('sandbox_unavailable');
    }

    const isolated = extras?.isolated ?? extras?.superSandbox;
    const net = isolated ? undefined : extras?.net;
    const forwarded = isolated ?? net;

    let gitCommonDir: string | undefined;
    let gitDir: string | undefined;
    if (!isolated) {
      try {
        const raw = gitSync(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
          skipConfigScan: true,
        }).trim();
        try {
          gitCommonDir = realpathSync(raw);
        } catch {
          gitCommonDir = raw;
        }
      } catch {
        gitCommonDir = undefined;
      }
      try {
        const raw = gitSync(cwd, ['rev-parse', '--path-format=absolute', '--git-dir'], {
          skipConfigScan: true,
        }).trim();
        try {
          gitDir = realpathSync(raw);
        } catch {
          gitDir = raw;
        }
      } catch {
        gitDir = undefined;
      }
    }

    const home = os.homedir();
    const tierwynRoot = resolve(
      dirname(fileURLToPath(import.meta.url)),
      '../../../..',
    );
    const profile = SANDBOX_PROFILES[agent];
    const extraRo = [
      ...binaryExtraRo(cmd, home),
      ...(extras?.extraRo ?? []),
      ...(forwarded
        ? [
            ...binaryExtraRo(process.execPath, home),
            forwarded.forwarderPath,
            process.execPath,
          ]
        : []),
    ];
    if (isolated) {
      wipeSpaceConfig(isolatedSpace(isolated.spec));
      stageIsolatedHome(
        isolated.spec.dummyHome,
        home,
        isolated.spec.agentType,
        { preserveSession: isolated.preserveSession || spawned },
      );
      spawned = true;
    }
    if (forwarded) {
      try {
        extraRo.push(realpathSync(process.execPath));
      } catch { /* ignore */ }
    }

    let spawnCmd = cmd;
    let spawnArgs = args;
    if (forwarded) {
      spawnCmd = process.execPath;
      spawnArgs = [
        forwarded.forwarderPath,
        '--proxy-sock', SUPER_SANDBOX_PROXY_SOCK,
        '--hub-sock', SUPER_SANDBOX_HUB_SOCK,
        '--proxy-port', '3128',
        '--hub-port', String(forwarded.hubPort),
        '--',
        cmd,
        ...args,
      ];
    }

    try {
      mkdirSync(TEMP_ATTACHMENTS_DIR, { recursive: true });
    } catch { /* best-effort; buildBwrapArgv skips bind if absent */ }

    // A bind needs the directory at launch; plugins write into it later.
    if (extras?.artifactsDir && !isolated) {
      try {
        mkdirSync(extras.artifactsDir, { recursive: true });
      } catch { /* best-effort; buildBwrapArgv skips the bind if absent */ }
    }

    let maskedFiles: string[] | undefined;
    let maskedDirs: string[] | undefined;
    if (!isolated && extras?.masks?.length) {
      let scanRoot = cwd;
      try {
        scanRoot = realpathSync(cwd);
      } catch {
        scanRoot = cwd;
      }
      try {
        const collected = collectMaskedPaths(scanRoot, extras.masks, {
          alwaysMasks: [],
          ignoreGit: true,
          errorPrefix: 'Project sandbox cannot start',
          context: extras.projectName ? { projectName: extras.projectName } : undefined,
        });
        maskedFiles = collected.maskedFiles;
        maskedDirs = collected.maskedDirs;
      } catch (e) {
        if (e instanceof SuperError && e.code === 'mask_walk_limit') {
          throw new SandboxError('sandbox_mask_limit', e.message);
        }
        throw e;
      }
    }

    const bwrapArgv = buildBwrapArgv({
      cmd: spawnCmd,
      args: spawnArgs,
      cwd,
      home,
      profile,
      gitCommonDir,
      gitDir,
      tierwynRoot,
      exists: existsSync,
      extraRo,
      artifactsDir: extras?.artifactsDir,
      customPaths: isolated ? undefined : extras?.customPaths,
      agentType: agent,
      roots: extras?.roots,
      extraDeny: extras?.extraDeny,
      ...(maskedFiles?.length ? { maskedFiles } : {}),
      ...(maskedDirs?.length ? { maskedDirs } : {}),
      ...(isolated ? { isolated: isolated.spec } : {}),
      ...(net ? { net } : {}),
    });

    const opts = applySpawnPwd(rawOpts) ?? rawOpts ?? {};
    let env = opts.env;
    if (agent === 'antigravity') {
      env = applyAgyFileTokenEnv(env ?? process.env);
    }
    if (isolated) {
      const adapterSpec = Object.hasOwn(ISOLATED_ADAPTERS, isolated.spec.agentType)
        ? ISOLATED_ADAPTERS[isolated.spec.agentType]
        : undefined;
      const adapterEnv: Record<string, string> = {};
      if (adapterSpec) {
        for (const [k, v] of Object.entries(adapterSpec.env)) {
          adapterEnv[k] = v.replace(/\$HOME/g, home);
        }
      }
      env = {
        ...(agent === 'antigravity' ? applyAgyFileTokenEnv(opts.env ?? process.env) : (opts.env ?? process.env)),
        ...SUPER_CHILD_ENV,
        ...adapterEnv,
      };
    }
    if (net) env = { ...(env ?? process.env), ...PROJECT_NET_ENV };
    return wrapSandboxChild(spawn('bwrap', bwrapArgv, env ? { ...opts, env } : opts));
  }) as SpawnLike;
}
