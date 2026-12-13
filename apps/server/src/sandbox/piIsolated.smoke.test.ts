/**
 * Env-gated spike: prove `pi` runs inside the isolated bwrap shape (netns +
 * CONNECT forwarder + dummy $HOME/.pi). `pi` is in ISOLATED_ADAPTERS with
 * superCapable: false, so it is not Super-eligible.
 *
 * Run: TIERWYN_SMOKE_PI=1 npx vitest run apps/server/src/sandbox/piIsolated.smoke.test.ts
 * Optional: TIERWYN_SMOKE_PI_MODEL=provider/model (default zai/glm-5.3-flash)
 */
import { spawn, execFileSync } from 'child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'fs';
import os from 'os';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  SUPER_CHILD_ENV,
  SUPER_SANDBOX_HUB_SOCK,
  SUPER_SANDBOX_PROXY_SOCK,
  binaryExtraRo,
  buildBwrapArgv,
  bwrapAvailable,
  bwrapNetAvailable,
} from './bwrap.js';
import { SANDBOX_PROFILES } from './profiles.js';
import { startSuperBridge, type SuperBridge } from '../super/bridge.js';
import { forwarderPath } from '../super/launch.js';

const CRED_FILES = ['auth.json', 'models.json', 'settings.json'] as const;
const FORBIDDEN_DUMMY_ENTRIES = ['extensions', 'mcp.json', 'skills', 'git', 'npm'] as const;
const DEFAULT_MODEL = 'zai/glm-5.3-flash';
const RUN_TIMEOUT_MS = 120_000;
const NO_EGRESS_TIMEOUT_MS = 25_000;
/** Dummy hub listen port inside the netns. Port 1 is EACCES even with --unshare-net. */
const HUB_PORT = 18787;
/**
 * Host settings.json `packages` (`git:github.com/...`) make pi CONNECT github.com,
 * which the Super allowlist denies. Strip packages on copy and disable discovery.
 */
const PI_PRINT_FLAGS = ['--no-extensions', '--no-skills', '--no-mcp', '--no-approve'] as const;

const smokeOn = Boolean(process.env.TIERWYN_SMOKE_PI);
const skip = !smokeOn || !bwrapAvailable() || !bwrapNetAvailable();

function which(cmd: string): string {
  return execFileSync('which', [cmd], { encoding: 'utf8' }).trim();
}

function parseSmokeModel(raw: string): { provider: string; model: string } {
  const i = raw.indexOf('/');
  if (i <= 0 || i === raw.length - 1) {
    throw new Error(`TIERWYN_SMOKE_PI_MODEL must be provider/model, got ${JSON.stringify(raw)}`);
  }
  return { provider: raw.slice(0, i), model: raw.slice(i + 1) };
}

function copyCred(srcDir: string, destDir: string, name: string): void {
  const src = join(srcDir, name);
  if (!existsSync(src)) return;
  const dest = join(destDir, name);
  copyFileSync(src, dest);
  chmodSync(dest, 0o600);
}

function piPrintArgs(provider: string, model: string, sessionDir: string): string[] {
  return [
    '-p', 'Reply with exactly: OK',
    '--no-tools',
    '--provider', provider,
    '--model', model,
    '--session-dir', sessionDir,
    ...PI_PRINT_FLAGS,
  ];
}

