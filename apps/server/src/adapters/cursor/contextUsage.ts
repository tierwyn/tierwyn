/**
 * The CLI's own per-request context accounting is persisted in
 * `~/.cursor/chats/<workspace-hash>/<sessionId>/store.db` (SQLite `blobs(id, data)`),
 * one snapshot per model call, newest = highest rowid. The snapshot is a protobuf
 * submessage at field path `5 → 3`: field 1 varint `totalUsedTokens`, field 2 varint
 * `maxTokens` (256000 for grok-4.6), field 3 repeated categories
 * `{1: id, 2: label, 3: estimatedTokens, 4: characterCount}`. It feeds the TUI
 * context tray (`src/utils/context-usage-tray-model.ts`, which uses
 * `max(total, Σ categories)`). Tokens are CLI estimates: 16130 estimated vs 16039
 * reported (0.6 %). `--output-format json` carries nothing extra; the transcript
 * JSONL and `meta.json` carry no usage.
 *
 * The reader is deliberately schema-tolerant because the store is undocumented.
 */
import { existsSync, readdirSync } from 'fs';
import { join } from 'path';
import { openAgentSqliteReadonly } from '../agentSqlite.js';

export interface CursorContextCategory { id: string; label: string; tokens: number }
export interface CursorContextSnapshot {
  /** CLI-estimated tokens occupying the next request: max(its total, Σ categories), as the TUI tray computes it. */
  totalTokens: number;
  /** CLI-reported window for the resolved variant (256000 for grok-4.6). 0 = unknown. */
  contextWindowSize: number;
  categories: CursorContextCategory[];
}

interface Field {
  no: number;
  wire: number;
  value: number | Buffer;
}

function asBuffer(blob: Uint8Array): Buffer {
  return Buffer.isBuffer(blob) ? blob : Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength);
}

function readVarint(buf: Buffer, i: number): { value: number; next: number } {
  let value = 0;
  let shift = 0;
  for (let n = 0; n < 10; n++) {
    if (i >= buf.length) throw new Error('overrun');
    const b = buf[i++];
    value += (b & 0x7f) * 2 ** shift;
    shift += 7;
    if ((b & 0x80) === 0) return { value, next: i };
  }
  throw new Error('varint too long');
}

function readFields(buf: Buffer): Field[] {
  const out: Field[] = [];
  let i = 0;
  while (i < buf.length) {
    const tag = readVarint(buf, i);
    i = tag.next;
    const no = tag.value >>> 3;
    const wire = tag.value & 7;
    if (no === 0) throw new Error('field 0');
    if (wire === 0) {
      const v = readVarint(buf, i);
      out.push({ no, wire, value: v.value });
      i = v.next;
    } else if (wire === 1) {
      if (i + 8 > buf.length) throw new Error('overrun');
      out.push({ no, wire, value: buf.subarray(i, i + 8) });
      i += 8;
    } else if (wire === 2) {
      const len = readVarint(buf, i);
      i = len.next;
      if (i + len.value > buf.length) throw new Error('overrun');
      out.push({ no, wire, value: buf.subarray(i, i + len.value) });
      i += len.value;
    } else if (wire === 5) {
      if (i + 4 > buf.length) throw new Error('overrun');
      out.push({ no, wire, value: buf.subarray(i, i + 4) });
      i += 4;
    } else {
      throw new Error('bad wire');
    }
  }
  return out;
}

function categoryOf(fields: Field[]): CursorContextCategory | null {
  const id = fields.find((f) => f.no === 1);
  const label = fields.find((f) => f.no === 2);
  const tokens = fields.find((f) => f.no === 3);
  if (!id || id.wire !== 2 || !Buffer.isBuffer(id.value)) return null;
  if (!label || label.wire !== 2 || !Buffer.isBuffer(label.value)) return null;
  if (tokens && (tokens.wire !== 0 || typeof tokens.value !== 'number')) return null;
  return {
    id: id.value.toString('utf8'),
    label: label.value.toString('utf8'),
    tokens: typeof tokens?.value === 'number' ? tokens.value : 0,
  };
}

function snapshotOf(fields: Field[]): CursorContextSnapshot | null {
  const f1 = fields.find((f) => f.no === 1);
  const f2 = fields.find((f) => f.no === 2);
  if (!f1 || f1.wire !== 0 || typeof f1.value !== 'number') return null;
  if (!f2 || f2.wire !== 0 || typeof f2.value !== 'number') return null;
  const categories: CursorContextCategory[] = [];
  for (const f of fields) {
    if (f.no !== 3 || f.wire !== 2 || !Buffer.isBuffer(f.value)) continue;
    let catFields: Field[];
    try { catFields = readFields(f.value); } catch { continue; }
    const cat = categoryOf(catFields);
    if (cat) categories.push(cat);
  }
  if (categories.length < 1) return null;
  const sum = categories.reduce((s, c) => s + c.tokens, 0);
  return {
    totalTokens: Math.max(f1.value, sum),
    contextWindowSize: f2.value,
    categories,
  };
}

function findSnapshot(buf: Buffer, depth: number): CursorContextSnapshot | null {
  if (depth > 6) return null;
  let fields: Field[];
  try { fields = readFields(buf); } catch { return null; }
  const snap = snapshotOf(fields);
  if (snap) return snap;
  if (depth === 6) return null;
  for (const f of fields) {
    if (f.wire !== 2 || !Buffer.isBuffer(f.value)) continue;
    if (f.value.length > 0 && f.value[0] === 0x7b) continue;
    const hit = findSnapshot(f.value, depth + 1);
    if (hit) return hit;
  }
  return null;
}

export function parseCursorContextUsage(blob: Uint8Array): CursorContextSnapshot | null {
  try {
    return findSnapshot(asBuffer(blob), 0);
  } catch {
    return null;
  }
}

export function cursorChatStorePath(cursorHome: string, nativeSessionId: string): string | null {
  if (!nativeSessionId) return null;
  const root = join(cursorHome, 'chats');
  try {
    for (const e of readdirSync(root)) {
      const candidate = join(root, e, nativeSessionId, 'store.db');
      if (existsSync(candidate)) return candidate;
    }
  } catch {
    return null;
  }
  return null;
}

export function readCursorContextUsage(storePath: string): CursorContextSnapshot | null {
  let db: ReturnType<typeof openAgentSqliteReadonly> | undefined;
  try {
    db = openAgentSqliteReadonly(storePath);
    const rows = db.prepare('SELECT data FROM blobs ORDER BY rowid DESC').all() as { data: Uint8Array }[];
    for (const row of rows) {
      if (!row.data) continue;
      const snap = parseCursorContextUsage(row.data);
      if (snap) return snap;
    }
    return null;
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}
