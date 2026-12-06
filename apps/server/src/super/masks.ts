import { existsSync, lstatSync, readdirSync } from 'fs';
import { join } from 'path';
import { SUPER_ALWAYS_MASKS, matchesSuperMask } from '@tierwyn/shared';
import { SuperError } from './errors.js';

export const SUPER_MASK_WALK_LIMIT = 50_000;

export function collectMaskedPaths(
  root: string,
  masks: readonly string[],
  opts?: { limit?: number },
): { maskedFiles: string[]; maskedDirs: string[] } {
  const limit = opts?.limit ?? SUPER_MASK_WALK_LIMIT;
  const allMasks = [...new Set([...masks, ...SUPER_ALWAYS_MASKS])];
  const maskedFiles: string[] = [];
  const maskedDirs: string[] = [];
  let visited = 0;

  const walk = (absDir: string, relDir: string): void => {
    let entries: ReturnType<typeof readdirSync>;
    try {
      entries = readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      visited += 1;
      if (visited > limit) throw new SuperError('mask_walk_limit');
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
      if (ent.name === 'node_modules') continue;
      if (ent.name === '.git') {
        const cfg = join(abs, 'config');
        const cfgRel = `${rel}/config`;
        if (matchesSuperMask(cfgRel, allMasks)) {
          try {
            if (existsSync(cfg) && !lstatSync(cfg).isDirectory()) maskedFiles.push(cfg);
          } catch { /* missing */ }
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
