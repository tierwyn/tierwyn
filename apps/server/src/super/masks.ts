import { existsSync, lstatSync, readdirSync } from 'fs';
import { join } from 'path';
import { SUPER_ALWAYS_MASKS, matchesSuperMask } from '@tierwyn/shared';
import { SuperError } from './errors.js';

export const SUPER_MASK_WALK_LIMIT = 50_000;

/** Dir names skipped during the pre-launch mask scan (not masked — just not descended). */
export function pruneMaskWalkDir(name: string): boolean {
  if (name === 'node_modules' || name === '.git') return true;
  if (name === 'target' || name === 'dist' || name === 'build' || name === 'out' || name === 'coverage') {
    return true;
  }
  if (name === '.next' || name === '.nuxt' || name === '.svelte-kit' || name === '.cache') return true;
  if (name === '.venv' || name.startsWith('.venv-')) return true;
  return false;
}

export type CollectMaskedPathsContext = {
  projectName?: string;
};

export function collectMaskedPaths(
  root: string,
  masks: readonly string[],
  opts?: { limit?: number; context?: CollectMaskedPathsContext },
): { maskedFiles: string[]; maskedDirs: string[] } {
  const limit = opts?.limit ?? SUPER_MASK_WALK_LIMIT;
  const allMasks = [...new Set([...masks, ...SUPER_ALWAYS_MASKS])];
  const maskedFiles: string[] = [];
  const maskedDirs: string[] = [];
  let visited = 0;

  const walk = (absDir: string, relDir: string): void => {
    let entries;
    try {
      entries = readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      visited += 1;
      if (visited > limit) {
        const name = opts?.context?.projectName;
        const who = name ? `project "${name}"` : 'a granted project';
        throw new SuperError(
          'mask_walk_limit',
          `Super Agent cannot start: ${who} at ${root} has too many files and folders to scan for masked secrets ` +
            `(${visited.toLocaleString('en-US')} visited, limit ${limit.toLocaleString('en-US')}). ` +
            'Narrow the project root, mask large folders (e.g. .worktrees/), or prune generated caches. ' +
            'Build trees (target/, dist/, .venv*/) are skipped automatically but still count as one entry each.',
          { root, visited, limit, projectName: name },
        );
      }
      const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
      const abs = join(absDir, ent.name);
      const link = ent.isSymbolicLink();
      const dir = !link && ent.isDirectory();

      if (matchesSuperMask(rel, allMasks)) {
        if (dir) {
          maskedDirs.push(abs);
        } else {
          maskedFiles.push(abs);
        }
      }

      if (!dir) continue;
      if (pruneMaskWalkDir(ent.name)) {
        if (ent.name === '.git') {
          const cfg = join(abs, 'config');
          const cfgRel = `${rel}/config`;
          if (matchesSuperMask(cfgRel, allMasks)) {
            try {
              if (existsSync(cfg) && !lstatSync(cfg).isDirectory()) maskedFiles.push(cfg);
            } catch { /* missing */ }
          }
        }
        continue;
      }
      if (maskedDirs.includes(abs)) continue;
      walk(abs, rel);
    }
  };

  walk(root, '');
  return { maskedFiles, maskedDirs };
}
