import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import Database from 'better-sqlite3';
import { runMigrations } from '../db/migrate.js';
import { migrations } from '../db/migrations/index.js';
import { seedDefaultSettings } from '../db/seed.js';
import { createProject } from '../repositories/projects.js';
import { createConversation } from '../repositories/conversations.js';
import type { FrontBackend, FrontTurnInput } from '../voiceCall/backend.js';
import { registerVoiceCallRoutes } from './voiceCall.js';

function scriptedBackend(
  script: string[] | ((input: FrontTurnInput) => string[] | Promise<string[]>),
  opts: { gate?: Promise<void>; onAbort?: () => void } = {},
): FrontBackend & { inputs: FrontTurnInput[]; closed: boolean } {
  const inputs: FrontTurnInput[] = [];
  let closed = false;
  const backend: FrontBackend & { inputs: FrontTurnInput[]; closed: boolean } = {
    inputs,
    get closed() { return closed; },
    async *streamReply(input, signal) {
      inputs.push(input);
      if (opts.gate) await opts.gate;
      if (signal.aborted) {
        opts.onAbort?.();
        return;
      }
      const parts = typeof script === 'function' ? await script(input) : script;
      for (const p of parts) {
        if (signal.aborted) {
          opts.onAbort?.();
          return;
        }
        yield p;
      }
    },
    async close() { closed = true; },
  };
  return backend;
}

async function listen(app: express.Express): Promise<{ base: string; close: () => Promise<void> }> {
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.on('listening', r));
  const port = (server.address() as { port: number }).port;
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise((r) => server.close(() => r())),
  };
}

async function readNdjson(res: Response): Promise<unknown[]> {
  const text = await res.text();
  return text.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as unknown);
}