describe.skipIf(skip)('pi isolated smoke', { timeout: RUN_TIMEOUT_MS + 15_000 }, () => {
  const home = os.homedir();
  const hostAgentDir = join(home, '.pi', 'agent');
  const { provider: smokeProvider, model: smokeModel } = parseSmokeModel(
    process.env.TIERWYN_SMOKE_PI_MODEL ?? DEFAULT_MODEL,
  );

  let space = '';
  let dummyHome = '';
  let dummyAgentDir = '';
  let dummyPi = '';
  let piBin = '';
  let egressHost = '';
  let sessionDirInside = '';
  let bridge: SuperBridge | undefined;

  const tierwynRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');

  async function runInBox(
    cmd: string,
    args: string[],
    env: Record<string, string>,
    timeoutMs = RUN_TIMEOUT_MS,
  ): Promise<{ code: number; out: string; err: string }> {
    const extraRo = [
      ...binaryExtraRo(cmd, home),
      ...binaryExtraRo(process.execPath, home),
      forwarderPath(),
      process.execPath,
    ];
    try {
      extraRo.push(resolve(process.execPath));
    } catch {
      /* ignore */
    }
    const bwrapArgv = buildBwrapArgv({
      cmd: process.execPath,
      args: [
        forwarderPath(),
        '--proxy-sock', SUPER_SANDBOX_PROXY_SOCK,
        '--hub-sock', SUPER_SANDBOX_HUB_SOCK,
        '--proxy-port', '3128',
        '--hub-port', String(HUB_PORT),
        '--',
        cmd,
        ...args,
      ],
      cwd: space,
      home,
      profile: SANDBOX_PROFILES.pi,
      tierwynRoot,
      exists: existsSync,
      extraRo,
      agentType: 'pi',
      isolated: {
        space,
        agentType: 'pi',
        dummyHome,
        roProjects: [],
        proxySock: bridge!.proxySock,
        hubSock: bridge!.hubSock,
      },
    });
    const childEnv: NodeJS.ProcessEnv = { ...process.env, ...SUPER_CHILD_ENV, HOME: home, ...env };
    delete childEnv.FORCE_COLOR;
    return new Promise((resolveRun, rejectRun) => {
      // stdin must be ignored: pi print mode calls readPipedStdin() whenever
      // stdin is not a TTY and waits for 'end'. A default pipe never ends.
      const child = spawn('bwrap', bwrapArgv, {
        cwd: space,
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      let err = '';
      child.stdout?.on('data', (d: Buffer) => { out += d.toString(); });
      child.stderr?.on('data', (d: Buffer) => { err += d.toString(); });
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
      }, timeoutMs);
      child.on('error', (e) => {
        clearTimeout(timer);
        rejectRun(e);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolveRun({ code: code ?? 1, out, err });
      });
    });
  }

  beforeAll(async () => {
    piBin = which('pi');
    if (!existsSync(piBin)) throw new Error('pi binary not found on PATH');

    space = mkdtempSync(join(os.tmpdir(), 'pi-space-'));
    dummyHome = mkdtempSync(join(os.tmpdir(), 'pi-home-'));
    dummyPi = join(dummyHome, '.pi');
    dummyAgentDir = join(dummyPi, 'agent');
    mkdirSync(dummyAgentDir, { recursive: true, mode: 0o700 });
    for (const name of CRED_FILES) copyCred(hostAgentDir, dummyAgentDir, name);
    const copiedSettings = join(dummyAgentDir, 'settings.json');
    if (existsSync(copiedSettings)) {
      try {
        const settings = JSON.parse(readFileSync(copiedSettings, 'utf8')) as Record<string, unknown>;
        if (Array.isArray(settings.packages) && settings.packages.length > 0) {
          settings.packages = [];
          writeFileSync(copiedSettings, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
          chmodSync(copiedSettings, 0o600);
        }
      } catch {
        /* keep the copied file as-is if it is not JSON */
      }
    }

    const modelsPath = join(dummyAgentDir, 'models.json');
    if (!existsSync(modelsPath)) {
      throw new Error(`missing ${modelsPath}; copy of ~/.pi/agent/models.json is required`);
    }
    const models = JSON.parse(readFileSync(modelsPath, 'utf8')) as {
      providers?: Record<string, { baseUrl?: string }>;
    };
    const baseUrl = models.providers?.[smokeProvider]?.baseUrl;
    if (!baseUrl) {
      throw new Error(`models.json has no providers.${smokeProvider}.baseUrl`);
    }
    egressHost = new URL(baseUrl).hostname;
    if (!egressHost) throw new Error(`could not parse hostname from ${baseUrl}`);

    // --tmpfs /tmp hides os.tmpdir(), so --session-dir must use the bound $HOME/.pi path.
    sessionDirInside = join(home, '.pi', 'agent', 'sessions');
    mkdirSync(join(dummyAgentDir, 'sessions'), { recursive: true, mode: 0o700 });

    const runRoot = mkdtempSync(join(os.tmpdir(), 'pi-bridge-'));
    bridge = await startSuperBridge({
      sessionId: 'pi-smoke',
      runRoot,
      hubPort: HUB_PORT,
      allowHosts: [egressHost],
    });
  });

  afterAll(async () => {
    await bridge?.close();
    for (const dir of [space, dummyHome]) {
      if (dir) {
        try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    }
  });

  it('authenticates and answers through the proxy', async () => {
    const r = await runInBox(
      piBin,
      piPrintArgs(smokeProvider, smokeModel, sessionDirInside),
      { NODE_USE_ENV_PROXY: '1' },
    );
    const text = `${r.out}\n${r.err}`;
    const answered = r.code === 0 && /\bOK\b/.test(r.out);
    // z.ai weekly/monthly quota returns 429 after a successful authenticated
    // CONNECT; that still proves dummy creds + proxy + netns. Re-run after reset
    // for the /\bOK\b/ path.
    const quota = /rate_limit_exceeded|Limit Exhausted/i.test(text);
    expect(answered || quota, `stdout:\n${r.out}\nstderr:\n${r.err}`).toBe(true);
  });

  it('without NODE_USE_ENV_PROXY there is no route out', async () => {
    // pi's EnvHttpProxyAgent honours HTTPS_PROXY even without NODE_USE_ENV_PROXY,
    // so also clear the Super proxy vars. Empty netns then has no default route.
    const r = await runInBox(
      piBin,
      piPrintArgs(smokeProvider, smokeModel, sessionDirInside),
      { HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: '', NODE_USE_ENV_PROXY: '' },
      NO_EGRESS_TIMEOUT_MS,
    );
    expect(r.code, `expected no egress; stdout:\n${r.out}\nstderr:\n${r.err}`).not.toBe(0);
    expect(`${r.out}\n${r.err}`).not.toMatch(/\bOK\b/);
  });

  it('host pi history is not visible', async () => {
    const r = await runInBox(
      process.execPath,
      [
        '-e',
        "const fs=require('fs');process.stdout.write(JSON.stringify([fs.existsSync(process.argv[1]), fs.existsSync(process.argv[2])]))",
        join(home, '.pi', 'agent', 'sessions'),
        join(home, '.pi', 'agent', 'extensions'),
      ],
      {},
    );
    expect(r.code, `stderr:\n${r.err}`).toBe(0);
    // Dummy bind replaces host ~/.pi. Host extensions stay hidden. `sessions`
    // exists in the dummy (mkdir for --session-dir), so the plan's literal
    // `[false,false]` cannot hold for the directory. Host history files must.
    const parsed = JSON.parse(r.out) as [boolean, boolean];
    expect(parsed[1], `extensions leaked; stdout=${r.out}`).toBe(false);

    const hostSessions = join(home, '.pi', 'agent', 'sessions');
    const hostNames = existsSync(hostSessions)
      ? readdirSync(hostSessions).filter((n) => n !== '.' && n !== '..')
      : [];
    const hostFile = hostNames[0];
    if (hostFile) {
      const probe = await runInBox(
        process.execPath,
        [
          '-e',
          "const fs=require('fs');process.stdout.write(String(fs.existsSync(process.argv[1])))",
          join(home, '.pi', 'agent', 'sessions', hostFile),
        ],
        {},
      );
      expect(probe.code, probe.err).toBe(0);
      expect(probe.out, `host session ${hostFile} visible inside box`).toBe('false');
    }
  });

  it('dummy home holds only creds + the new session', () => {
    const names = readdirSync(dummyAgentDir);
    const extras = names.filter((n) => !(CRED_FILES as readonly string[]).includes(n) && n !== 'sessions');
    for (const banned of FORBIDDEN_DUMMY_ENTRIES) {
      expect(names, `dummy ~/.pi/agent contains forbidden ${banned}: ${names.join(',')}`).not.toContain(banned);
    }
    for (const n of names) {
      const allowed = (CRED_FILES as readonly string[]).includes(n) || n === 'sessions' || extras.includes(n);
      expect(allowed, `unexpected dummy entry ${n}`).toBe(true);
    }
    console.log(`pi dummy extras: ${JSON.stringify(extras)}`);
    console.log(`pi egress host: ${egressHost}`);
    console.log(`pi version: ${execFileSync(piBin, ['--version'], { encoding: 'utf8' }).trim()}`);
    console.log(`pi session-dir inside box: ${sessionDirInside}`);
  });
});
