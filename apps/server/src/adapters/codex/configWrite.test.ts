import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'events';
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
    const mock = makeMockAppServer((id, _params, stdout) => {
      stdout.write(JSON.stringify({ id, result: { status: 'ok', filePath: '/tmp/proj/.codex/config.toml' } }) + '\n');
    });
    const spawnCalls: Array<{ cmd: string; args: string[] }> = [];

    await codexConfigBatchWrite(
      [{ keyPath: 'mcp_servers.demo', value: { command: 'npx', args: ['-y', 'demo'] }, mergeStrategy: 'replace' }],
      {
        filePath: '/tmp/proj/.codex/config.toml',
        spawnFn: (cmd, args) => {
          spawnCalls.push({ cmd, args });
          return mock.child;
        },
      },
    );

    expect(spawnCalls).toEqual([{ cmd: 'codex', args: ['app-server'] }]);
    const writeReq = mock.sent.find((m) => m.method === 'config/batchWrite');
    expect(writeReq?.params).toEqual({
      edits: [
        { keyPath: 'mcp_servers.demo', value: { command: 'npx', args: ['-y', 'demo'] }, mergeStrategy: 'replace' },
      ],
      filePath: '/tmp/proj/.codex/config.toml',
    });
    expect(mock.killed).toBe(true);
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
