#!/usr/bin/env node
import { spawn } from 'node:child_process';
import net from 'node:net';
import { constants as osConstants } from 'node:os';

const DEFAULT_PROXY_PORT = 3128;

function fail(reason) {
  process.stderr.write(`[super-forwarder] ${reason}\n`);
  process.exit(70);
}

function parseArgs(argv) {
  const dash = argv.indexOf('--');
  if (dash < 0 || dash === argv.length - 1) fail('missing command after --');
  const flags = argv.slice(0, dash);
  const cmd = argv.slice(dash + 1);
  const out = {
    proxySock: undefined,
    hubSock: undefined,
    proxyPort: DEFAULT_PROXY_PORT,
    hubPort: undefined,
    cmd,
  };
  for (let i = 0; i < flags.length; i++) {
    const k = flags[i];
    const v = flags[++i];
    if (k === '--proxy-sock') out.proxySock = v;
    else if (k === '--hub-sock') out.hubSock = v;
    else if (k === '--proxy-port') out.proxyPort = Number(v);
    else if (k === '--hub-port') out.hubPort = Number(v);
    else fail(`unknown flag ${k}`);
  }
  if (!out.proxySock || !out.hubSock) fail('need --proxy-sock and --hub-sock');
  if (!Number.isInteger(out.proxyPort) || out.proxyPort <= 0) fail('invalid --proxy-port');
  if (!Number.isInteger(out.hubPort) || out.hubPort <= 0) fail('invalid --hub-port');
  return out;
}

function pipeToUnix(client, unixPath) {
  const up = net.connect(unixPath);
  const endBoth = () => {
    try { client.destroy(); } catch { /* gone */ }
    try { up.destroy(); } catch { /* gone */ }
  };
  client.on('error', endBoth);
  up.on('error', endBoth);
  client.pipe(up);
  up.pipe(client);
}

function listenTcp(port) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve(server);
    });
  });
}

const cfg = parseArgs(process.argv.slice(2));

let child;
let proxyServer;
let hubServer;

try {
  proxyServer = await listenTcp(cfg.proxyPort);
  hubServer = await listenTcp(cfg.hubPort);
} catch (e) {
  try { proxyServer?.close(); } catch { /* ignore */ }
  try { hubServer?.close(); } catch { /* ignore */ }
  fail(e instanceof Error ? e.message : String(e));
}

proxyServer.on('connection', (c) => pipeToUnix(c, cfg.proxySock));
hubServer.on('connection', (c) => pipeToUnix(c, cfg.hubSock));

const [bin, ...args] = cfg.cmd;
child = spawn(bin, args, { stdio: 'inherit' });

function forwardSignal(sig) {
  if (child && !child.killed) {
    try { child.kill(sig); } catch { /* gone */ }
  }
}

for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.on(sig, () => forwardSignal(sig));
}

child.on('error', (e) => {
  process.stderr.write(`[super-forwarder] ${e.message}\n`);
  process.exit(1);
});

child.on('exit', (code, signal) => {
  if (signal) {
    const n = osConstants.signals[signal];
    process.exit(typeof n === 'number' ? 128 + n : 1);
  }
  process.exit(code ?? 1);
});
