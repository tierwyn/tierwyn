import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { PassThrough } from 'stream';
import type { ChildProcess } from 'child_process';
import { codexConfigBatchWrite } from './configWrite.js';

interface MockRpcChild {
  child: ChildProcess;
  sent: Array<{ id?: number; method?: string; params?: Record<string, unknown> }>;
  killed: boolean;
  stdout: PassThrough;
}

function makeMockAppServer(onBatchWrite: (id: number, params: Record<string, unknown>, stdout: PassThrough) => void): MockRpcChild {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const emitter = new EventEmitter();
  const sent: Array<{ id?: number; method?: string; params?: Record<string, unknown> }> = [];
  const state: MockRpcChild = {
    child: Object.assign(emitter, {
      stdin,
      stdout,
      stderr,
      kill: vi.fn(() => {
        state.killed = true;
        return true;
      }),
    }) as unknown as ChildProcess,
    sent,
    killed: false,
    stdout,
  };

  let buf = '';
  stdin.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl: number;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line) as { id?: number; method?: string; params?: Record<string, unknown> };
      sent.push(msg);
      if (msg.method === 'initialize' && msg.id !== undefined) {
        stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: 'test/0.171.0' } }) + '\n');
      } else if (msg.method === 'config/batchWrite' && msg.id !== undefined) {
        onBatchWrite(msg.id, msg.params ?? {}, stdout);
      }
    }
  });

  return state;
}

describe('codexConfigBatchWrite', () => {
  it('configWrite sends batchWrite edits on stdin and kills child', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'codex-cfg-test-'));
    const codexDir = join(dir, '.codex');
    mkdirSync(codexDir, { recursive: true });
    const targetPath = join(codexDir, 'config.toml');
    writeFileSync(targetPath, '# existing config\n[mcp_servers.old]\ncommand = "true"\n');

    let observedCodexHome: string | undefined;
    let copiedBeforeWrite: string | undefined;
    const mock = makeMockAppServer((id, params, stdout) => {
      const fp = String(params.filePath ?? '');
      copiedBeforeWrite = readFileSync(fp, 'utf8');
      // Simulate codex app-server updating config.toml AND dropping sqlite sidecars in CODEX_HOME
      writeFileSync(fp, copiedBeforeWrite + '\n[mcp_servers.demo]\ncommand = "npx"\n');
      writeFileSync(join(observedCodexHome!, 'state_5.sqlite'), 'sqlite-bytes');
      writeFileSync(join(observedCodexHome!, 'logs_1.sqlite'), 'log-bytes');
      stdout.write(JSON.stringify({ id, result: { status: 'ok', filePath: fp } }) + '\n');
    });
    const spawnCalls: Array<{ cmd: string; args: string[] }> = [];

    await codexConfigBatchWrite(
      [{ keyPath: 'mcp_servers.demo', value: { command: 'npx', args: ['-y', 'demo'] }, mergeStrategy: 'replace' }],
      {
        filePath: targetPath,
        spawnFn: (cmd, args, opts) => {
          spawnCalls.push({ cmd, args });
          observedCodexHome = opts.env?.CODEX_HOME;
          return mock.child;
        },
      },
    );

    expect(spawnCalls).toEqual([{ cmd: 'codex', args: ['app-server'] }]);
    expect(observedCodexHome).toBeTruthy();
    expect(observedCodexHome).not.toBe(codexDir);
    expect(copiedBeforeWrite).toContain('[mcp_servers.old]');

    const writeReq = mock.sent.find((m) => m.method === 'config/batchWrite');
    expect(writeReq?.params).toEqual({
      edits: [
        { keyPath: 'mcp_servers.demo', value: { command: 'npx', args: ['-y', 'demo'] }, mergeStrategy: 'replace' },
      ],
      filePath: join(observedCodexHome!, 'config.toml'),
    });
    expect(mock.killed).toBe(true);

    // Updated config.toml was copied back atomically with mode 0600, no sqlite sidecars leaked
    expect(readFileSync(targetPath, 'utf8')).toContain('[mcp_servers.demo]');
    expect(statSync(targetPath).mode & 0o777).toBe(0o600);
    expect(readdirSync(codexDir)).toEqual(['config.toml']);
    // Temp CODEX_HOME was cleaned up in finally
    expect(existsSync(observedCodexHome!)).toBe(false);
  });

  it('cleans up temp CODEX_HOME on error without modifying target config.toml', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'codex-cfg-err-'));
    const codexDir = join(dir, '.codex');
    mkdirSync(codexDir, { recursive: true });
    const targetPath = join(codexDir, 'config.toml');
    writeFileSync(targetPath, '[mcp_servers.keep]\ncommand = "true"\n');

    let observedCodexHome: string | undefined;
    const mock = makeMockAppServer((id, _params, stdout) => {
      stdout.write(JSON.stringify({ id, error: { code: -32600, message: 'write failed' } }) + '\n');
    });

    await expect(
      codexConfigBatchWrite(
        [{ keyPath: 'mcp_servers.bad', value: { command: 'false' }, mergeStrategy: 'replace' }],
        {
          filePath: targetPath,
          spawnFn: (_cmd, _args, opts) => {
            observedCodexHome = opts.env?.CODEX_HOME;
            return mock.child;
          },
        },
      ),
    ).rejects.toThrow(/write failed/);

    expect(observedCodexHome).toBeTruthy();
    expect(existsSync(observedCodexHome!)).toBe(false);
    expect(readFileSync(targetPath, 'utf8')).toBe('[mcp_servers.keep]\ncommand = "true"\n');
    expect(readdirSync(codexDir)).toEqual(['config.toml']);
  });

  it('omits filePath when not provided', async () => {
    const mock = makeMockAppServer((id, _params, stdout) => {
      stdout.write(JSON.stringify({ id, result: { status: 'ok' } }) + '\n');
    });

    await codexConfigBatchWrite(
      [{ keyPath: 'mcp_servers.demo', value: null, mergeStrategy: 'replace' }],
      { spawnFn: () => mock.child },
    );

    const writeReq = mock.sent.find((m) => m.method === 'config/batchWrite');
    expect(writeReq?.params).toEqual({
      edits: [{ keyPath: 'mcp_servers.demo', value: null, mergeStrategy: 'replace' }],
    });
    expect('filePath' in (writeReq?.params ?? {})).toBe(false);
    expect(mock.killed).toBe(true);
  });

  it('rejects on JSON-RPC error and kills child', async () => {
    const mock = makeMockAppServer((id, _params, stdout) => {
      stdout.write(JSON.stringify({ id, error: { code: -32600, message: 'Only writes to the user config are allowed' } }) + '\n');
    });

    await expect(
      codexConfigBatchWrite(
        [{ keyPath: 'mcp_servers.demo', value: { command: 'true' }, mergeStrategy: 'replace' }],
        { spawnFn: () => mock.child },
      ),
    ).rejects.toThrow(/Only writes to the user config are allowed/);
    expect(mock.killed).toBe(true);
  });

  it('rejects on timeout and kills child', async () => {
    const mock = makeMockAppServer(() => {
      // Never reply to config/batchWrite
    });

    await expect(
      codexConfigBatchWrite(
        [{ keyPath: 'mcp_servers.demo', value: { command: 'true' }, mergeStrategy: 'replace' }],
        { spawnFn: () => mock.child, timeoutMs: 40 },
      ),
    ).rejects.toThrow(/timed out/i);
    expect(mock.killed).toBe(true);
  });
});
