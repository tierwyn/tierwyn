import { lstatSync, rmSync, unlinkSync } from 'fs';
import { join, resolve } from 'path';
import { ISOLATED_WORKSPACE_WIPE } from '@tierwyn/shared';

/** Leaf module: bwrap must not import isolatedLaunch (that graph reaches hub db). */
export function wipeSpaceConfig(space: string): void {
  const root = resolve(space);
  for (const name of ISOLATED_WORKSPACE_WIPE) {
    if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\') || name.includes('\0')) {
      continue;
    }
    const target = join(root, name);
    if (!target.startsWith(root + '/')) continue;
    let st;
    try {
      st = lstatSync(target);
    } catch {
      continue;
    }
    try {
      if (st.isSymbolicLink() || st.isFile()) unlinkSync(target);
      else if (st.isDirectory()) rmSync(target, { recursive: true, force: true });
    } catch {
      /* best-effort */
    }
  }
}
