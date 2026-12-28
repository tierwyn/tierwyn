import http from 'http';
import net from 'net';
import { promises as dns } from 'dns';
import { chmodSync, mkdirSync, readdirSync, rmSync } from 'fs';
import { join } from 'path';
import os from 'os';
import { decide, refuseBeforeLookup, hubOwnAddresses, type BridgeEgress } from './netPolicy.js';

export type { BridgeEgress };

export type HubPathMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export type HubPathRule = {
  prefix: string;
  methods: HubPathMethod[];
  exact?: boolean;
};

const HOST_LIKE = /^(?:[a-z0-9.-]+|[0-9a-f:]+)$/;
const DENIED_CAP = 256;

export const SUPER_SANDBOX_PROXY_PORT = 3128;

export interface NetBridge {
  proxySock: string;
  hubSock: string;
  runDir: string;
  /** Hosts refused (CONNECT, plain HTTP or DNS) since the last resetTurnDenied(); per-turn, for error suffixes. */
  turnDenied(): string[];
  /** Hosts blocked by sandbox policy (excluding DNS failures) since the last resetTurnDenied(). */
  turnBlocked(): string[];
  /** Start of a new turn (prompt, command, or adopted/steered follow-up). */
  resetTurnDenied(): void;
  close(): Promise<void>;
}

export interface NetBridgeDeps {
  connect?: (host: string, port: number) => net.Socket;
  lookup?: (host: string) => Promise<string>;
  hubHost?: string;
  hubAddrs?: ReadonlySet<string>;
  httpRequest?: typeof http.request;
}

export function isolatedBridgeRunRoot(): string {
  return join(os.tmpdir(), `tierwyn-iso-${process.getuid?.() ?? 'u'}`);
}

export function nodeBridgeRunRoot(hostId?: string): string {
  const uid = process.getuid?.() ?? 'u';
  const short = (hostId ?? 'local').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 8) || 'local';
  return join(os.tmpdir(), `tierwyn-node-${uid}-${short}`);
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
    if (typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
    server.close(() => resolve());
  });
}

function pathMatches(pathname: string, rule: HubPathRule): boolean {
  if (rule.exact) return pathname === rule.prefix;
  if (pathname === rule.prefix) return true;
  const prefix = rule.prefix.endsWith('/') ? rule.prefix : `${rule.prefix}/`;
  return pathname.startsWith(prefix);
}

