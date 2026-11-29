import { describe, it, expect } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { tmpdir } from 'os';
import { fileURLToPath } from 'url';
import Database from 'better-sqlite3';
import {
  cursorChatStorePath,
  parseCursorContextUsage,
  readCursorContextUsage,
} from './contextUsage.js';

function varint(n: number): Buffer {
  const out: number[] = [];
  let x = n;
  while (x >= 0x80) { out.push((x & 0x7f) | 0x80); x = Math.floor(x / 128); }
  out.push(x);
  return Buffer.from(out);
}
function vField(no: number, n: number): Buffer { return Buffer.concat([varint((no << 3) | 0), varint(n)]); }
function bField(no: number, bytes: Buffer): Buffer { return Buffer.concat([varint((no << 3) | 2), varint(bytes.length), bytes]); }
function category(id: string, label: string, tokens: number): Buffer {
  return Buffer.concat([bField(1, Buffer.from(id)), bField(2, Buffer.from(label)), vField(3, tokens)]);
}
function snapshot(total: number, max: number, ...cats: Buffer[]): Buffer {
  return Buffer.concat([vField(1, total), vField(2, max), ...cats.map((c) => bField(3, c))]);
}
function record(snap: Buffer): Buffer { return bField(5, bField(3, snap)); }

function fixture(): Buffer {
  const text = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'context-snapshot-2026.11.22.b64'),
    'utf-8',
  );
  return Buffer.from(text.replace(/\s+/g, ''), 'base64');
}

describe('parseCursorContextUsage', () => {
  it('parses the captured 2026.11.22 snapshot record (field path 5 → 3)', () => {
    expect(parseCursorContextUsage(fixture())).toEqual({
      totalTokens: 16130, contextWindowSize: 256000,
      categories: [
        { id: 'system_prompt', label: 'System prompt', tokens: 1082 },
        { id: 'tools', label: 'Tool definitions', tokens: 3867 },
        { id: 'rules', label: 'Rules', tokens: 1985 },
        { id: 'skills', label: 'Skills', tokens: 5218 },
        { id: 'mcp', label: 'MCP & dynamic tools', tokens: 1485 },
        { id: 'subagents', label: 'Subagent definitions', tokens: 1033 },
        { id: 'summarized_conversation', label: 'Summarized conversation', tokens: 0 },
        { id: 'conversation', label: 'Conversation', tokens: 1460 },
      ],
    });
  });

  it('uses the larger of the CLI total and the category sum', () => {
    expect(parseCursorContextUsage(record(snapshot(100, 1000, category('a', 'A', 90), category('b', 'B', 60))))?.totalTokens).toBe(150);
  });

  it('keeps a zero window as unknown instead of guessing', () => {
    expect(parseCursorContextUsage(record(snapshot(16130, 0, category('a', 'A', 10))))?.contextWindowSize).toBe(0);
  });

  it('ignores JSON message blobs, truncated buffers and look-alike submessages', () => {
    expect(parseCursorContextUsage(Buffer.from('{"role":"assistant","content":[]}'))).toBeNull();
    expect(parseCursorContextUsage(fixture().subarray(0, 300))).toBeNull();
    // field 1 is a string (a message record), not the usage total
    expect(parseCursorContextUsage(bField(5, bField(3, Buffer.concat([bField(1, Buffer.from('x')), vField(2, 5), bField(3, category('a', 'A', 1))]))))).toBeNull();
  });
});

describe('cursorChatStorePath', () => {
  it('cursorChatStorePath finds <home>/chats/<hash>/<sessionId>/store.db', () => {
    const home = mkdtempSync(join(tmpdir(), 'cursor-home-'));
    const store = join(home, 'chats', 'abc', 'sess-1', 'store.db');
    mkdirSync(dirname(store), { recursive: true });
    writeFileSync(store, '');
    expect(cursorChatStorePath(home, 'sess-1')).toBe(store);
    expect(cursorChatStorePath(home, '')).toBeNull();
    expect(cursorChatStorePath(home, 'missing-sid')).toBeNull();
    expect(cursorChatStorePath(join(tmpdir(), 'no-such-cursor-home'), 'sess-1')).toBeNull();
  });
});

describe('readCursorContextUsage', () => {
  it('readCursorContextUsage returns the newest snapshot by rowid and never throws', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'cursor-store-'));
    const path = join(tmp, 'store.db');
    const db = new Database(path);
    db.exec('CREATE TABLE blobs (id TEXT PRIMARY KEY, data BLOB)');
    const insert = db.prepare('INSERT INTO blobs (id, data) VALUES (?, ?)');
    insert.run('1', Buffer.from('{"role":"assistant","content":[]}'));
    insert.run('2', record(snapshot(16130, 256000, category('a', 'A', 10))));
    insert.run('3', record(snapshot(16281, 256000, category('a', 'A', 10))));
    db.close();

    expect(readCursorContextUsage(path)?.totalTokens).toBe(16281);
    expect(readCursorContextUsage(join(tmp, 'missing.db'))).toBeNull();
    const garbagePath = join(tmp, 'garbage.db');
    writeFileSync(garbagePath, 'not a database');
    expect(readCursorContextUsage(garbagePath)).toBeNull();
  });
});
