import http from 'http';
import net from 'net';
import { promises as dns } from 'dns';
import { chmodSync, mkdirSync, readdirSync, rmSync } from 'fs';
import { join } from 'path';
import os from 'os';
import { isPublicAddress } from '../net/outboundUrl.js';

export const SUPER_ALLOW_HOSTS: readonly string[] = [
  'api.anthropic.com',
  'console.anthropic.com',
  'platform.claude.com',
];

export const SUPER_HUB_PATH_ALLOW: readonly string[] = [
  '/agent/super/',
  '/agent/usage',
  '/agent/help/',
];

export const SUPER_SANDBOX_PROXY_PORT = 3128;

export interface SuperBridge {
  proxySock: string;
  hubSock: string;
  runDir: string;
  close(): Promise<void>;
}

export interface SuperBridgeDeps {
  connect?: (host: string, port: number) => net.Socket;
  lookup?: (host: string) => Promise<string>;
  hubHost?: string;
}

export function superBridgeRunRoot(): string {
  return join(os.tmpdir(), `tierwyn-super-${process.getuid?.() ?? 'u'}`);
}

export function sweepStaleBridgeDirs(runRoot: string): void {
  mkdirSync(runRoot, { recursive: true, mode: 0o700 });
  try { chmodSync(runRoot, 0o700); } catch { /* ignore */ }
  for (const name of readdirSync(runRoot)) {
    rmSync(join(runRoot, name), { recursive: true, force: true });
  }
}

async function defaultLookup(host: string): Promise<string> {
  const r = await dns.lookup(host);
  return r.address;
}

function listenUnix(server: http.Server, path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onErr = (e: Error) => reject(e);
    server.once('error', onErr);
    server.listen(path, () => {
      server.off('error', onErr);
      try {
        chmodSync(path, 0o600);
      } catch (e) {
        reject(e);
        return;
      }
      resolve();
    });
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

function resolveHubPath(url: string | undefined, method: string | undefined): string | undefined {
  if (!url || (method !== 'GET' && method !== 'POST')) return undefined;
  if (!url.startsWith('/')) return undefined;
  if (/[\\#\x00-\x1f]/.test(url)) return undefined;
  if (/%2e/i.test(url) || /%2f/i.test(url)) return undefined;
  if (url.includes('..')) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(url, 'http://127.0.0.1');
  } catch {
    return undefined;
  }
  const pathname = parsed.pathname;
  if (pathname.includes('..') || /%2e/i.test(pathname) || pathname.includes('\\')) return undefined;
  const superOk = pathname.startsWith('/agent/super/');
  const usageOk = pathname === '/agent/usage' || pathname.startsWith('/agent/usage/');
  const helpOk = pathname.startsWith('/agent/help/');
  if (superOk) return pathname + parsed.search;
  if (method === 'GET' && (usageOk || helpOk)) return pathname + parsed.search;
  return undefined;
}

function stripForwarded(headers: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(headers)) {
    if (v === undefined) continue;
    const key = k.toLowerCase();
    if (key === 'cookie') continue;
    if (key.startsWith('x-forwarded-')) continue;
    out[k] = v;
  }
  return out;
}

function denyConnect(socket: net.Socket, status: number, body?: string): void {
  const payload = body ?? '';
  socket.write(
    `HTTP/1.1 ${status} Forbidden\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(payload)}\r\n\r\n${payload}`,
  );
  socket.end();
}

export async function startSuperBridge(
  i: { sessionId: string; runRoot: string; hubPort: number; extraHosts?: string[] },
  deps: SuperBridgeDeps = {},
): Promise<SuperBridge> {
  const runDir = join(i.runRoot, i.sessionId);
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  chmodSync(runDir, 0o700);
  const proxySock = join(runDir, 'proxy.sock');
  const hubSock = join(runDir, 'hub.sock');
  rmSync(proxySock, { force: true });
  rmSync(hubSock, { force: true });

  const allow = new Set(
    [...SUPER_ALLOW_HOSTS, ...(i.extraHosts ?? [])].map((h) => h.toLowerCase()),
  );
  const deniedLogged = new Set<string>();
  const open = new Set<net.Socket>();
  const lookup = deps.lookup ?? defaultLookup;
  const connect = deps.connect ?? ((host: string, port: number) => net.connect(port, host));
  const hubHost = deps.hubHost ?? '127.0.0.1';

  const track = (s: net.Socket) => {
    open.add(s);
    s.on('close', () => open.delete(s));
  };

  const proxyServer = http.createServer((_req, res) => {
    res.writeHead(405);
    res.end();
  });

  proxyServer.on('connect', (req, duplex, head) => {
    const clientSocket = duplex as net.Socket;
    track(clientSocket);
    const target = req.url ?? '';
    const colon = target.lastIndexOf(':');
    const host = colon >= 0 ? target.slice(0, colon) : target;
    const port = colon >= 0 ? Number(target.slice(colon + 1)) : NaN;
    const hostLc = host.toLowerCase();

    const reject = () => {
      if (!deniedLogged.has(hostLc)) {
        deniedLogged.add(hostLc);
        console.log(`[super-proxy] denied ${hostLc}`);
      }
      denyConnect(clientSocket, 403, JSON.stringify({ error: 'connect denied' }));
    };

    if (port !== 443 || !hostLc || !allow.has(hostLc)) {
      reject();
      return;
    }

    void (async () => {
      let ip: string;
      try {
        ip = await lookup(hostLc);
      } catch {
        reject();
        return;
      }
      if (!ip || !isPublicAddress(ip)) {
        reject();
        return;
      }
      let remote: net.Socket;
      try {
        remote = connect(ip, 443);
      } catch {
        reject();
        return;
      }
      track(remote);
      const establish = () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) remote.write(head);
        clientSocket.pipe(remote);
        remote.pipe(clientSocket);
      };
      remote.on('error', () => {
        if (!clientSocket.destroyed) denyConnect(clientSocket, 502, JSON.stringify({ error: 'upstream' }));
      });
      if (!remote.connecting && remote.readyState === 'open') {
        establish();
      } else {
        remote.once('connect', establish);
      }
    })();
  });

  const hubServer = http.createServer((req, res) => {
    const hubPath = resolveHubPath(req.url, req.method);
    if (!hubPath) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'path not reachable from the Super sandbox' }));
      return;
    }
    const headers = stripForwarded(req.headers);
    headers.host = `${hubHost}:${i.hubPort}`;
    const fwd = http.request(
      {
        hostname: hubHost,
        port: i.hubPort,
        path: hubPath,
        method: req.method,
        headers,
      },
      (up) => {
        res.writeHead(up.statusCode ?? 502, up.headers);
        up.pipe(res);
      },
    );
    fwd.on('error', () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    req.pipe(fwd);
  });

  await listenUnix(proxyServer, proxySock);
  await listenUnix(hubServer, hubSock);

  let closed = false;
  return {
    proxySock,
    hubSock,
    runDir,
    async close() {
      if (closed) return;
      closed = true;
      for (const s of open) {
        try { s.destroy(); } catch { /* gone */ }
      }
      open.clear();
      await Promise.all([closeServer(proxyServer), closeServer(hubServer)]);
      rmSync(runDir, { recursive: true, force: true });
    },
  };
}
