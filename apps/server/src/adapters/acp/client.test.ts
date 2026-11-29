import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import type { SpawnOptions } from 'child_process';
import { AcpStdioClient } from './client.js';

function fakeChild(pid?: number) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const proc = new EventEmitter() as EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    pid?: number;
    kill: (s?: string) => void;
  };
  proc.stdin = stdin;
  proc.stdout = stdout;
  proc.stderr = stderr;
  if (pid !== undefined) proc.pid = pid;
  proc.kill = () => {};
  return proc;
}

function readWritten(stdin: PassThrough): Promise<Record<string, unknown>> {
  return new Promise((resolve) =>
    stdin.once('data', (d: Buffer) => resolve(JSON.parse(d.toString()))),
  );
}

describe('AcpStdioClient', () => {
  it('spawns bin with prefixArgs + subcommandArgs + args and detached option when configured', () => {
    const child = fakeChild(1001);
    const calls: Array<{ cmd: string; args: string[]; opts: SpawnOptions }> = [];
    const client = new AcpStdioClient({
      bin: 'opencode',
      subcommandArgs: ['acp'],
      agentType: 'opencode',
      detached: true,
      spawn: (cmd, args, opts) => {
        calls.push({ cmd, args, opts });
        return child as never;
      },
    });

    client.start({
      cwd: '/tmp/project',
      prefixArgs: ['--profile', 'dev'],
      args: ['--port', '0'],
      extraEnv: { OPENCODE_DISABLE_PROJECT_CONFIG: '1' },
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].cmd).toBe('opencode');
    expect(calls[0].args).toEqual(['--profile', 'dev', 'acp', '--port', '0']);
    expect(calls[0].opts.cwd).toBe('/tmp/project');
    expect(calls[0].opts.detached).toBe(true);
    expect(calls[0].opts.stdio).toEqual(['pipe', 'pipe', 'pipe']);
    expect(calls[0].opts.env?.OPENCODE_DISABLE_PROJECT_CONFIG).toBe('1');
    expect(calls[0].opts.env?.PWD).toBe('/tmp/project');
  });

  it('omits detached when not configured', () => {
    const child = fakeChild(1002);
    const calls: Array<{ opts: SpawnOptions }> = [];
    const client = new AcpStdioClient({
      bin: 'agy',
      subcommandArgs: ['acp'],
      agentType: 'antigravity',
      spawn: (_cmd, _args, opts) => {
        calls.push({ opts });
        return child as never;
      },
    });

    client.start({ cwd: '/tmp/agy' });

    expect(calls).toHaveLength(1);
    expect(calls[0].opts.detached).toBeUndefined();
  });

  it('resolves overlapping concurrent requests out of order', async () => {
    const child = fakeChild();
    const written: Array<Record<string, unknown>> = [];
    child.stdin.on('data', (d: Buffer) => {
      for (const line of d.toString().split('\n').filter(Boolean)) {
        written.push(JSON.parse(line));
      }
    });

    const client = new AcpStdioClient({
      bin: 'agy',
      subcommandArgs: ['acp'],
      agentType: 'antigravity',
      spawn: () => child as never,
    });
    client.start({});

    const p1 = client.request<{ tag: string }>('session/prompt', { n: 1 });
    const p2 = client.request<{ tag: string }>('session/prompt', { n: 2 });

    await new Promise((r) => setImmediate(r));
    expect(written).toHaveLength(2);
    const id1 = written[0].id as number;
    const id2 = written[1].id as number;
    expect(id1).not.toBe(id2);

    // Resolve the second request before the first
    child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: id2, result: { tag: 'second' } }) + '\n');
    await expect(p2).resolves.toEqual({ tag: 'second' });

    child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: id1, result: { tag: 'first' } }) + '\n');
    await expect(p1).resolves.toEqual({ tag: 'first' });
  });

  it('rejects pending requests with error code when agent returns JSON-RPC error', async () => {
    const child = fakeChild();
    const client = new AcpStdioClient({
      bin: 'opencode',
      subcommandArgs: ['acp'],
      agentType: 'opencode',
      spawn: () => child as never,
    });
    client.start({});

    const reqP = client.request('session/load', { sessionId: 's1' });
    child.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        error: { code: -32601, message: 'Method not found' },
      }) + '\n',
    );

    let caught: (Error & { code?: number }) | undefined;
    try {
      await reqP;
    } catch (err) {
      caught = err as Error & { code?: number };
    }
    expect(caught).toBeInstanceOf(Error);
    expect(caught?.message).toBe('Method not found');
    expect(caught?.code).toBe(-32601);
  });

  it('routes inbound requests to onRequest and writes JSON-RPC result on reply', async () => {
    const child = fakeChild();
    const received: Array<{ method: string; params: Record<string, unknown> }> = [];
    const client = new AcpStdioClient({
      bin: 'agy',
      subcommandArgs: ['acp'],
      agentType: 'antigravity',
      spawn: () => child as never,
      onRequest: (method, params, reply) => {
        received.push({ method, params });
        reply({ outcome: { outcome: 'selected', optionId: 'allow_once' } });
      },
    });
    client.start({});

    const writtenP = readWritten(child.stdin);
    child.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 42,
        method: 'session/request_permission',
        params: { sessionId: 's1', options: [{ optionId: 'allow_once' }] },
      }) + '\n',
    );

    const written = await writtenP;
    expect(received).toEqual([
      {
        method: 'session/request_permission',
        params: { sessionId: 's1', options: [{ optionId: 'allow_once' }] },
      },
    ]);
    expect(written).toEqual({
      jsonrpc: '2.0',
      id: 42,
      result: { outcome: { outcome: 'selected', optionId: 'allow_once' } },
    });
  });

  it('replies JSON-RPC -32601 for inbound requests when onRequest is omitted', async () => {
    const child = fakeChild();
    const client = new AcpStdioClient({
      bin: 'agy',
      subcommandArgs: ['acp'],
      agentType: 'antigravity',
      spawn: () => child as never,
    });
    client.start({});

    const writtenP = readWritten(child.stdin);
    child.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 7,
        method: 'fs/write_text_file',
        params: { path: '/tmp/x' },
      }) + '\n',
    );

    const written = await writtenP;
    expect(written).toEqual({
      jsonrpc: '2.0',
      id: 7,
      error: { code: -32601, message: 'method not supported: fs/write_text_file' },
    });
    expect(written.result).toBeUndefined();
  });

  it('passes fail to onRequest so adapters can reject unknown methods', async () => {
    const child = fakeChild();
    const client = new AcpStdioClient({
      bin: 'opencode',
      subcommandArgs: ['acp'],
      agentType: 'opencode',
      spawn: () => child as never,
      onRequest: (method, _params, reply, fail) => {
        if (method === 'session/request_permission') reply({ ok: true });
        else fail(-32601, `method not supported: ${method}`);
      },
    });
    client.start({});

    const writtenP = readWritten(child.stdin);
    child.stdout.write(
      JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'terminal/create', params: {} }) + '\n',
    );

    const written = await writtenP;
    expect(written).toEqual({
      jsonrpc: '2.0',
      id: 8,
      error: { code: -32601, message: 'method not supported: terminal/create' },
    });
  });

  it('emits notification events for method-only frames and fails pending requests on exit', async () => {
    const child = fakeChild();
    const client = new AcpStdioClient({
      bin: 'opencode',
      subcommandArgs: ['acp'],
      agentType: 'opencode',
      spawn: () => child as never,
    });
    const notifications: Array<{ method: string; params: Record<string, unknown> }> = [];
    const stderrChunks: string[] = [];
    const exits: Array<number | null> = [];
    client.on('notification', (n) => notifications.push(n));
    client.on('stderr', (s) => stderrChunks.push(s));
    client.on('exit', (code) => exits.push(code));
    client.start({});

    child.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk' } },
      }) + '\n',
    );
    child.stderr.write('warn: something\n');
    await new Promise((r) => setImmediate(r));

    expect(notifications).toEqual([
      {
        method: 'session/update',
        params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk' } },
      },
    ]);
    expect(stderrChunks.join('')).toContain('warn: something');

    const pendingReq = client.request('session/prompt', { sessionId: 's1' });
    child.emit('close', 1);

    await expect(pendingReq).rejects.toThrow(/opencode acp exited/);
    expect(exits).toEqual([1]);
    await expect(client.request('session/new', {})).rejects.toThrow(/opencode acp exited/);
  });

  it('kill terminates child without throwing when already exited', () => {
    const child = fakeChild(5150);
    const kills: string[] = [];
    child.kill = (s?: string) => {
      kills.push(s ?? '');
    };
    const client = new AcpStdioClient({
      bin: 'opencode',
      subcommandArgs: ['acp'],
      agentType: 'opencode',
      detached: true,
      spawn: () => child as never,
    });
    client.start({});

    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    try {
      client.kill();
      expect(killSpy).toHaveBeenCalledWith(-5150, 'SIGTERM');
    } finally {
      killSpy.mockRestore();
    }

    // Emit close so child is cleared, then kill() again must not throw
    child.emit('close', 0);
    expect(() => client.kill()).not.toThrow();
  });

  it('kill uses direct child.kill when detached is false and tolerates ESRCH', () => {
    const child = fakeChild(5151);
    child.kill = () => {
      const e = new Error('ESRCH') as NodeJS.ErrnoException;
      e.code = 'ESRCH';
      throw e;
    };
    const client = new AcpStdioClient({
      bin: 'agy',
      subcommandArgs: ['acp'],
      agentType: 'antigravity',
      detached: false,
      spawn: () => child as never,
    });
    client.start({});

    expect(() => client.kill()).not.toThrow();
  });
});
