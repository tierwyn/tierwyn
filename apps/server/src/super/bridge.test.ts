import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import http from 'http';
import { createConnection, createServer, type Socket } from 'net';
import { existsSync, mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import type { AddressInfo } from 'net';
import { startSuperBridge, type SuperBridge } from './bridge.js';

function connectedPair(): Promise<{ local: Socket; remote: Socket }> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      const local = createConnection({ host: '127.0.0.1', port });
      server.once('connection', (remote) => {
        server.close();
        resolve({ local, remote });
      });
      local.once('error', reject);
    });
  });
}

function connectRequest(
  socketPath: string,
  target: string,
): Promise<{ status: number; socket?: Socket; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      socketPath,
      method: 'CONNECT',
      path: target,
    });
    req.on('connect', (res, socket) => {
      resolve({ status: res.statusCode ?? 0, socket, body: '' });
    });
    req.on('response', (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString() });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

function unixRequest(
  socketPath: string,
  method: string,
  path: string,
  headers: http.OutgoingHttpHeaders = {},
): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath, method, path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        resolve({
          status: res.statusCode ?? 0,
          body: Buffer.concat(chunks).toString(),
          headers: res.headers,
        });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

describe('startSuperBridge', () => {
  let runRoot: string;
  let bridge: SuperBridge | undefined;
  let hub: http.Server | undefined;
  let hubPort = 0;
  let lastAuth: string | undefined;
  let lastCookie: string | undefined;
  let lastFwd: string | undefined;

  beforeEach(async () => {
    runRoot = mkdtempSync(join(tmpdir(), 'tierwyn-super-br-'));
    lastAuth = undefined;
    lastCookie = undefined;
    lastFwd = undefined;
    const app = express();
    const atlas = (req: express.Request, res: express.Response) => {
      lastAuth = req.headers.authorization;
      lastCookie = req.headers.cookie;
      lastFwd = req.headers['x-forwarded-for'] as string | undefined;
      res.json({ ok: true });
    };
    app.get('/agent/super/atlas', atlas);
    app.post('/agent/super/atlas', atlas);
    app.get('/agent/usage', (_req, res) => { res.json({ usage: true }); });
    app.get('/agent/usage/:target', (req, res) => { res.json({ target: req.params.target }); });
    app.get('/agent/help/:topic', (req, res) => { res.json({ topic: req.params.topic }); });
    app.get('/agent/usage-admin', (_req, res) => { res.json({ leaked: true }); });
    app.post('/super/cards/:id/approve', (_req, res) => { res.json({ approved: true }); });
    hub = http.createServer(app);
    await new Promise<void>((r) => hub!.listen(0, '127.0.0.1', () => r()));
    hubPort = (hub.address() as AddressInfo).port;
  });

  afterEach(async () => {
    await bridge?.close();
    bridge = undefined;
    await new Promise<void>((r) => hub?.close(() => r()));
    hub = undefined;
    rmSync(runRoot, { recursive: true, force: true });
  });

  async function start(
    deps: Parameters<typeof startSuperBridge>[1] = {},
    allowHosts: string[] = ['api.anthropic.com', 'console.anthropic.com', 'platform.claude.com'],
  ) {
    bridge = await startSuperBridge(
      { sessionId: 'sess1', runRoot, hubPort, allowHosts },
      deps,
    );
    return bridge;
  }

  it('CONNECT to api.anthropic.com:443 returns 200 and pipes bytes both ways', async () => {
    const pair = await connectedPair();
    const b = await start({
      connect: () => pair.local,
      lookup: async () => '1.2.3.4',
    });
    const got = await connectRequest(b.proxySock, 'api.anthropic.com:443');
    expect(got.status).toBe(200);
    expect(got.socket).toBeTruthy();
    const echoed = new Promise<string>((resolve) => {
      pair.remote.once('data', (d) => resolve(d.toString()));
    });
    got.socket!.write('ping');
    expect(await echoed).toBe('ping');
    const back = new Promise<string>((resolve) => {
      got.socket!.once('data', (d) => resolve(d.toString()));
    });
    pair.remote.write('pong');
    expect(await back).toBe('pong');
    got.socket!.destroy();
    pair.local.destroy();
    pair.remote.destroy();
  });

  it('CONNECT to evil.example:443 is 403', async () => {
    const b = await start({
      connect: () => { throw new Error('must not connect'); },
      lookup: async () => '1.2.3.4',
    });
    const got = await connectRequest(b.proxySock, 'evil.example:443');
    expect(got.status).toBe(403);
  });

  it('startSuperBridge({allowHosts:["api.openai.com"]}) refuses api.anthropic.com and accepts api.openai.com', async () => {
    const pair = await connectedPair();
    const b = await start(
      {
        connect: () => pair.local,
        lookup: async () => '1.2.3.4',
      },
      ['api.openai.com'],
    );
    const denied = await connectRequest(b.proxySock, 'api.anthropic.com:443');
    expect(denied.status).toBe(403);
    const allowed = await connectRequest(b.proxySock, 'api.openai.com:443');
    expect(allowed.status).toBe(200);
    allowed.socket?.destroy();
    pair.local.destroy();
    pair.remote.destroy();
  });

  it('CONNECT to api.anthropic.com:80 is 403', async () => {
    const b = await start({
      connect: () => { throw new Error('must not connect'); },
      lookup: async () => '1.2.3.4',
    });
    const got = await connectRequest(b.proxySock, 'api.anthropic.com:80');
    expect(got.status).toBe(403);
  });

  it('CONNECT is 403 when lookup returns a private address', async () => {
    const b = await start({
      connect: () => { throw new Error('must not connect'); },
      lookup: async () => '10.0.0.5',
    });
    const got = await connectRequest(b.proxySock, 'api.anthropic.com:443');
    expect(got.status).toBe(403);
  });

  it('plain GET on proxy.sock is 405', async () => {
    const b = await start({ lookup: async () => '1.2.3.4' });
    const got = await unixRequest(b.proxySock, 'GET', '/');
    expect(got.status).toBe(405);
  });

  it('hub.sock GET /agent/super/atlas is forwarded with Authorization kept and Cookie stripped', async () => {
    const b = await start();
    const got = await unixRequest(b.hubSock, 'GET', '/agent/super/atlas', {
      Authorization: 'Bearer tok',
      Cookie: 'sid=secret',
      'X-Forwarded-For': '9.9.9.9',
    });
    expect(got.status).toBe(200);
    expect(JSON.parse(got.body)).toEqual({ ok: true });
    expect(lastAuth).toBe('Bearer tok');
    expect(lastCookie).toBeUndefined();
    expect(lastFwd).toBeUndefined();
  });

  it('hub.sock POST /super/cards/x/approve is 403', async () => {
    const b = await start();
    const got = await unixRequest(b.hubSock, 'POST', '/super/cards/x/approve');
    expect(got.status).toBe(403);
    expect(JSON.parse(got.body).error).toMatch(/not reachable/i);
  });

  it('hub.sock GET /settings/super is 403', async () => {
    const b = await start();
    const got = await unixRequest(b.hubSock, 'GET', '/settings/super');
    expect(got.status).toBe(403);
  });

  it('rejects dot-segment and percent-encoded traversal (F6)', async () => {
    const b = await start();
    for (const path of [
      '/agent/super/../../super/cards/x/approve',
      '/agent/super/%2e%2e/%2e%2e/super/cards/x/approve',
      '/agent/super/%2E%2E/../super/cards/x/approve',
    ]) {
      const got = await unixRequest(b.hubSock, 'POST', path);
      expect(got.status).toBe(403);
    }
  });

  it('GET /agent/usage is allowed; /agent/usage-admin and POST /agent/usage are not (F6)', async () => {
    const b = await start();
    expect((await unixRequest(b.hubSock, 'GET', '/agent/usage')).status).toBe(200);
    expect((await unixRequest(b.hubSock, 'GET', '/agent/usage/claude-code')).status).toBe(200);
    expect((await unixRequest(b.hubSock, 'GET', '/agent/usage-admin')).status).toBe(403);
    expect((await unixRequest(b.hubSock, 'POST', '/agent/usage')).status).toBe(403);
    expect((await unixRequest(b.hubSock, 'GET', '/agent/help/spawn')).status).toBe(200);
    expect((await unixRequest(b.hubSock, 'POST', '/agent/help/spawn')).status).toBe(403);
    expect((await unixRequest(b.hubSock, 'POST', '/agent/super/atlas')).status).toBe(200);
  });

  it('close() removes the run dir', async () => {
    const b = await start();
    expect(existsSync(b.runDir)).toBe(true);
    await b.close();
    expect(existsSync(b.runDir)).toBe(false);
    bridge = undefined;
  });
});
