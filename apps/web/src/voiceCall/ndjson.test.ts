import { describe, expect, it } from 'vitest';
import { readNdjson } from './ndjson.js';

describe('readNdjson', () => {
  it('yields one object per line from a text body', async () => {
    const res = new Response('{"t":"heard","text":"hi"}\n{"t":"done"}\n', {
      headers: { 'content-type': 'application/x-ndjson' },
    });
    const rows = [];
    for await (const row of readNdjson<{ t: string }>(res)) rows.push(row);
    expect(rows).toEqual([{ t: 'heard', text: 'hi' }, { t: 'done' }]);
  });

  it('flushes a final decoder chunk that has no trailing newline', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode('{"t":"done"}'));
        c.close();
      },
    });
    const rows = [];
    for await (const row of readNdjson<{ t: string }>(new Response(stream))) rows.push(row);
    expect(rows).toEqual([{ t: 'done' }]);
  });
});
