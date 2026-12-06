import { existsSync, realpathSync } from 'fs';
import { dirname, resolve } from 'path';
import { dbPathFromEnv } from '../config/env.js';
import { findEnvFile } from '../env.js';
import { withTrailingSep } from '../files/listing.js';
import { superClaudeDir, superWorkspaceDir } from '../repositories/super.js';
import { SYSTEM_DENY } from '../sandbox/bwrap.js';

export interface HubSensitiveOpts {
  dataDir?: string;
  dbPath?: string;
  /** Loaded env file. Omit to use findEnvFile; pass null to skip. */
  envFile?: string | null;
}

function tryRealpath(p: string): string | undefined {
  try {
    return realpathSync(p);
  } catch {
    return existsSync(p) ? resolve(p) : undefined;
  }
}

function addRoot(out: string[], seen: Set<string>, raw: string | undefined): void {
  if (!raw) return;
  const real = tryRealpath(raw);
  if (!real || seen.has(real)) return;
  seen.add(real);
  out.push(real);
}

/**
 * Real paths this hub must never expose through Super reads, independent of
 * the editable mask list: DB directory, data dir, loaded env file, /etc/tierwyn.
 */
export function resolveHubSensitiveRoots(opts: HubSensitiveOpts = {}): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const dbPath = opts.dbPath ?? dbPathFromEnv();
  if (dbPath && dbPath !== ':memory:') {
    const abs = resolve(dbPath);
    const dbFile = tryRealpath(abs);
    addRoot(out, seen, dirname(dbFile ?? abs));
  }
  if (opts.dataDir) addRoot(out, seen, opts.dataDir);
  if (opts.envFile !== null) {
    addRoot(out, seen, opts.envFile ?? findEnvFile(process.cwd()));
  }
  for (const d of SYSTEM_DENY) addRoot(out, seen, d);
  return out;
}

export function ownSuperAllowPaths(dataDir: string | undefined, superId: string): string[] {
  if (!dataDir) return [];
  const out: string[] = [];
  for (const p of [superWorkspaceDir(dataDir, superId), superClaudeDir(dataDir, superId)]) {
    out.push(tryRealpath(p) ?? resolve(p));
  }
  return out;
}

export function pathInside(inner: string, outer: string): boolean {
  const i = withTrailingSep(resolve(inner));
  const o = withTrailingSep(resolve(outer));
  return i === o || i.startsWith(o);
}

export function isHubSensitivePath(
  target: string,
  opts: HubSensitiveOpts & { allow?: readonly string[]; roots?: readonly string[] } = {},
): boolean {
  const real = tryRealpath(target) ?? resolve(target);
  for (const a of opts.allow ?? []) {
    if (pathInside(real, a)) return false;
  }
  const roots = opts.roots ?? resolveHubSensitiveRoots(opts);
  return roots.some((r) => pathInside(real, r));
}
