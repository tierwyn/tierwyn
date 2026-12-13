import { statSync } from 'fs';
import os from 'os';
import path from 'path';

/**
 * File-backed OAuth token filenames used by `agy` when
 * `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` is set (under `~/.gemini/antigravity-cli`).
 */
export const AGY_FILE_TOKEN_NAMES = [
  'antigravity-oauth-token',
  'antigravity-oauth-token-unified-session',
] as const;

export const AGY_FILE_TOKEN_ENV_NAME = 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE';

export const AGY_SANDBOX_TOKEN_MISSING =
  'Sandboxed Antigravity needs a file-backed login token (the OS keyring is unreachable inside bwrap). '
  + 'Sign in via Settings → Agents → Antigravity → Log in (or Settings → Remote Hosts for a remote node), '
  + 'or run: AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy acp --login';

export function defaultAgyCliBase(home: string = os.homedir()): string {
  return path.join(home, '.gemini', 'antigravity-cli');
}

/** True when a non-empty file-backed Antigravity OAuth token exists under `cliBase`. */
export function hasAgyFileToken(cliBase: string = defaultAgyCliBase()): boolean {
  for (const name of AGY_FILE_TOKEN_NAMES) {
    try {
      const s = statSync(path.join(cliBase, name));
      if (s.isFile() && s.size > 0) return true;
    } catch {
      /* absent or unreadable */
    }
  }
  return false;
}

/** Return a shallow copy of `env` configured for file-backed Antigravity auth (no D-Bus). */
export function applyAgyFileTokenEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...env, [AGY_FILE_TOKEN_ENV_NAME]: '1' };
  delete next.DBUS_SESSION_BUS_ADDRESS;
  return next;
}
