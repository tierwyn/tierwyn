import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { PACKAGED } from '../../installSource.js';
import { resolveOnPath } from '../../discovery.js';

const require = createRequire(import.meta.url);

let bundledCache: string | undefined | false = false;
const pathVerCache = new Map<string, string | undefined>();
let loggedChoice = false;

function cmpSemver(a: string, b: string): number {
  const pa = a.split('.').map((n) => Number(n) || 0);
  const pb = b.split('.').map((n) => Number(n) || 0);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

function firstSemver(text: string): string | undefined {
  return text.match(/\d+\.\d+\.\d+/)?.[0];
}

export function bundledClaudeCliVersion(): string | undefined {
  if (bundledCache !== false) return bundledCache;
  try {
    const sdk = require.resolve('@anthropic-ai/claude-agent-sdk');
    const pkg = JSON.parse(readFileSync(join(dirname(sdk), 'package.json'), 'utf8')) as { version?: string };
    const patch = pkg.version?.split('.')[2];
    bundledCache = patch ? `2.1.${patch}` : undefined;
  } catch {
    bundledCache = undefined;
  }
  return bundledCache;
}

// ponytail: sync once per process; reuse versions.ts async probe if this ever lands on a hot path.
export function pathClaudeVersion(path: string): string | undefined {
  if (pathVerCache.has(path)) return pathVerCache.get(path);
  let ver: string | undefined;
  try {
    const out = execFileSync(path, ['--version'], { timeout: 3000, encoding: 'utf8' });
    ver = firstSemver(out);
  } catch {
    // missing binary / timeout / non-zero
  }
  pathVerCache.set(path, ver);
  return ver;
}

function logChoice(
  kind: 'path' | 'bundled',
  path: string | undefined,
  pathVer: string | undefined,
  bundled: string | undefined,
): void {
  if (loggedChoice) return;
  loggedChoice = true;
  if (kind === 'path' && path) {
    console.log(`[claude-code] CLI: path ${path} (${pathVer ?? 'unknown'}) vs bundled ${bundled ?? 'unknown'}`);
  } else {
    console.log(`[claude-code] CLI: bundled ${bundled ?? 'unknown'} vs path ${path ?? 'none'} (${pathVer ?? 'unknown'})`);
  }
}

export function claudeExecutableOpt(
  packaged = PACKAGED,
  resolve = resolveOnPath,
  versionOf = pathClaudeVersion,
  bundled = bundledClaudeCliVersion(),
  env: NodeJS.ProcessEnv = process.env,
): { pathToClaudeCodeExecutable?: string } {
  const path = resolve('claude');
  if (packaged) return path ? { pathToClaudeCodeExecutable: path } : {};

  const force = env.TIERWYN_CLAUDE_CLI;
  const pathVer = path && force !== 'bundled' ? versionOf(path) : undefined;
  const pickPath =
    force === 'path' ||
    (force !== 'bundled' && !!path && !!pathVer && !!bundled && cmpSemver(pathVer, bundled) >= 0);
  if (pickPath && path) {
    logChoice('path', path, pathVer, bundled);
    return { pathToClaudeCodeExecutable: path };
  }
  logChoice('bundled', path, pathVer, bundled);
  return {};
}

/**
 * SDK `mcpServersDelivery: 'initialize'` requires the bundled CLI or a PATH CLI
 * at least as new as the bundled CLI (older CLIs fail at startup). Reuses the
 * cached `pathClaudeVersion` probe so unpackaged paths do not re-probe.
 */
export function claudeSupportsInitializeMcp(
  execOpt: { pathToClaudeCodeExecutable?: string },
  versionOf = pathClaudeVersion,
  bundled: string | null | undefined = bundledClaudeCliVersion(),
): boolean {
  const path = execOpt.pathToClaudeCodeExecutable;
  if (!path) return true;
  const pathVer = versionOf(path);
  return !!pathVer && !!bundled && cmpSemver(pathVer, bundled) >= 0;
}
