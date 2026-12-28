import { describe, it, expect, afterEach, vi } from 'vitest';
import http from 'http';
import { createConnection, createServer, type Socket } from 'net';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import type { AddressInfo } from 'net';
import { startNetBridge, type NetBridge } from './netBridge.js';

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

describe('startNetBridge Phase 3', () => {
  let runRoot: string;
  let bridge: NetBridge | undefined;
  const tmpDirs: string[] = [];

  afterEach(async () => {
    await bridge?.close();
    bridge = undefined;
    for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
    tmpDirs.length = 0;
  });

  it('plain HTTP GET through proxySock reaches the upstream with proxy-connection stripped', async () => {
    runRoot = mkdtempSync(join(tmpdir(), 'tierwyn-iso-br-'));
    tmpDirs.push(runRoot);

    const seen: { url?: string; proxyConnection?: string; host?: string } = {};
    const upstream = http.createServer((req, res) => {
      seen.url = req.url;
      seen.proxyConnection = req.headers['proxy-connection'] as string | undefined;
      seen.host = req.headers.host;
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', () => r()));
    const upPort = (upstream.address() as AddressInfo).port;
    const destIp = '192.168.1.50';
    let forwardedHost: string | undefined;

    bridge = await startNetBridge(
      {
        sessionId: 'http1',
        runRoot,
        hubPort: 1,
        egress: {
          network: {
            public: false,
            private: true,
            localRules: [{ dest: destIp, ports: String(upPort) }],
          },
          modelHosts: [],
        },
        hubPathAllow: [],
      },
      {
        lookup: async () => destIp,
        hubAddrs: new Set(['192.168.1.10']),
        httpRequest: (opts, cb) => {
          const o = typeof opts === 'object' && opts && !Array.isArray(opts) ? opts : {};
          forwardedHost = 'host' in o ? String(o.host ?? '') : undefined;
          return http.request({
            ...o,
            host: '127.0.0.1',
            hostname: '127.0.0.1',
            port: upPort,
          }, cb);
        },
      },
    );

    const got = await unixRequest(
      bridge.proxySock,
      'GET',
      `http://${destIp}:${upPort}/x`,
      { Host: `${destIp}:${upPort}`, 'Proxy-Connection': 'Keep-Alive' },
    );
    expect(got.status).toBe(200);
    expect(got.body).toBe('ok');
    expect(seen.url).toBe('/x');
    expect(seen.proxyConnection).toBeUndefined();
    expect(seen.host).toBe(`${destIp}:${upPort}`);
    expect(forwardedHost).toBe(destIp);

    await new Promise<void>((r) => upstream.close(() => r()));
  });

  it('plain HTTP Host is the URL authority, not the client Host header (I-1)', async () => {
    runRoot = mkdtempSync(join(tmpdir(), 'tierwyn-iso-host-'));
    tmpDirs.push(runRoot);

    const seen: { host?: string } = {};
    const upstream = http.createServer((req, res) => {
      seen.host = req.headers.host;
      res.writeHead(200);
      res.end('ok');
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', () => r()));
    const upPort = (upstream.address() as AddressInfo).port;
    const destIp = '192.168.1.50';

    bridge = await startNetBridge(
      {
        sessionId: 'http-host',
        runRoot,
        hubPort: 1,
        egress: {
          network: {
            public: false,
            private: true,
            localRules: [{ dest: destIp, ports: String(upPort) }],
          },
          modelHosts: [],
        },
        hubPathAllow: [],
      },
      {
        lookup: async () => destIp,
        hubAddrs: new Set(['192.168.1.10']),
        httpRequest: (opts, cb) => http.request({
          ...typeof opts === 'object' && opts && !Array.isArray(opts) ? opts : {},
          host: '127.0.0.1',
          hostname: '127.0.0.1',
          port: upPort,
        }, cb),
      },
    );

    const got = await unixRequest(
      bridge.proxySock,
      'GET',
      `http://${destIp}:${upPort}/x`,
      { Host: 'evil.lan' },
    );
    expect(got.status).toBe(200);
    expect(seen.host).toBe(`${destIp}:${upPort}`);

    await new Promise<void>((r) => upstream.close(() => r()));
  });

  it('plain HTTP deny returns 403 JSON { error, reason, host, port }', async () => {
    runRoot = mkdtempSync(join(tmpdir(), 'tierwyn-iso-deny-'));
    tmpDirs.push(runRoot);
    bridge = await startNetBridge(
      {
        sessionId: 'http-deny',
        runRoot,
        hubPort: 1,
        egress: { network: { public: false, private: false, localRules: [] }, modelHosts: [] },
        hubPathAllow: [],
      },
      { lookup: async () => '1.1.1.1', hubAddrs: new Set(['192.168.1.10']) },
    );
    const got = await unixRequest(bridge.proxySock, 'GET', 'http://example.com/x');
    expect(got.status).toBe(403);
    expect(JSON.parse(got.body)).toEqual({
      error: 'blocked',
      reason: 'public_off',
      host: 'example.com',
      port: 80,
    });
  });

  it('turnDenied() resets per turn and ignores non-hostname junk', async () => {
    runRoot = mkdtempSync(join(tmpdir(), 'tierwyn-iso-turn-'));
    tmpDirs.push(runRoot);
    bridge = await startNetBridge(
      {
        sessionId: 'turn-list',
        runRoot,
        hubPort: 1,
        egress: { network: { public: false, private: false, localRules: [] }, modelHosts: [] },
        hubPathAllow: [],
      },
      { lookup: async () => '1.1.1.1', hubAddrs: new Set(['192.168.1.10']) },
    );
    await unixRequest(bridge.proxySock, 'GET', 'http://example.com/x');
    expect(bridge.turnDenied()).toEqual(['example.com']);
    expect(bridge.turnBlocked()).toEqual(['example.com']);
    bridge.resetTurnDenied();
    expect(bridge.turnDenied()).toEqual([]);
    expect(bridge.turnBlocked()).toEqual([]);
  });

  it('turnBlocked() leaves out DNS lookup failures and resets each turn', async () => {
    runRoot = mkdtempSync(join(tmpdir(), 'tierwyn-iso-dns-'));
    tmpDirs.push(runRoot);
    bridge = await startNetBridge(
      {
        sessionId: 'dns-skip',
        runRoot,
        hubPort: 1,
        // Public on so typo.invalid reaches lookup() and fails with reason 'dns',
        // while blocked.lan resolves to a private IP and is refused by policy ('private_off').
        egress: { network: { public: true, private: false, localRules: [] }, modelHosts: [] },
        hubPathAllow: [],
      },
      {
        lookup: async (host) => {
          if (host === 'typo.invalid') throw new Error('ENOTFOUND');
          return '192.168.1.5';
        },
        hubAddrs: new Set(['192.168.1.10']),
      },
    );
    await unixRequest(bridge.proxySock, 'GET', 'http://typo.invalid/x');
    await unixRequest(bridge.proxySock, 'GET', 'http://blocked.lan/x');
    expect(bridge.turnDenied()).toEqual(['typo.invalid', 'blocked.lan']);
    expect(bridge.turnBlocked()).toEqual(['blocked.lan']);
    bridge.resetTurnDenied();
    expect(bridge.turnBlocked()).toEqual([]);
  });

  it.each(['refused', 'allowed'])('survives a client that drops a %s CONNECT before the reply', async (kind) => {
    runRoot = mkdtempSync(join(tmpdir(), 'tierwyn-iso-drop-'));
    tmpDirs.push(runRoot);
    const { local, remote } = await connectedPair();
    let looked!: () => void;
    let release!: () => void;
    const lookedUp = new Promise<void>((r) => { looked = r; });
    const gate = new Promise<void>((r) => { release = r; });
    bridge = await startNetBridge(
      { sessionId: 'drop', runRoot, hubPort: 1, egress: { hosts: ['ok.test'] }, hubPathAllow: [] },
      {
        lookup: async () => {
          looked();
          await gate;
          if (kind === 'refused') throw new Error('ENOTFOUND');
          return '93.184.216.34';
        },
        connect: () => local,
      },
    );
    const uncaught: Error[] = [];
    const onUncaught = (e: Error) => { uncaught.push(e); };
    // Vitest's own listeners would fail the run; swap them out to assert on the error instead.
    const prior = process.listeners('uncaughtException');
    process.removeAllListeners('uncaughtException');
    process.on('uncaughtException', onUncaught);
    try {
      const c = createConnection(bridge.proxySock);
      c.write('CONNECT ok.test:443 HTTP/1.1\r\nHost: ok.test\r\n\r\n');
      await lookedUp;
      c.destroy();
      await new Promise((r) => c.once('close', r));
      release();
      await new Promise((r) => setTimeout(r, 100));
      expect(uncaught).toEqual([]);
      // The upstream side must not be left open once the client is gone.
      if (kind === 'allowed') expect(local.destroyed).toBe(true);
    } finally {
      process.off('uncaughtException', onUncaught);
      for (const l of prior) process.on('uncaughtException', l);
      local.destroy();
      remote.destroy();
    }
  });

  it('survives an upstream error after the tunnel has already ended', async () => {
    runRoot = mkdtempSync(join(tmpdir(), 'tierwyn-iso-late-'));
    tmpDirs.push(runRoot);
    const { local, remote } = await connectedPair();
    // Unsent agent data keeps a real upstream socket alive past the site's close; the failed write then errors.
    local.allowHalfOpen = true;
    bridge = await startNetBridge(
      { sessionId: 'late', runRoot, hubPort: 1, egress: { hosts: ['ok.test'] }, hubPathAllow: [] },
      { lookup: async () => '93.184.216.34', connect: () => local },
    );
    const uncaught: Error[] = [];
    const onUncaught = (e: Error) => { uncaught.push(e); };
    const prior = process.listeners('uncaughtException');
    process.removeAllListeners('uncaughtException');
    process.on('uncaughtException', onUncaught);
    // allowHalfOpen: the agent keeps its side open after the upstream has finished.
    const c = createConnection({ path: bridge.proxySock, allowHalfOpen: true });
    let got = '';
    try {
      c.on('data', (d) => { got += String(d); });
      c.on('error', () => {});
      c.write('CONNECT ok.test:443 HTTP/1.1\r\nHost: ok.test\r\n\r\n');
      await new Promise((r) => c.once('data', r));
      const ended = new Promise((r) => c.once('end', r));
      remote.end();
      await ended;
      local.destroy(new Error('read ECONNRESET'));
      await new Promise((r) => setTimeout(r, 100));
      expect(uncaught).toEqual([]);
      // An HTTP error must never be written into an established tunnel.
      expect(got).not.toContain('502');
    } finally {
      process.off('uncaughtException', onUncaught);
      for (const l of prior) process.on('uncaughtException', l);
      c.destroy();
      local.destroy();
      remote.destroy();
    }
  });

  it('CONNECT to mapped hub address is 403 blocked_class (C-1)', async () => {
    runRoot = mkdtempSync(join(tmpdir(), 'tierwyn-iso-map-'));
    tmpDirs.push(runRoot);
    let connected = false;
    bridge = await startNetBridge(
      {
        sessionId: 'c1',
        runRoot,
        hubPort: 1,
        egress: {
          network: { public: false, private: true, localRules: [{ dest: 'private', ports: '*' }] },
          modelHosts: [],
        },
        hubPathAllow: [],
      },
      {
        lookup: async () => '::ffff:192.168.1.10',
        hubAddrs: new Set(['192.168.1.10']),
        connect: () => {
          connected = true;
          throw new Error('must not connect');
        },
      },
    );
    const raw = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const s = createConnection(bridge!.proxySock);
      let buf = '';
      s.on('data', (c) => { buf += c.toString(); });
      s.on('end', () => {
        const sep = buf.indexOf('\r\n\r\n');
        const head = sep >= 0 ? buf.slice(0, sep) : buf;
        const body = sep >= 0 ? buf.slice(sep + 4) : '';
        const status = Number(head.split(' ')[1]);
        resolve({ status, body });
      });
      s.on('error', reject);
      s.write('CONNECT [::ffff:192.168.1.10]:4173 HTTP/1.1\r\nHost: [::ffff:192.168.1.10]:4173\r\n\r\n');
    });
    expect(connected).toBe(false);
    expect(raw.status).toBe(403);
    expect(JSON.parse(raw.body)).toMatchObject({ error: 'blocked', reason: 'blocked_class' });
  });

  it('CONNECT under a { network } Local rule to a non-443 port is allowed', async () => {
    runRoot = mkdtempSync(join(tmpdir(), 'tierwyn-iso-nconn-'));
    tmpDirs.push(runRoot);
    const pair = await connectedPair();
    bridge = await startNetBridge(
      {
        sessionId: 'nconn',
        runRoot,
        hubPort: 1,
        egress: {
          network: {
            public: false,
            private: true,
            localRules: [{ dest: 'nas.lan', ports: '5000' }],
          },
          modelHosts: [],
        },
        hubPathAllow: [],
      },
      {
        lookup: async () => '192.168.1.12',
        hubAddrs: new Set(['192.168.1.10']),
        connect: () => pair.local,
      },
    );
    const got = await connectRequest(bridge.proxySock, 'nas.lan:5000');
    expect(got.status).toBe(200);
    got.socket?.destroy();
    pair.local.destroy();
    pair.remote.destroy();
  });

  it('close() resolves while a plain-HTTP upstream is still streaming (I-3)', async () => {
    runRoot = mkdtempSync(join(tmpdir(), 'tierwyn-iso-hang-'));
    tmpDirs.push(runRoot);

    let sawUpstream = false;
    const upstream = http.createServer((_req, res) => {
      sawUpstream = true;
      res.writeHead(200);
      res.write('chunk');
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', () => r()));
    const upPort = (upstream.address() as AddressInfo).port;
    const destIp = '192.168.1.50';

    bridge = await startNetBridge(
      {
        sessionId: 'hang',
        runRoot,
        hubPort: 1,
        egress: {
          network: {
            public: false,
            private: true,
            localRules: [{ dest: destIp, ports: String(upPort) }],
          },
          modelHosts: [],
        },
        hubPathAllow: [],
      },
      {
        lookup: async () => destIp,
        hubAddrs: new Set(['192.168.1.10']),
        httpRequest: (opts, cb) => http.request({
          ...typeof opts === 'object' && opts && !Array.isArray(opts) ? opts : {},
          host: '127.0.0.1',
          hostname: '127.0.0.1',
          port: upPort,
        }, cb),
      },
    );

    const pending = unixRequest(bridge.proxySock, 'GET', `http://${destIp}:${upPort}/stream`);
    pending.catch(() => undefined);
    await vi.waitFor(() => expect(sawUpstream).toBe(true));

    const started = Date.now();
    await Promise.race([
      bridge.close(),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error('close hung')), 1000)),
    ]);
    expect(Date.now() - started).toBeLessThan(1000);
    bridge = undefined;

    await new Promise<void>((r) => upstream.close(() => r()));
  });

  it('hub socket rejects a path not in hubPathAllow with 403', async () => {
    runRoot = mkdtempSync(join(tmpdir(), 'tierwyn-iso-hub-'));
    tmpDirs.push(runRoot);
    bridge = await startNetBridge({
      sessionId: 'hub1',
      runRoot,
      hubPort: 1,
      egress: { hosts: [] },
      hubPathAllow: [{ prefix: '/agent/memory', methods: ['GET'] }],
    });
    const denied = await unixRequest(bridge.hubSock, 'GET', '/agent/super/atlas');
    expect(denied.status).toBe(403);
    expect(JSON.parse(denied.body).error).toMatch(/not reachable/i);

    const spawnExact = await unixRequest(bridge.hubSock, 'POST', '/spawn');
    expect(spawnExact.status).toBe(403);
  });

  it('hubPathAllow exact:true matches /spawn and not /spawn/foo', async () => {
    runRoot = mkdtempSync(join(tmpdir(), 'tierwyn-iso-spawn-'));
    tmpDirs.push(runRoot);

    const app = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ path: req.url }));
    });
    await new Promise<void>((r) => app.listen(0, '127.0.0.1', () => r()));
    const hubPort = (app.address() as AddressInfo).port;

    bridge = await startNetBridge({
      sessionId: 'spawn1',
      runRoot,
      hubPort,
      egress: { hosts: [] },
      hubPathAllow: [
        { prefix: '/spawn', methods: ['POST'], exact: true },
        { prefix: '/spawn/', methods: ['GET', 'POST'] },
      ],
    }, { hubHost: '127.0.0.1' });

    expect((await unixRequest(bridge.hubSock, 'POST', '/spawn')).status).toBe(200);
    expect((await unixRequest(bridge.hubSock, 'POST', '/spawn/')).status).toBe(200);
    expect((await unixRequest(bridge.hubSock, 'GET', '/spawn/abc/message')).status).toBe(200);
    expect((await unixRequest(bridge.hubSock, 'POST', '/spawnx')).status).toBe(403);

    await new Promise<void>((r) => app.close(() => r()));
  });
});
