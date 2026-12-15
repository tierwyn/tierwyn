/**
 * C18: at session start in a git cwd, append `/.tierwyn/` and `/.worktrees/` to the
 * common dir's `info/exclude` if missing (a `.worktrees/<name>` checkout would otherwise
 * stage as an embedded repo on `git add -A`). Idempotent. Never touches the tracked `.gitignore`.
 * Uses `--git-common-dir`: git reads `info/exclude` there, not in a linked worktree's git dir.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { isAbsolute, join } from 'path';
import { gitSync } from './gitExec.js';
import { isGitRepo } from '../worktree.js';

const EXCLUDE_LINES = ['/.tierwyn/', '/.worktrees/'];

export function ensureProjectStateGitExclude(cwd: string): void {
  if (!cwd || !isGitRepo(cwd)) return;
  let gitDir: string;
  try {
    gitDir = gitSync(cwd, ['rev-parse', '--git-common-dir'], { skipConfigScan: true }).trim();
  } catch {
    return;
  }
  if (!gitDir) return;
  const absGitDir = isAbsolute(gitDir) ? gitDir : join(cwd, gitDir);
  const infoDir = join(absGitDir, 'info');
  const excludePath = join(infoDir, 'exclude');
  try {
    mkdirSync(infoDir, { recursive: true });
    const existing = existsSync(excludePath) ? readFileSync(excludePath, 'utf8') : '';
    const have = new Set(existing.split(/\r?\n/).map((l) => l.trim()));
    const missing = EXCLUDE_LINES.filter((l) => !have.has(l));
    if (missing.length === 0) return;
    const sep = existing.length === 0 || existing.endsWith('\n') ? '' : '\n';
    writeFileSync(excludePath, `${existing}${sep}${missing.join('\n')}\n`);
  } catch {
    // best-effort — a missing exclude must never block a session
  }
}
