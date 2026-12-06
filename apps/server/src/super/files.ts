import { open, realpath, stat } from 'fs/promises';
import { isAbsolute, join, relative, sep } from 'path';
import {
  SUPER_ALWAYS_MASKS,
  hostHasFeature,
  isSecretPath,
  matchesSuperMask,
  type FileBrowserListing,
  type FilesGrepResult,
  type FilesReadResult,
  type GitCommitSummary,
  type RemoteHostView,
} from '@tierwyn/shared';
import { SuperError } from './errors.js';
import { requireGrant, type GrantedProject } from './access.js';
import { listUnderRoot, withTrailingSep } from '../files/listing.js';
import { grepTree, type GrepMatch } from '../files/grep.js';
import { listCommits } from '../git/workingTree.js';
import { RpcError } from '../node/rpc.js';
import type { SuperCaller } from './guard.js';
import type { FileRoutesNodeHub } from '../routes/files.js';
import { isHubSensitivePath, ownSuperAllowPaths, resolveHubSensitiveRoots } from './hubSensitive.js';

export interface SuperFilesDeps {
  nodeHub: FileRoutesNodeHub;
  remoteHostView(id: string): RemoteHostView | undefined;
  dataDir?: string;
  dbPath?: string;
}

export const SUPER_READ_MAX_BYTES = 262_144;

function masksOf(c: SuperCaller): string[] {
  return [...c.superAgent.settings.masks, ...SUPER_ALWAYS_MASKS];
}

