import { describe, it, expect, afterEach } from 'vitest';
import { spawn } from 'child_process';
import { createServer, type Server } from 'net';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { fileURLToPath } from 'url';
import type { AddressInfo } from 'net';
import { SUPER_SANDBOX_PROXY_PORT } from './bridge.js';

const FORWARDER = fileURLToPath(new URL('./forwarder.mjs', import.meta.url));

function listenEchoUnix(path: string): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = createServer((c) => { c.pipe(c); });
    server.once('error', reject);
    server.listen(path, () => resolve(server));
  });
}

function occupyPort(): Promise<{ port: number; server: Server }> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve({ port: (server.address() as AddressInfo).port, server });
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

function runForwarder(args: string[], opts?: { timeoutMs?: number }): Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [FORWARDER, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    const t = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`forwarder timed out\nstdout=${stdout}\nstderr=${stderr}`));
    }, opts?.timeoutMs ?? 8_000);
    child.on('error', (e) => {
      clearTimeout(t);
      reject(e);
    });
    child.on('close', (code, signal) => {
      clearTimeout(t);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

describe('super forwarder', () => {
  const servers: Server[] = [];
  let tmp = '';

  afterEach(async () => {
    await Promise.all(servers.splice(0).map(closeServer));
    if (tmp) rmSync(tmp, { recursive: true, force: true });
    tmp = '';
  });

  it('exports SUPER_SANDBOX_PROXY_PORT 3128', () => {
    expect(SUPER_SANDBOX_PROXY_PORT).toBe(3128);
  });

  it('pipes TCP to unix sockets and exits with the child code', async () => {
    tmp = mkdtempSync(join(tmpdir(), 'tierwyn-fwd-'));
    const proxySock = join(tmp, 'proxy.sock');
    const hubSock = join(tmp, 'hub.sock');
    servers.push(await listenEchoUnix(proxySock), await listenEchoUnix(hubSock));
    const proxyTcp = await occupyPort();
    const hubTcp = await occupyPort();
    const proxyPort = proxyTcp.port;
    const hubPort = hubTcp.port;
    await closeServer(proxyTcp.server);
    await closeServer(hubTcp.server);

    const script = `
      const net = require('net');
      function ping(port, msg) {
        return new Promise((resolve, reject) => {
          const s = net.connect(port, '127.0.0.1');
          s.on('connect', () => s.write(msg));
          s.on('data', (d) => { process.stdout.write(d); s.end(); resolve(); });
          s.on('error', reject);
        });
      }
      Promise.all([ping(${proxyPort}, 'a'), ping(${hubPort}, 'b')])
        .then(() => process.exit(7))
        .catch((e) => { console.error(e); process.exit(1); });
    `;

    const got = await runForwarder([
      '--proxy-sock', proxySock,
      '--hub-sock', hubSock,
      '--proxy-port', String(proxyPort),
      '--hub-port', String(hubPort),
      '--',
      process.execPath,
      '-e',
      script,
    ]);
    expect(got.code).toBe(7);
    expect(got.stdout).toContain('a');
    expect(got.stdout).toContain('b');
  });

  it('exits 70 without spawning when a listen port is taken', async () => {
    tmp = mkdtempSync(join(tmpdir(), 'tierwyn-fwd-'));
    const proxySock = join(tmp, 'proxy.sock');
    const hubSock = join(tmp, 'hub.sock');
    writeFileSync(proxySock, '');
    writeFileSync(hubSock, '');
    const held = await occupyPort();
    servers.push(held.server);
    const free = await occupyPort();
    const freePort = free.port;
    await closeServer(free.server);
    const marker = join(tmp, 'ran');

    const got = await runForwarder([
      '--proxy-sock', proxySock,
      '--hub-sock', hubSock,
      '--proxy-port', String(freePort),
      '--hub-port', String(held.port),
      '--',
      process.execPath,
      '-e',
      `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`,
    ]);
    expect(got.code).toBe(70);
    expect(got.stderr).toMatch(/\[super-forwarder\]/);
    expect(existsSync(marker)).toBe(false);
  });
});
