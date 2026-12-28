import { existsSync, lstatSync, readdirSync, realpathSync } from 'fs';
import { join } from 'path';
import { SUPER_ALWAYS_MASKS, matchesSuperMask } from '@tierwyn/shared';
import { gitSync } from '../git/gitExec.js';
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

/** Example/template files are never masked, even under broad patterns like `.env*`. */
export function isExampleMaskExempt(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.endsWith('.example') || lower.endsWith('.sample') || lower.endsWith('.template');
}

export function collectMaskedPaths(
  root: string,
  masks: readonly string[],
  opts?: {
    limit?: number;
    context?: CollectMaskedPathsContext;
    alwaysMasks?: readonly string[];
    ignoreGit?: boolean;
    errorPrefix?: string;
  },
): { maskedFiles: string[]; maskedDirs: string[] } {
  const limit = opts?.limit ?? SUPER_MASK_WALK_LIMIT;
  const alwaysMasks = opts?.alwaysMasks ?? SUPER_ALWAYS_MASKS;
  const allMasks = [...new Set([...masks, ...alwaysMasks])];
  if (allMasks.length === 0) return { maskedFiles: [], maskedDirs: [] };
  const ignoreGit = opts?.ignoreGit === true;
  const errorPrefix = opts?.errorPrefix ?? 'Coordinator cannot start';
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
        const who = name ? `project "${name}"` : (opts?.errorPrefix ? 'this project' : 'a granted project');
        throw new SuperError(
          'mask_walk_limit',
          `${errorPrefix}: ${who} at ${root} has too many files and folders to scan for masked secrets ` +
            `(${visited.toLocaleString('en-US')} visited, limit ${limit.toLocaleString('en-US')}). ` +
            'Narrow the project root, mask large folders (e.g. .worktrees/), or prune generated caches. ' +
            'Build trees (target/, dist/, .venv*/) are skipped automatically but still count as one entry each.',
          { root, visited, limit, projectName: name },
        );
      }
      if (ignoreGit && ent.name === '.git') continue;
      const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
      const abs = join(absDir, ent.name);
      const link = ent.isSymbolicLink();
      const dir = !link && ent.isDirectory();

      if ((dir || !isExampleMaskExempt(ent.name)) && matchesSuperMask(rel, allMasks)) {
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

export interface ProjectMaskInspection {
  maskedFiles: string[];
  maskedDirs: string[];
  maskedCount: number;
  trackedMatches: string[];
  limitError?: string;
}

const MAX_TRACKED_MATCHES = 50;

/** Inspect a project working tree for custom-sandbox mask matches and git-tracked matches. */
export function inspectProjectMasks(
  root: string,
  masks: readonly string[],
  opts?: { projectName?: string },
): ProjectMaskInspection {
  if (!masks.length) {
    return { maskedFiles: [], maskedDirs: [], maskedCount: 0, trackedMatches: [] };
  }
  let scanRoot = root;
  try {
    scanRoot = realpathSync(root);
  } catch {
    scanRoot = root;
  }
  let maskedFiles: string[];
  let maskedDirs: string[];
  try {
    const collected = collectMaskedPaths(scanRoot, masks, {
      alwaysMasks: [],
      ignoreGit: true,
      errorPrefix: 'Project sandbox cannot start',
      context: opts?.projectName ? { projectName: opts.projectName } : undefined,
    });
    maskedFiles = collected.maskedFiles;
    maskedDirs = collected.maskedDirs;
  } catch (e) {
    if (e instanceof SuperError && e.code === 'mask_walk_limit') {
      return {
        maskedFiles: [],
        maskedDirs: [],
        maskedCount: 0,
        trackedMatches: [],
        limitError: e.message,
      };
    }
    throw e;
  }

  const maskedCount = maskedFiles.length + maskedDirs.length;
  if (maskedCount === 0) {
    return { maskedFiles, maskedDirs, maskedCount: 0, trackedMatches: [] };
  }

  const fileSet = new Set(maskedFiles);
  const trackedMatches: string[] = [];
  try {
    const raw = gitSync(scanRoot, ['ls-files', '-z'], { skipConfigScan: true });
    if (raw) {
      for (const rel of raw.split('\0')) {
        if (!rel) continue;
        const abs = join(scanRoot, rel);
        if (fileSet.has(abs) || maskedDirs.some((d) => abs === d || abs.startsWith(d + '/'))) {
          trackedMatches.push(rel);
          if (trackedMatches.length >= MAX_TRACKED_MATCHES) break;
        }
      }
    }
  } catch {
    /* not a git repo or git unavailable */
  }

  return { maskedFiles, maskedDirs, maskedCount, trackedMatches };
}
