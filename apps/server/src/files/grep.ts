import { lstatSync, readdirSync, readFileSync } from 'fs';
import { isAbsolute, join } from 'path';
import {
  isSecretPath,
  matchesSuperMask,
  SUPER_ALWAYS_MASKS,
  type GrepMatch,
} from '@tierwyn/shared';

export type { GrepMatch };

export const GREP_LIMITS = {
  maxFiles: 5000,
  maxBytesPerFile: 1_048_576,
  maxMatches: 200,
  maxPatternLen: 200,
};

function assertRel(rel: string | undefined): string {
  const r = (rel ?? '').replace(/\\/g, '/');
  if (r.includes('\0') || isAbsolute(r) || r.startsWith('~') || r.split('/').includes('..')) {
    throw new Error('bad_path');
  }
  return r.replace(/^\.\//, '').replace(/\/+$/, '');
}

function isBinaryPrefix(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8192);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

export function grepTree(
  root: string,
  rel: string | undefined,
  pattern: string,
  masks: readonly string[],
  opts?: { skipAbs?: (abs: string) => boolean },
): { matches: GrepMatch[]; truncated: boolean } {
  const startRel = assertRel(rel);
  const needle = pattern.slice(0, GREP_LIMITS.maxPatternLen).toLowerCase();
  const allMasks = [...masks, ...SUPER_ALWAYS_MASKS];
  const matches: GrepMatch[] = [];
  let truncated = false;
  let filesSeen = 0;

  if (!needle) return { matches, truncated: false };

  function considerFile(abs: string, relPath: string): void {
    filesSeen += 1;
    if (filesSeen > GREP_LIMITS.maxFiles) {
      truncated = true;
      return;
    }
    let buf: Buffer;
    try {
      buf = readFileSync(abs);
    } catch {
      return;
    }
    if (buf.length > GREP_LIMITS.maxBytesPerFile) return;
    if (isBinaryPrefix(buf)) return;
    const lines = buf.toString('utf8').split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      if (!line.toLowerCase().includes(needle)) continue;
      matches.push({
        path: relPath,
        line: i + 1,
        text: line.slice(0, 300),
      });
      if (matches.length >= GREP_LIMITS.maxMatches) {
        truncated = true;
        return;
      }
    }
  }

  function walk(absDir: string, relDir: string): void {
    if (truncated) return;
    let entries;
    try {
      entries = readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (truncated) return;
      const name = ent.name;
      if (name === '.git' || name === 'node_modules') continue;
      const relPath = relDir ? `${relDir}/${name}` : name;
      if (matchesSuperMask(relPath, allMasks) || isSecretPath(relPath) || isSecretPath(join(absDir, name))) {
        continue;
      }
      const abs = join(absDir, name);
      if (opts?.skipAbs?.(abs)) continue;
      let lst;
      try {
        lst = lstatSync(abs);
      } catch {
        continue;
      }
      if (lst.isSymbolicLink()) continue;
      if (lst.isDirectory()) {
        walk(abs, relPath);
        continue;
      }
      if (!lst.isFile()) continue;
      considerFile(abs, relPath);
    }
  }

  const startAbs = startRel ? join(root, startRel) : root;
  let startStat;
  try {
    startStat = lstatSync(startAbs);
  } catch {
    return { matches, truncated };
  }
  if (startStat.isSymbolicLink()) return { matches, truncated };
  if (startStat.isFile()) {
    if (startRel && (matchesSuperMask(startRel, allMasks) || isSecretPath(startRel) || isSecretPath(startAbs))) {
      return { matches, truncated };
    }
    if (opts?.skipAbs?.(startAbs)) return { matches, truncated };
    considerFile(startAbs, startRel || startAbs);
    return { matches, truncated };
  }
  if (startStat.isDirectory()) walk(startAbs, startRel);
  return { matches, truncated };
}