export function resolveHubPath(
  url: string | undefined,
  method: string | undefined,
  hubPathAllow: readonly HubPathRule[],
): string | undefined {
  if (!url || !method) return undefined;
  const m = method.toUpperCase() as HubPathMethod;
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
  for (const rule of hubPathAllow) {
    if (!rule.methods.includes(m)) continue;
    if (!pathMatches(pathname, rule)) continue;
    return pathname + parsed.search;
  }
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

const HOP_BY_HOP = new Set([
  'connection',
  'proxy-connection',
  'keep-alive',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

function stripHopByHop(headers: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(headers)) {
    if (v === undefined) continue;
    if (HOP_BY_HOP.has(k.toLowerCase())) continue;
    out[k] = v;
  }
  return out;
}

function splitHostPort(target: string): { host: string; port: number } | undefined {
  if (target.startsWith('[')) {
    const end = target.indexOf(']');
    if (end < 0) return undefined;
    const host = target.slice(1, end);
    const rest = target.slice(end + 1);
    if (!rest.startsWith(':')) return undefined;
    const port = Number(rest.slice(1));
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return undefined;
    return { host, port };
  }
  const colon = target.lastIndexOf(':');
  if (colon < 0) return undefined;
  const host = target.slice(0, colon);
  const port = Number(target.slice(colon + 1));
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  return { host, port };
}

function denyConnect(socket: net.Socket, status: number, body?: string): void {
  const payload = body ?? '';
  socket.write(
    `HTTP/1.1 ${status} Forbidden\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(payload)}\r\n\r\n${payload}`,
  );
  socket.end();
}

function denyBody(reason: string, host: string, port: number): string {
  return JSON.stringify({ error: 'blocked', reason, host, port });
}

export async function startNetBridge(
  i: { sessionId: string; runRoot: string; hubPort: number; egress: BridgeEgress; hubPathAllow: readonly HubPathRule[] },
  deps: NetBridgeDeps = {},
): Promise<NetBridge> {
  const runDir = join(i.runRoot, i.sessionId);
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  chmodSync(runDir, 0o700);
  const proxySock = join(runDir, 'proxy.sock');
  const hubSock = join(runDir, 'hub.sock');
  rmSync(proxySock, { force: true });
  rmSync(hubSock, { force: true });

  const deniedLogged = new Set<string>();
  const deniedTurn = new Set<string>();
  const blockedTurn = new Set<string>();
  const open = new Set<net.Socket>();
  const upstreamReqs = new Set<http.ClientRequest>();
  const lookup = deps.lookup ?? defaultLookup;
  const connect = deps.connect ?? ((host: string, port: number) => net.connect(port, host));
  const httpRequest = deps.httpRequest ?? http.request;
  const hubHost = deps.hubHost ?? '127.0.0.1';
  const hubAddrs = deps.hubAddrs ?? hubOwnAddresses();
  let closed = false;

  const track = (s: net.Socket) => {
    open.add(s);
    s.on('close', () => open.delete(s));
  };

  const trackReq = (r: http.ClientRequest) => {
    upstreamReqs.add(r);
    r.on('socket', track);
    r.on('close', () => upstreamReqs.delete(r));
  };

  const noteDenied = (hostLc: string, reason: string) => {
    // Agent-controlled text: only record plausible hostnames/IPs, and cap growth.
    if (hostLc.length > 253 || !HOST_LIKE.test(hostLc)) return;
    if (deniedTurn.size < DENIED_CAP) deniedTurn.add(hostLc);
    if (reason !== 'dns' && blockedTurn.size < DENIED_CAP) blockedTurn.add(hostLc);
    if (!deniedLogged.has(hostLc) && deniedLogged.size < DENIED_CAP) {
      deniedLogged.add(hostLc);
      console.log(`[net-bridge] denied ${hostLc}`);
    }
  };

  const proxyServer = http.createServer((req, res) => {
    const raw = req.url ?? '';
    if (!/^http:\/\//i.test(raw)) {
      res.writeHead(405);
      res.end();
      return;
    }
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      res.writeHead(405);
      res.end();
      return;
    }
    if (url.protocol !== 'http:') {
      res.writeHead(405);
      res.end();
      return;
    }
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const port = url.port ? Number(url.port) : 80;
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
      res.writeHead(405);
      res.end();
      return;
    }
    const hostLc = host.toLowerCase();
    void (async () => {
      const early = refuseBeforeLookup(hostLc, i.egress);
      if (early) {
        noteDenied(hostLc, early);
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(denyBody(early, hostLc, port));
        return;
      }
      let ip: string;
      try {
        ip = await lookup(hostLc);
      } catch {
        noteDenied(hostLc, 'dns');
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(denyBody('dns', hostLc, port));
        return;
      }
      const decision = decide(hostLc, port, ip, i.egress, hubAddrs);
      if (!decision.allow) {
        noteDenied(hostLc, decision.reason);
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(denyBody(decision.reason, hostLc, port));
        return;
      }
      if (closed) return;
      const headers = stripHopByHop(req.headers);
      headers.host = url.host;
      const fwd = httpRequest(
        {
          host: decision.ip,
          port,
          path: `${url.pathname}${url.search}`,
          method: req.method,
          headers,
          agent: false,
        },
        (up) => {
          res.writeHead(up.statusCode ?? 502, up.headers);
          up.pipe(res);
        },
      );
      trackReq(fwd);
      fwd.on('error', () => {
        if (!res.headersSent) res.writeHead(502);
        res.end();
      });
      req.pipe(fwd);
    })();
  });

  proxyServer.on('connect', (req, duplex, head) => {
    const clientSocket = duplex as net.Socket;
    track(clientSocket);
    // Node drops its own error handler once 'connect' fires. Without this one, an agent
    // that hangs up mid-tunnel (EPIPE / ECONNRESET) is an uncaught error that kills the hub.
    clientSocket.on('error', () => clientSocket.destroy());
    const parsed = splitHostPort(req.url ?? '');
    const hostLc = parsed?.host.toLowerCase() ?? '';
    const port = parsed?.port ?? NaN;

    const reject = (reason: string, p: number) => {
      noteDenied(hostLc, reason);
      denyConnect(clientSocket, 403, denyBody(reason, hostLc, p));
    };

    if (!parsed) {
      reject('blocked_class', 0);
      return;
    }

    void (async () => {
      const early = refuseBeforeLookup(hostLc, i.egress);
      if (early) {
        reject(early, port);
        return;
      }
      let ip: string;
      try {
        ip = await lookup(hostLc);
      } catch {
        reject('dns', port);
        return;
      }
      const decision = decide(hostLc, port, ip, i.egress, hubAddrs);
      if (!decision.allow) {
        reject(decision.reason, port);
        return;
      }
      if (closed || clientSocket.destroyed) return;
      let remote: net.Socket;
      try {
        remote = connect(decision.ip, port);
      } catch {
        reject('blocked_class', port);
        return;
      }
      track(remote);
      clientSocket.on('error', () => remote.destroy());
      let established = false;
      const establish = () => {
        established = true;
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) remote.write(head);
        clientSocket.pipe(remote);
        remote.pipe(clientSocket);
      };
      remote.on('error', () => {
        // Past this point the client is mid-tunnel: an HTTP reply would corrupt its stream.
        if (established) clientSocket.destroy();
        else if (!clientSocket.destroyed) denyConnect(clientSocket, 502, JSON.stringify({ error: 'upstream' }));
      });
      if (!remote.connecting && remote.readyState === 'open') {
        establish();
      } else {
        remote.once('connect', establish);
      }
    })();
  });

  const hubServer = http.createServer((req, res) => {
    const hubPath = resolveHubPath(req.url, req.method, i.hubPathAllow);
    if (!hubPath) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'path not reachable from the sandbox' }));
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
    trackReq(fwd);
    fwd.on('error', () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    req.pipe(fwd);
  });

  proxyServer.on('connection', track);
  hubServer.on('connection', track);

  await listenUnix(proxyServer, proxySock);
  await listenUnix(hubServer, hubSock);

  return {
    proxySock,
    hubSock,
    runDir,
    turnDenied: () => [...deniedTurn],
    turnBlocked: () => [...blockedTurn],
    resetTurnDenied: () => {
      deniedTurn.clear();
      blockedTurn.clear();
    },
    async close() {
      if (closed) return;
      closed = true;
      for (const r of upstreamReqs) {
        try { r.destroy(); } catch { /* gone */ }
      }
      upstreamReqs.clear();
      for (const s of open) {
        try { s.destroy(); } catch { /* gone */ }
      }
      open.clear();
      await Promise.all([closeServer(proxyServer), closeServer(hubServer)]);
      rmSync(runDir, { recursive: true, force: true });
    },
  };
}
