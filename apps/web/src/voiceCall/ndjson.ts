/** Parse an NDJSON Response body into objects, one line at a time. */
export async function* readNdjson<T>(res: Response): AsyncGenerator<T> {
  const reader = res.body?.getReader();
  if (!reader) {
    const text = await res.text();
    for (const line of text.split('\n')) {
      const t = line.trim();
      if (t) yield JSON.parse(t) as T;
    }
    return;
  }
  const dec = new TextDecoder();
  let buf = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      buf += dec.decode();
      break;
    }
    buf += dec.decode(value, { stream: true });
    let nl = buf.indexOf('\n');
    while (nl >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) yield JSON.parse(line) as T;
      nl = buf.indexOf('\n');
    }
  }
  const tail = buf.trim();
  if (tail) yield JSON.parse(tail) as T;
}

export type VoiceCallNdjson =
  | { t: 'heard'; text: string }
  | { t: 'decision'; forward: boolean; text: string; wait?: true; reading?: string; readOnly?: true; btwId?: string; confirm?: true; cancelSend?: true; ignored?: true }
  | { t: 'say'; text: string }
  | { t: 'done' }
  | { t: 'dropped' }
  | { t: 'error'; message: string };
