import { execFileSync, type ChildProcess } from 'child_process';
import { EventEmitter } from 'node:events';
import { existsSync, statSync } from 'fs';
import { PassThrough } from 'node:stream';
import { join } from 'path';
import { describe, expect, it, vi } from 'vitest';
import type { AgentsLoginEvent } from '@tierwyn/shared';
import { LOGIN_SPECS, LoginRunner, loginSpawnEnv, normalizeLoginPasteCode } from './loginRunner.js';
import { RpcError } from './rpc.js';

vi.mock('../discovery.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../discovery.js')>();
  return { ...orig, binaryOnPath: vi.fn(() => true) };
});

const AGY_URL =
  'https://accounts.google.com/o/oauth2/auth'
  + '?access_type=offline'
  + '&client_id=1071006060591-abcdef123456.apps.googleusercontent.com'
  + '&code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM'
  + '&code_challenge_method=S256'
  + '&prompt=consent'
  + '&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback'
  + '&response_type=code'
  + '&scope=openid+email'
  + '&state=state-token-123';

function fakeLoginChild(): {
  child: ChildProcess;
  writeStdout(s: string): void;
  stdinChunks: string[];
} {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdin = new PassThrough();
  const stdinChunks: string[] = [];
  stdin.on('data', (c: Buffer | string) => {
    stdinChunks.push(typeof c === 'string' ? c : c.toString('utf8'));
  });
  const ee = new EventEmitter();
  const child = Object.assign(ee, {
    stdout,
    stderr,
    stdin,
    pid: 4242,
    kill() {
      queueMicrotask(() => ee.emit('close', null, 'SIGTERM'));
      return true;
    },
  }) as unknown as ChildProcess;
  return {
    child,
    writeStdout(s: string) { stdout.write(s); },
    stdinChunks,
  };
}

describe('loginSpawnEnv', () => {
  it('puts a no-op xdg-open and open first on PATH', () => {
    const env = loginSpawnEnv();
    const entries = (env.PATH ?? '').split(':');
    const dir = entries[0]!;
    expect(dir).toBeTruthy();

    for (const bin of ['xdg-open', 'open']) {
      const binPath = join(dir, bin);
      expect(existsSync(binPath)).toBe(true);
      expect(statSync(binPath).mode & 0o111).not.toBe(0);
      expect(() => execFileSync(binPath, ['https://x'])).not.toThrow();
    }

    if (process.env.PATH) {
      expect(entries.slice(1).join(':')).toBe(process.env.PATH);
    }
  });

  it('keeps extra env', () => {
    expect(loginSpawnEnv({ BROWSER: 'true' }).BROWSER).toBe('true');
  });

  it('antigravity login spec forces file token storage and strips DBUS_SESSION_BUS_ADDRESS', () => {
    const prev = process.env.DBUS_SESSION_BUS_ADDRESS;
    process.env.DBUS_SESSION_BUS_ADDRESS = 'unix:path=/run/user/1000/bus';
    try {
      const env = loginSpawnEnv(LOGIN_SPECS.antigravity.env);
      expect(env.BROWSER).toBe('true');
      expect(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('1');
      expect('DBUS_SESSION_BUS_ADDRESS' in env).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.DBUS_SESSION_BUS_ADDRESS;
      else process.env.DBUS_SESSION_BUS_ADDRESS = prev;
    }
  });
});

describe('LoginRunner.submit', () => {
  it('submit antigravity writes the normalised code + newline to stdin', async () => {
    const events: AgentsLoginEvent[] = [];
    const fake = fakeLoginChild();
    const runner = new LoginRunner({
      emit: (ev) => events.push(ev),
      spawn: () => fake.child,
    });
    try {
      runner.start('antigravity');
      fake.writeStdout(
        `Open this link in a browser to log in with Google:\n  ${AGY_URL}\nThen paste the authorization code, or the full URL of the page you land on, and press Enter:\n`,
      );
      await new Promise((r) => setTimeout(r, 10));
      expect(events).toEqual([{ agentType: 'antigravity', phase: 'authorize', url: AGY_URL }]);

      expect(
        runner.submit('antigravity', 'https://antigravity.google/oauth-callback?code=4/0AVGzR1A_example-code&state=s'),
      ).toEqual({ submitted: true });
      await new Promise((r) => setTimeout(r, 10));
      expect(fake.stdinChunks.join('')).toBe('4/0AVGzR1A_example-code\n');
    } finally {
      runner.dispose();
    }
  });

  it('submit antigravity rejects a code with a space (bad_request)', async () => {
    const fake = fakeLoginChild();
    const runner = new LoginRunner({
      emit: () => {},
      spawn: () => fake.child,
    });
    try {
      runner.start('antigravity');
      fake.writeStdout(`  ${AGY_URL}\n`);
      await new Promise((r) => setTimeout(r, 10));
      expect(() => runner.submit('antigravity', 'bad code here')).toThrow(RpcError);
      try {
        runner.submit('antigravity', 'bad code here');
      } catch (err) {
        expect((err as RpcError).code).toBe('bad_request');
      }
    } finally {
      runner.dispose();
    }
  });

  it('submit cursor throws bad_request submit is not supported for cursor', () => {
    const runner = new LoginRunner({ emit: () => {} });
    expect(() => runner.submit('cursor', 'anything')).toThrow(RpcError);
    try {
      runner.submit('cursor', 'anything');
    } catch (err) {
      expect((err as RpcError).code).toBe('bad_request');
      expect((err as RpcError).message).toBe('submit is not supported for cursor');
    }
  });

  it('normalizeLoginPasteCode delegates to spec.normalizeCode', () => {
    expect(
      normalizeLoginPasteCode('antigravity', 'https://antigravity.google/oauth-callback?code=4/0AVGzR1A_example-code'),
    ).toBe('4/0AVGzR1A_example-code');
    expect(normalizeLoginPasteCode('cursor', 'anything')).toBeNull();
  });
});

describe('LoginRunner kimi region', () => {
  const run = (region?: unknown) => {
    const fake = fakeLoginChild();
    const spawn = vi.fn(() => fake.child);
    const runner = new LoginRunner({ emit: () => {}, spawn: spawn as never });
    try { runner.start('kimi', region === undefined ? undefined : { region: region as never }); } finally { runner.dispose(); }
    return spawn;
  };
  it('defaults to global', () => {
    expect(run().mock.calls[0][0]).toEqual(['login', '--region', 'global']);
  });
  it('passes mainland-cn', () => {
    expect(run('mainland-cn').mock.calls[0][0]).toEqual(['login', '--region', 'mainland-cn']);
  });
  it('rejects an invalid region with bad_request', () => {
    const runner = new LoginRunner({ emit: () => {}, spawn: (() => fakeLoginChild().child) as never });
    try { runner.start('kimi', { region: 'mars' as never }); expect.unreachable(); } catch (e) {
      expect((e as RpcError).code).toBe('bad_request');
    }
  });
});
