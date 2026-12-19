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
});
