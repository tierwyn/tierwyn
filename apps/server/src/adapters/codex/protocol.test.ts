/**
 * protocol.test.ts — wire-level tests for CodexRpc over fake stdio streams.
 *
 * Run with:
 *   npx vitest run src/adapters/codex/protocol.test.ts   (from apps/server)
 */

import { describe, it, expect } from 'vitest';
import { PassThrough } from 'stream';
import { CodexRpc } from './protocol.js';

/** Collect every JSONL frame CodexRpc writes to the (fake) subprocess stdin. */
function frames(stdin: PassThrough): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  let buf = '';
  stdin.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf8');
    let nl = buf.indexOf('\n');
    while (nl >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) out.push(JSON.parse(line) as Record<string, unknown>);
      nl = buf.indexOf('\n');
    }
  });
  return out;
}

describe('CodexRpc.respondError', () => {
  it('writes a JSON-RPC error frame keyed by the request id', () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const rpc = new CodexRpc(stdin, stdout);
    const written = frames(stdin);

    rpc.respondError(42, -32601, 'tierwyn: unsupported server request attestation/generate');

    expect(written).toEqual([{
      jsonrpc: '2.0',
      id: 42,
      error: { code: -32601, message: 'tierwyn: unsupported server request attestation/generate' },
    }]);
  });

  it('accepts string ids (codex may send either)', () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const rpc = new CodexRpc(stdin, stdout);
    const written = frames(stdin);

    rpc.respondError('req-7', -32601, 'nope');

    expect(written[0].id).toBe('req-7');
    expect(written[0].error).toEqual({ code: -32601, message: 'nope' });
  });

  it('respond() still writes a result frame, never an error', () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const rpc = new CodexRpc(stdin, stdout);
    const written = frames(stdin);

    rpc.respond(1, { decision: 'accept' });

    expect(written).toEqual([{ jsonrpc: '2.0', id: 1, result: { decision: 'accept' } }]);
  });
});

describe('CodexRpc server→client request routing', () => {
  it('hands {id, method} lines to the onServerRequest handler with params as-is', () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const rpc = new CodexRpc(stdin, stdout);
    const seen: { method: string; id: unknown; params: unknown }[] = [];
    rpc.onServerRequest((method, id, params) => seen.push({ method, id, params }));

    stdout.write(JSON.stringify({ id: 5, method: 'item/permissions/requestApproval', params: { reason: 'x' } }) + '\n');
    stdout.write(JSON.stringify({ id: 6, method: 'attestation/generate' }) + '\n');
    stdout.write(JSON.stringify({ method: 'item/started', params: { item: { type: 'agentMessage' } } }) + '\n');

    expect(seen).toEqual([
      { method: 'item/permissions/requestApproval', id: 5, params: { reason: 'x' } },
      { method: 'attestation/generate', id: 6, params: undefined },
    ]);
  });
});