export function cleanSuperRelPath(raw: unknown): string {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') throw new SuperError('bad_path');
  const s = raw.trim();
  if (s === '' || s === '.') return '';
  if (s.length > 1024) throw new SuperError('bad_path');
  if (s.includes('\0') || s.startsWith('~') || isAbsolute(s) || s.split(/[\\/]/).includes('..')) {
    throw new SuperError('bad_path');
  }
  return s.replace(/\\/g, '/').replace(/^\.\//, '');
}

function masked(rel: string, masks: readonly string[]): boolean {
  if (!rel) return false;
  return matchesSuperMask(rel, masks) || isSecretPath(rel);
}

function underRoot(root: string, target: string): boolean {
  const r = withTrailingSep(root);
  const t = withTrailingSep(target);
  return t === r || t.startsWith(r);
}

function grantOf(c: SuperCaller, projectId: string): { grant: GrantedProject; masks: string[] } {
  return { grant: requireGrant(c.db, c.superAgent.id, projectId, 'observe'), masks: masksOf(c) };
}

function hubOpts(c: SuperCaller, deps: SuperFilesDeps) {
  return {
    dataDir: deps.dataDir,
    dbPath: deps.dbPath,
    allow: ownSuperAllowPaths(deps.dataDir, c.superAgent.id),
    roots: resolveHubSensitiveRoots({ dataDir: deps.dataDir, dbPath: deps.dbPath }),
  };
}

function assertNotHubSensitive(real: string, c: SuperCaller, deps: SuperFilesDeps): void {
  if (isHubSensitivePath(real, hubOpts(c, deps))) throw new SuperError('forbidden');
}

function mapRpc(e: unknown): never {
  if (e instanceof SuperError) throw e;
  const code = e instanceof RpcError ? e.code : undefined;
  if (code === 'path_outside_roots' || code === 'path_not_allowed' || code === 'not_allowed') {
    throw new SuperError('forbidden');
  }
  if (code === 'bad_path') throw new SuperError('bad_path');
  if (code === 'not_found') throw new SuperError('not_found');
  if (code === 'host_disconnected' || code === 'disconnected' || code === 'timeout') {
    throw new SuperError('host_disconnected');
  }
  if (code === 'no_method') throw new SuperError('node_update_required');
  throw new SuperError('remote_failed');
}

async function assertHubPath(
  root: string,
  rel: string,
  masks: readonly string[],
  c: SuperCaller,
  deps: SuperFilesDeps,
): Promise<string> {
  if (rel && masked(rel, masks)) throw new SuperError('forbidden');
  let realRoot: string;
  let real: string;
  try {
    realRoot = await realpath(root);
    real = await realpath(join(root, rel));
  } catch {
    throw new SuperError('not_found');
  }
  if (!underRoot(realRoot, real)) throw new SuperError('forbidden');
  const relReal = relative(realRoot, real).split(sep).join('/');
  if (relReal.startsWith('..') || masked(relReal, masks) || isSecretPath(real)) {
    throw new SuperError('forbidden');
  }
  assertNotHubSensitive(real, c, deps);
  return real;
}

export async function superList(
  c: SuperCaller,
  deps: SuperFilesDeps,
  projectId: string,
  rel: string,
): Promise<FileBrowserListing> {
  const { grant, masks } = grantOf(c, projectId);
  if (rel && masked(rel, masks)) throw new SuperError('forbidden');
  if (grant.hostId) {
    const view = deps.remoteHostView(grant.hostId);
    if (!view) throw new SuperError('host_disconnected');
    let listed: { status: number; body: FileBrowserListing | { error: string } };
    try {
      listed = await deps.nodeHub.link(grant.hostId).request('files.list', {
        root: grant.project.rootPath,
        path: rel,
      });
    } catch (e) {
      mapRpc(e);
    }
    if (listed.status !== 200 || !listed.body || !('entries' in listed.body)) {
      throw new SuperError(listed.status === 404 ? 'not_found' : listed.status === 400 ? 'bad_path' : 'forbidden');
    }
    const body = listed.body;
    body.entries = body.entries.filter((e) => !masked(rel ? `${rel}/${e.name}` : e.name, masks));
    return body;
  }
  const listed = await listUnderRoot(grant.project.rootPath, rel);
  if (listed.status !== 200 || !('entries' in listed.body)) {
    throw new SuperError(listed.status === 404 ? 'not_found' : listed.status === 400 ? 'bad_path' : 'forbidden');
  }
  const body = listed.body;
  let listedReal: string;
  try {
    listedReal = await realpath(rel ? join(grant.project.rootPath, rel) : grant.project.rootPath);
  } catch {
    throw new SuperError('not_found');
  }
  assertNotHubSensitive(listedReal, c, deps);
  const kept = [];
  for (const e of body.entries) {
    if (masked(rel ? `${rel}/${e.name}` : e.name, masks)) continue;
    const abs = join(listedReal, e.name);
    let entryReal = abs;
    try {
      entryReal = await realpath(abs);
    } catch {
      kept.push(e);
      continue;
    }
    if (!isHubSensitivePath(entryReal, hubOpts(c, deps))) kept.push(e);
  }
  body.entries = kept;
  return body;
}

export async function superRead(
  c: SuperCaller,
  deps: SuperFilesDeps,
  projectId: string,
  rel: string,
  offset: number,
): Promise<{ path: string; size: number; offset: number; text: string; eof: boolean }> {
  if (!rel) throw new SuperError('bad_path');
  const { grant, masks } = grantOf(c, projectId);
  const off = Math.max(0, offset);
  if (grant.hostId) {
    if (masked(rel, masks)) throw new SuperError('forbidden');
    let result: FilesReadResult;
    try {
      result = await deps.nodeHub.link(grant.hostId).request<FilesReadResult>('files.read', {
        root: grant.project.rootPath,
        path: rel,
        offset: off,
        length: SUPER_READ_MAX_BYTES,
      });
    } catch (e) {
      mapRpc(e);
    }
    if (!result || typeof result.path !== 'string' || !underRoot(grant.project.rootPath, result.path)) {
      throw new SuperError('forbidden');
    }
    const relReal = relative(grant.project.rootPath, result.path).split(sep).join('/');
    if (relReal.startsWith('..') || masked(relReal, masks) || isSecretPath(result.path)) {
      throw new SuperError('forbidden');
    }
    const buf = Buffer.from(result.data ?? '', 'base64');
    if (buf.includes(0)) throw new SuperError('binary');
    return {
      path: rel,
      size: result.size,
      offset: off,
      text: buf.toString('utf8'),
      eof: off + buf.length >= result.size,
    };
  }
  const real = await assertHubPath(grant.project.rootPath, rel, masks, c, deps);
  const st = await stat(real).catch(() => null);
  if (!st || !st.isFile()) throw new SuperError('not_found');
  const fh = await open(real, 'r');
  try {
    const want = Math.min(SUPER_READ_MAX_BYTES, Math.max(0, st.size - off));
    const buf = Buffer.alloc(want);
    const { bytesRead } = want > 0 ? await fh.read(buf, 0, want, off) : { bytesRead: 0 };
    const slice = buf.subarray(0, bytesRead);
    if (slice.includes(0)) throw new SuperError('binary');
    return {
      path: rel,
      size: st.size,
      offset: off,
      text: slice.toString('utf8'),
      eof: off + bytesRead >= st.size,
    };
  } finally {
    await fh.close().catch(() => undefined);
  }
}

export async function superGrep(
  c: SuperCaller,
  deps: SuperFilesDeps,
  projectId: string,
  q: string,
  rel?: string,
): Promise<{ matches: GrepMatch[]; truncated: boolean }> {
  const { grant, masks } = grantOf(c, projectId);
  const path = rel ?? '';
  if (path && masked(path, masks)) throw new SuperError('forbidden');
  if (grant.hostId) {
    const view = deps.remoteHostView(grant.hostId);
    if (!hostHasFeature(view?.hello, 'files_grep')) throw new SuperError('node_update_required');
    try {
      return await deps.nodeHub.link(grant.hostId).request<FilesGrepResult>('files.grep', {
        root: grant.project.rootPath,
        path: path || undefined,
        pattern: q,
        masks,
      });
    } catch (e) {
      mapRpc(e);
    }
  }
  try {
    const start = path ? join(grant.project.rootPath, path) : grant.project.rootPath;
    let startReal = start;
    try {
      startReal = await realpath(start);
    } catch {
      throw new SuperError('not_found');
    }
    assertNotHubSensitive(startReal, c, deps);
    const opts = hubOpts(c, deps);
    return grepTree(grant.project.rootPath, path || undefined, q, masks, {
      skipAbs: (abs) => isHubSensitivePath(abs, opts),
    });
  } catch (e) {
    if (e instanceof SuperError) throw e;
    if (e instanceof Error && e.message === 'bad_path') throw new SuperError('bad_path');
    throw e;
  }
}

export async function superGitLog(
  c: SuperCaller,
  deps: SuperFilesDeps,
  projectId: string,
  limit: number,
): Promise<{ commits: GitCommitSummary[] }> {
  const { grant } = grantOf(c, projectId);
  if (!grant.hostId) {
    let realRoot: string;
    try {
      realRoot = await realpath(grant.project.rootPath);
    } catch {
      throw new SuperError('not_found');
    }
    assertNotHubSensitive(realRoot, c, deps);
  }
  if (grant.hostId) {
    try {
      const r = await deps.nodeHub.link(grant.hostId).request<{ commits: GitCommitSummary[] }>(
        'git.call',
        { method: 'listCommits', cwd: grant.project.rootPath, args: [{ limit }] },
      );
      return { commits: r.commits ?? [] };
    } catch (e) {
      mapRpc(e);
    }
  }
  return { commits: listCommits(grant.project.rootPath, { limit }).commits };
}