describe('voice-call routes', () => {
  let db: Database.Database;
  let dataDir: string;
  let cid: string;
  let backends: ReturnType<typeof scriptedBackend>[];

  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db, migrations);
    seedDefaultSettings(db);
    dataDir = mkdtempSync(join(tmpdir(), 'voice-call-rt-'));
    const project = createProject(db, { name: 'p', rootPath: '/tmp/p' });
    cid = createConversation(db, { projectId: project.id, title: 'c' }).id;
    backends = [];
  });

  afterEach(() => {
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  function appWith(
    backend: ReturnType<typeof scriptedBackend>,
    extra?: Partial<Parameters<typeof registerVoiceCallRoutes>[1]>,
  ): express.Express {
    backends.push(backend);
    const app = express();
    app.use(express.json());
    registerVoiceCallRoutes(app, {
      getDb: () => db,
      dataDir,
      createBackend: () => backend,
      transcribe: async () => ({ text: 'run the tests please' }),
      idleMs: extra?.idleMs ?? 60_000,
      ...extra,
    });
    return app;
  }

  it('start → hello NDJSON: decision then say then done', async () => {
    const backend = scriptedBackend(['N\nI am here and ready.\n']);
    const app = appWith(backend);
    const { base, close } = await listen(app);
    try {
      const start = await fetch(`${base}/voice-call/start`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ conversationId: cid }),
      });
      expect(start.status).toBe(200);
      const { callId } = await start.json() as { callId: string };
      expect(callId).toBeTruthy();

      const turn = await fetch(`${base}/voice-call/${callId}/turn`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'hello' }),
      });
      expect(turn.status).toBe(200);
      expect(turn.headers.get('content-type')).toMatch(/ndjson/);
      const lines = await readNdjson(turn);
      expect(lines[0]).toEqual({ t: 'decision', forward: false, text: '' });
      expect(lines.some((l) => (l as { t: string }).t === 'say')).toBe(true);
      expect(lines.at(-1)).toEqual({ t: 'done' });
      expect(backend.inputs[0]?.kind).toBe('hello');
    } finally {
      await close();
    }
  });

  it('utterance NDJSON order is heard → decision → say → done', async () => {
    const backend = scriptedBackend(['F\nOn it, sending that along now.\n']);
    const app = appWith(backend);
    const { base, close } = await listen(app);
    try {
      const { callId } = await (await fetch(`${base}/voice-call/start`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ conversationId: cid }),
      })).json() as { callId: string };

      const fd = new FormData();
      fd.append('audio', new Blob([Buffer.from('RIFF')], { type: 'audio/wav' }), 'u.wav');
      const turn = await fetch(`${base}/voice-call/${callId}/turn`, { method: 'POST', body: fd });
      const lines = await readNdjson(turn);
      expect(lines[0]).toEqual({ t: 'heard', text: 'run the tests please' });
      expect(lines[1]).toEqual({
        t: 'decision',
        forward: true,
        text: 'run the tests please',
      });
      expect((lines[2] as { t: string }).t).toBe('say');
      expect(lines.at(-1)).toEqual({ t: 'done' });
    } finally {
      await close();
    }
  });

  it('dropped path skips the front backend', async () => {
    const backend = scriptedBackend(['N\nnope']);
    const app = appWith(backend, {
      transcribe: async () => ({ text: 'thank you.' }),
    });
    const { base, close } = await listen(app);
    try {
      const { callId } = await (await fetch(`${base}/voice-call/start`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ conversationId: cid }),
      })).json() as { callId: string };
      const fd = new FormData();
      fd.append('audio', new Blob([Buffer.alloc(16)]), 'u.wav');
      const turn = await fetch(`${base}/voice-call/${callId}/turn`, { method: 'POST', body: fd });
      expect(await readNdjson(turn)).toEqual([{ t: 'dropped' }]);
      expect(backend.inputs).toHaveLength(0);
    } finally {
      await close();
    }
  });

  it('Bearer is operator-only 403', async () => {
    const backend = scriptedBackend(['N\nhi']);
    const app = appWith(backend);
    const { base, close } = await listen(app);
    try {
      const r = await fetch(`${base}/voice-call/start`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer not-a-cookie',
        },
        body: JSON.stringify({ conversationId: cid }),
      });
      expect(r.status).toBe(403);
      expect(await r.json()).toEqual({ error: 'operator only' });
    } finally {
      await close();
    }
  });

  it('a second concurrent turn waits for the first', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const backend = scriptedBackend(['N\nThe first reply is ready now.\n'], { gate });
    const app = appWith(backend);
    const { base, close } = await listen(app);
    try {
      const { callId } = await (await fetch(`${base}/voice-call/start`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ conversationId: cid }),
      })).json() as { callId: string };

      const first = fetch(`${base}/voice-call/${callId}/turn`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'hello' }),
      });
      await viWait(() => backend.inputs.length === 1);
      const second = fetch(`${base}/voice-call/${callId}/turn`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'report' }),
      });
      await new Promise((r) => setTimeout(r, 30));
      expect(backend.inputs).toHaveLength(1);
      release();
      const [a, b] = await Promise.all([first, second]);
      expect(a.status).toBe(200);
      expect(b.status).toBe(200);
      expect(backend.inputs).toHaveLength(2);
      expect(backend.inputs[1]?.kind).toBe('report');
    } finally {
      await close();
    }
  });

  it('abort mid-stream closes the backend iterator', async () => {
    let aborted = false;
    const backend: FrontBackend & { inputs: FrontTurnInput[]; closed: boolean } = {
      inputs: [],
      closed: false,
      async *streamReply(input, signal) {
        this.inputs.push(input);
        yield 'N\n';
        yield 'Hold on while I check that status for you.';
        await new Promise<void>((resolve) => {
          if (signal.aborted) {
            aborted = true;
            resolve();
            return;
          }
          signal.addEventListener('abort', () => {
            aborted = true;
            resolve();
          }, { once: true });
        });
      },
      async close() { this.closed = true; },
    };
    const app = express();
    app.use(express.json());
    registerVoiceCallRoutes(app, {
      getDb: () => db,
      dataDir,
      createBackend: () => backend,
      transcribe: async () => ({ text: 'hello' }),
    });
    const { base, close } = await listen(app);
    try {
      const { callId } = await (await fetch(`${base}/voice-call/start`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ conversationId: cid }),
      })).json() as { callId: string };

      const ac = new AbortController();
      const turn = await fetch(`${base}/voice-call/${callId}/turn`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'hello' }),
        signal: ac.signal,
      });
      const reader = turn.body!.getReader();
      await reader.read();
      await viWait(() => backend.inputs.length === 1);
      ac.abort();
      await reader.cancel().catch(() => undefined);
      await viWait(() => aborted);
      expect(aborted).toBe(true);
    } finally {
      await close();
    }
  });

  it('idle teardown ends the call', async () => {
    const backend = scriptedBackend(['N\nhi']);
    const app = appWith(backend, { idleMs: 40 });
    const { base, close } = await listen(app);
    try {
      const { callId } = await (await fetch(`${base}/voice-call/start`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ conversationId: cid }),
      })).json() as { callId: string };
      await new Promise((r) => setTimeout(r, 80));
      const turn = await fetch(`${base}/voice-call/${callId}/turn`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'hello' }),
      });
      expect(turn.status).toBe(404);
      expect(backend.closed).toBe(true);
    } finally {
      await close();
    }
  });

  it('a second start ends the first call', async () => {
    const firstBackend = scriptedBackend(['N\none']);
    const secondBackend = scriptedBackend(['N\ntwo']);
    const app = express();
    app.use(express.json());
    let n = 0;
    registerVoiceCallRoutes(app, {
      getDb: () => db,
      dataDir,
      createBackend: () => (n++ === 0 ? firstBackend : secondBackend),
    });
    const { base, close } = await listen(app);
    try {
      const a = await (await fetch(`${base}/voice-call/start`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ conversationId: cid }),
      })).json() as { callId: string };
      const b = await (await fetch(`${base}/voice-call/start`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ conversationId: cid }),
      })).json() as { callId: string };
      expect(a.callId).not.toBe(b.callId);
      expect(firstBackend.closed).toBe(true);
      const stale = await fetch(`${base}/voice-call/${a.callId}/end`, { method: 'POST' });
      expect(stale.status).toBe(404);
    } finally {
      await close();
    }
  });
});

async function viWait(pred: () => boolean, timeoutMs = 1000): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 10));
  }
}
