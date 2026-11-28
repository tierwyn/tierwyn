import { spawn as nodeSpawn, type ChildProcess } from 'child_process';
import { randomBytes } from 'crypto';
import { constants as FS } from 'fs';
import { mkdtemp, open, readFile, rename, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { basename, dirname, join } from 'path';
import { buildChildEnv } from '../../childEnv.js';
import { CodexRpc } from './protocol.js';

export type CodexConfigSpawnFn = (
  cmd: string,
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv },
) => ChildProcess;

export interface CodexConfigEdit {
  keyPath: string;
  value: unknown;
  mergeStrategy: 'replace' | 'upsert';
}

const DEFAULT_TIMEOUT_MS = 10_000;

/**
 * Throwaway `codex app-server` → `initialize` → `config/batchWrite` → kill.
 * All config data (including any copied secrets) travels on stdin JSON-RPC,
 * never on argv. Rejects on JSON-RPC error, spawn/close failure, or timeout
 * and always kills the child process.
 */
export async function codexConfigBatchWrite(
  edits: CodexConfigEdit[],
  opts: { filePath?: string; spawnFn?: CodexConfigSpawnFn; timeoutMs?: number } = {},
): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const env = buildChildEnv(undefined, undefined, 'codex');

  let tmpCodexHome: string | undefined;
  let effectiveFilePath = opts.filePath;
  if (opts.filePath && basename(opts.filePath) === 'config.toml') {
    // ponytail: codex-cli 0.171.0 config/batchWrite rejects any filePath outside
    // CODEX_HOME/config.toml with configLayerReadonly ("Only writes to the user
    // config are allowed"). Use an isolated temp CODEX_HOME so codex app-server
    // does not leave state_*.sqlite / logs_*.sqlite / memories_*.sqlite in the
    // project's .codex/ directory, then copy config.toml back atomically (0600).
    tmpCodexHome = await mkdtemp(join(tmpdir(), 'tierwyn-codex-home-'));
    env.CODEX_HOME = tmpCodexHome;
    effectiveFilePath = join(tmpCodexHome, 'config.toml');
  }

  try {
    if (tmpCodexHome && opts.filePath && effectiveFilePath) {
      let existing: Buffer | null = null;
      try {
        const fh = await open(opts.filePath, FS.O_RDONLY | FS.O_NOFOLLOW);
        try {
          existing = await fh.readFile();
        } finally {
          await fh.close();
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
      if (existing !== null) {
        const fh = await open(effectiveFilePath, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL | FS.O_NOFOLLOW, 0o600);
        try {
          await fh.writeFile(existing);
        } finally {
          await fh.close();
        }
      }
    }

    const spawnFn: CodexConfigSpawnFn = opts.spawnFn ?? (
      (cmd, args, o) => nodeSpawn(cmd, args, { ...o, stdio: ['pipe', 'pipe', 'pipe'], env: o.env ?? env })
    );

    let child: ChildProcess;
    try {
      child = spawnFn('codex', ['app-server'], { env });
    } catch (err) {
      throw err instanceof Error ? err : new Error(String(err));
    }

    child.stdin?.on('error', () => {});
    child.stderr?.on('data', () => {});
    child.stderr?.on('error', () => {});
    if (!child.stdin || !child.stdout) {
      try { child.kill('SIGTERM'); } catch { /* already gone */ }
      throw new Error('codex app-server spawned without stdio pipes');
    }

    const rpc = new CodexRpc(child.stdin, child.stdout);
    let killed = false;
    const kill = () => {
      if (killed) return;
      killed = true;
      try { child.kill('SIGTERM'); } catch { /* already gone */ }
    };

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        rpc.drainPending('codex config/batchWrite finished');
        kill();
        if (err) reject(err);
        else resolve();
      };

      const timer = setTimeout(
        () => finish(new Error(`codex config/batchWrite timed out after ${timeoutMs}ms`)),
        timeoutMs,
      );
      child.on('error', (err) => finish(err instanceof Error ? err : new Error(String(err))));
      child.on('close', (code) => finish(new Error(`codex app-server exited before config/batchWrite completed (code ${code ?? 'null'})`)));

      void (async () => {
        try {
          await rpc.initialize();
          await rpc.send('config/batchWrite', {
            edits,
            ...(effectiveFilePath ? { filePath: effectiveFilePath } : {}),
          });
          finish();
        } catch (err) {
          finish(err instanceof Error ? err : new Error(String(err)));
        }
      })();
    });

    if (tmpCodexHome && opts.filePath && effectiveFilePath) {
      let updated: Buffer | null = null;
      try {
        updated = await readFile(effectiveFilePath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
      if (updated !== null) {
        const parent = dirname(opts.filePath);
        const atomicTmp = join(parent, `.${basename(opts.filePath)}.tierwyn-tmp-${randomBytes(8).toString('hex')}`);
        try {
          const fh = await open(atomicTmp, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL | FS.O_NOFOLLOW, 0o600);
          try {
            await fh.writeFile(updated);
          } finally {
            await fh.close();
          }
          await rename(atomicTmp, opts.filePath);
        } catch (err) {
          await rm(atomicTmp, { force: true }).catch(() => {});
          throw err;
        }
      }
    }
  } finally {
    if (tmpCodexHome) {
      await rm(tmpCodexHome, { recursive: true, force: true }).catch(() => {});
    }
  }
}
