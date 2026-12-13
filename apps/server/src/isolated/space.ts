import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, rmSync, statSync } from 'fs';
import { join } from 'path';
import { gitSync } from '../git/gitExec.js';

function spaceDir(dataDir: string, projectId: string): string {
  return join(dataDir, 'isolated', projectId);
}

const USAGE_ENTRY_CAP = 100_000;

function initGit(dir: string): void {
  gitSync(dir, ['init'], { skipConfigScan: true, profile: 'background' });
}

export function ensureSpace(dataDir: string, projectId: string): string {
  const dir = spaceDir(dataDir, projectId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { chmodSync(dir, 0o700); } catch { /* umask / fuse */ }
  if (!existsSync(join(dir, '.git'))) initGit(dir);
  return dir;
}

export function spaceUsage(dir: string): { files: number; bytes: number } {
  let files = 0;
  let bytes = 0;
  let entries = 0;
  const walk = (p: string): void => {
    if (entries >= USAGE_ENTRY_CAP) return;
    let names: string[];
    try {
      names = readdirSync(p);
    } catch {
      return;
    }
    for (const name of names) {
      if (entries >= USAGE_ENTRY_CAP) return;
      entries++;
      const child = join(p, name);
      let st;
      try {
        st = lstatSync(child);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        walk(child);
        continue;
      }
      if (st.isFile()) {
        files++;
        bytes += Number(st.size);
      }
    }
  };
  if (existsSync(dir) && statSync(dir).isDirectory()) walk(dir);
  return { files, bytes };
}

export function wipeSpaceContents(dir: string): void {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    rmSync(join(dir, name), { recursive: true, force: true });
  }
  if (!existsSync(join(dir, '.git'))) initGit(dir);
}

export function removeSpaceAndHome(dataDir: string, projectId: string): void {
  rmSync(spaceDir(dataDir, projectId), { recursive: true, force: true });
  rmSync(join(dataDir, 'isolated-home', projectId), { recursive: true, force: true });
}
