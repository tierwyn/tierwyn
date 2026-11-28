import { spawn as nodeSpawn, type ChildProcess } from 'child_process';
import { basename, dirname } from 'path';
import { buildChildEnv } from '../../childEnv.js';
import { CodexRpc } from './protocol.js';
import type { CodexUsageSpawnFn } from './probeUsage.js';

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
  opts: { filePath?: string; spawnFn?: CodexUsageSpawnFn; timeoutMs?: number } = {},
): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const env = buildChildEnv(undefined, undefined, 'codex');
  if (opts.filePath && basename(opts.filePath) === 'config.toml') {
    // ponytail: codex-cli 0.171.0 config/batchWrite rejects any filePath outside
    // CODEX_HOME/config.toml with configLayerReadonly ("Only writes to the user
    // config are allowed"). Pointing CODEX_HOME at dirname(filePath) lets
    // project-scope writes (<root>/.codex/config.toml) use codex's own 0600 TOML writer.
    env.CODEX_HOME = dirname(opts.filePath);
  }
  const spawnFn: CodexUsageSpawnFn = opts.spawnFn ?? (
    (cmd, args, o) => nodeSpawn(cmd, args, { ...o, stdio: ['pipe', 'pipe', 'pipe'], env })
  );

  let child: ChildProcess;
  try {
    child = spawnFn('codex', ['app-server'], {});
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
          ...(opts.filePath ? { filePath: opts.filePath } : {}),
        });
        finish();
      } catch (err) {
        finish(err instanceof Error ? err : new Error(String(err)));
      }
    })();
  });
}
