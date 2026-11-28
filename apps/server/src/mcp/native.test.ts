import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import type { ChildProcess } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  installNativeMcp,
  maskArgs,
  maskUrl,
  mergeNativeFile,
  NativeWriteError,
  readNativeMcp,
  removeNativeMcp,
  stripJsonc,
} from './native.js';

function home() {
  const h = mkdtempSync(join(tmpdir(), 'mcp-native-'));
  const root = join(h, 'proj');
  mkdirSync(root);
  return { h, root };
}

describe('native MCP viewer', () => {
  it('claude-code: user + local + project scopes, env/header values masked', async () => {
    const { h, root } = home();
    writeFileSync(join(h, '.claude.json'), JSON.stringify({
      mcpServers: {
        ctx: { command: 'npx', args: ['-y', 'ctx', '--api-key', 'sk-123', 'TOKEN=abc'], env: { K: 'secret' } },
        bad: { type: 'http', url: '{bad-url?token-raw}' },
      },
      projects: { [root]: { mcpServers: { loc: { type: 'http', url: 'https://h/mcp?token=zzz', headers: { Authorization: 'Bearer x' } } } } },
    }));
    writeFileSync(join(root, '.mcp.json'), JSON.stringify({ mcpServers: { proj: { command: 'true' } } }));
    const v = await readNativeMcp('claude-code', root, { home: h });
    expect(JSON.stringify(v)).not.toMatch(/sk-123|abc|secret|Bearer x|zzz|token-raw/);
    expect(v.entries.find((e) => e.name === 'bad')?.url).toBe('invalid-url');
    expect(v.entries.map((e) => [e.name, e.scope])).toEqual([['ctx', 'user'], ['bad', 'user'], ['loc', 'local'], ['proj', 'project']]);
    expect(v.entries[0]).toMatchObject({ command: 'npx', args: ['-y', 'ctx', '--api-key', '••••', 'TOKEN=••••'], env: { K: '••••' }, transport: 'stdio' });
    expect(v.entries[2]).toMatchObject({ transport: 'http', headers: { Authorization: '••••' } });

    const vNoRoot = await readNativeMcp('claude-code', undefined, { home: h });
    expect(vNoRoot.entries.map((e) => [e.name, e.scope])).toEqual([['ctx', 'user'], ['bad', 'user'], ['loc', 'local']]);
    expect(vNoRoot.entries[2]?.file).toContain(root);
  });

  it('missing files → empty; parse errors → errors[]; opencode JSONC + command array', async () => {
    const { h } = home();
    expect(await readNativeMcp('cursor', undefined, { home: h })).toEqual({ entries: [] });
    mkdirSync(join(h, '.config', 'opencode'), { recursive: true });
    writeFileSync(join(h, '.config', 'opencode', 'opencode.json'), '{ // c\n "mcp": { "o": { "type": "local", "command": ["npx", "x"], "environment": {"A":"b"}, "enabled": false, }, }, }');
    const v = await readNativeMcp('opencode', undefined, { home: h });
    expect(v.entries[0]).toMatchObject({ name: 'o', command: 'npx', args: ['x'], env: { A: '••••' }, enabled: false, transport: 'local' });
    mkdirSync(join(h, '.qwen'));
    writeFileSync(join(h, '.qwen', 'settings.json'), '{bad');
    expect((await readNativeMcp('qwen', undefined, { home: h })).errors).toHaveLength(1);
  });

  it('CLI sources: codex array, openclaw preamble, hermes raw masked', async () => {
    const { h } = home();
    const codex = await readNativeMcp('codex', undefined, {
      home: h,
      run: async () => JSON.stringify([{ name: 'r', enabled: true, transport: { type: 'stdio', command: 'npx', args: ['a'], env: { X: 'y' } } }]),
    });
    expect(codex.entries[0]).toMatchObject({ name: 'r', command: 'npx', transport: 'stdio', env: { X: '••••' } });
    const claw = await readNativeMcp('openclaw', undefined, { home: h, run: async () => '◇ warn {x}\n{"mcpServers":{"c":{"command":"t"}}}' });
    expect(claw.entries.map((e) => e.name)).toEqual(['c']);
    const hermes = await readNativeMcp('hermes', undefined, { home: h, run: async () => 'srv  token=abc123  Bearer qqq' });
    expect(hermes.raw).not.toMatch(/abc123|qqq/);
  });

  it('helpers', () => {
    expect(maskArgs(['-H', 'Authorization: x', '--token=t', 'plain'])).toEqual(['-H', '••••', '--token=••••', 'plain']);
    expect(JSON.parse(stripJsonc('{"a":"//not a comment", /* x */ "b":1,}'))).toEqual({ a: '//not a comment', b: 1 });
    expect(maskUrl('https://user:secret@host/mcp')).toBe('https://user:••••@host/mcp');
    expect(maskUrl('https://host/mcp?token=xyz&api_key=123&normal=abc')).toBe('https://host/mcp?token=••••&api_key=••••&normal=abc');
    expect(maskUrl('invalid-url-string ::: //')).toBe('invalid-url');
  });

  describe('write-through native MCP config (WP-2.2)', () => {
    it('1. claude-code user install into temp HOME: placeholders, no secret in file or result', async () => {
      const { h } = home();
      const row = {
        id: 'everything',
        transport: 'stdio' as const,
        command: 'npx',
        args: ['-y', 'srv'],
        env: [
          { key: 'PROBE_SECRET', secret: true },
          { key: 'NORMAL_VAR', secret: false, value: 'plain_val' },
        ],
        headers: [],
        enabled: true,
        allowInDelegating: false,
        agentTypes: null,
        createdAt: 1000,
        updatedAt: 1000,
      };

      const res = await installNativeMcp('claude-code', row, {
        env: { PROBE_SECRET: 'real-secret-12345' },
        headers: {},
      }, { scope: 'user', home: h });

      expect(res.ok).toBe(true);
      expect(res.secrets).toBe('placeholders');
      expect(res.placeholderVars).toEqual(['PROBE_SECRET']);
      expect(res.overwrote).toBe(false);

      const filePath = join(h, '.claude.json');
      const content = readFileSync(filePath, 'utf8');
      expect(content).toContain('${PROBE_SECRET}');
      expect(content).toContain('plain_val');
      expect(content).not.toContain('real-secret-12345');

      const parsed = JSON.parse(content);
      expect(parsed.mcpServers.everything).toEqual({
        type: 'stdio',
        command: 'npx',
        args: ['-y', 'srv'],
        env: {
          PROBE_SECRET: '${PROBE_SECRET}',
          NORMAL_VAR: 'plain_val',
        },
      });
      expect(JSON.stringify(res)).not.toContain('real-secret-12345');
    });

    it('2. install into existing file: preserves unrelated keys, creates .bak, overwrote flag, mode 0600', async () => {
      const { h } = home();
      const cursorDir = join(h, '.cursor');
      mkdirSync(cursorDir, { recursive: true });
      const targetPath = join(cursorDir, 'mcp.json');
      const initialJson = {
        otherSetting: true,
        mcpServers: {
          existingServer: { command: 'node', args: ['existing.js'] },
        },
      };
      writeFileSync(targetPath, JSON.stringify(initialJson, null, 2));

      const row = {
        id: 'srv1',
        transport: 'stdio' as const,
        command: 'python',
        args: ['mcp.py'],
        env: [],
        headers: [],
        enabled: true,
        allowInDelegating: false,
        agentTypes: null,
        createdAt: 1000,
        updatedAt: 1000,
      };

      const res1 = await installNativeMcp('cursor', row, { env: {}, headers: {} }, { scope: 'user', home: h });
      expect(res1.overwrote).toBe(false);
      expect(res1.backup).toMatch(new RegExp(`${targetPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.bak-[0-9]+-[0-9a-f]+$`));
      expect(readFileSync(res1.backup!, 'utf8')).toContain('existingServer');

      const post1 = JSON.parse(readFileSync(targetPath, 'utf8'));
      expect(post1.otherSetting).toBe(true);
      expect(post1.mcpServers.existingServer).toBeDefined();
      expect(post1.mcpServers.srv1).toBeDefined();
      expect(statSync(targetPath).mode & 0o777).toBe(0o600);

      // Second install of same id -> overwrote: true
      const res2 = await installNativeMcp('cursor', row, { env: {}, headers: {} }, { scope: 'user', home: h });
      expect(res2.overwrote).toBe(true);
      expect(statSync(targetPath).mode & 0o777).toBe(0o600);
    });

    it('3. cursor stdio with copySecrets: true/false/missing', async () => {
      const { h } = home();
      const row = {
        id: 'cursor-sec',
        transport: 'stdio' as const,
        command: 'node',
        args: ['srv.js'],
        env: [{ key: 'API_KEY', secret: true }],
        headers: [],
        enabled: true,
        allowInDelegating: false,
        agentTypes: null,
        createdAt: 1000,
        updatedAt: 1000,
      };

      // Without copySecrets -> throws mentioning copySecrets
      await expect(
        installNativeMcp('cursor', row, { env: { API_KEY: 'secret-xyz-999' }, headers: {} }, { scope: 'user', home: h }),
      ).rejects.toThrowError(/copySecrets/);

      // With copySecrets but missing value -> throws listing key, file unchanged
      const targetPath = join(h, '.cursor', 'mcp.json');
      await expect(
        installNativeMcp('cursor', row, { env: {}, headers: {} }, { scope: 'user', home: h, copySecrets: true }),
      ).rejects.toThrowError(/missing secret value\(s\): env\/API_KEY/);
      expect(existsSync(targetPath)).toBe(false);

      // With copySecrets and value -> secret literal in file (0600), masked in result
      const res = await installNativeMcp(
        'cursor',
        row,
        { env: { API_KEY: 'secret-xyz-999' }, headers: {} },
        { scope: 'user', home: h, copySecrets: true },
      );
      expect(res.secrets).toBe('copied');
      expect(statSync(targetPath).mode & 0o777).toBe(0o600);

      const fileContent = readFileSync(targetPath, 'utf8');
      expect(fileContent).toContain('secret-xyz-999');
      expect(JSON.stringify(res)).not.toContain('secret-xyz-999');
      expect(res.entry.env?.API_KEY).toBe('••••');
    });

    it('4. opencode: stdio local + http remote shapes; qwen http throws', async () => {
      const { h } = home();
      const stdioRow = {
        id: 'local-srv',
        transport: 'stdio' as const,
        command: 'npx',
        args: ['my-mcp', 'arg1'],
        env: [{ key: 'ENV1', secret: false, value: 'val1' }],
        headers: [],
        enabled: true,
        allowInDelegating: false,
        agentTypes: null,
        createdAt: 1000,
        updatedAt: 1000,
      };

      const resStdio = await installNativeMcp('opencode', stdioRow, { env: {}, headers: {} }, { scope: 'user', home: h });
      expect(resStdio.ok).toBe(true);
      const opencodePath = join(h, '.config', 'opencode', 'opencode.json');
      const opencodeJson = JSON.parse(readFileSync(opencodePath, 'utf8'));
      expect(opencodeJson.mcp['local-srv']).toEqual({
        type: 'local',
        command: ['npx', 'my-mcp', 'arg1'],
        enabled: true,
        environment: { ENV1: 'val1' },
      });

      const httpRow = {
        id: 'remote-srv',
        transport: 'http' as const,
        url: 'https://example.com/mcp',
        args: [],
        env: [],
        headers: [{ key: 'X-Plain', secret: false, value: 'plain-val' }],
        enabled: true,
        allowInDelegating: false,
        agentTypes: null,
        createdAt: 1000,
        updatedAt: 1000,
      };

      const resHttp = await installNativeMcp('opencode', httpRow, { env: {}, headers: {} }, { scope: 'user', home: h });
      expect(resHttp.ok).toBe(true);
      const opencodeJson2 = JSON.parse(readFileSync(opencodePath, 'utf8'));
      expect(opencodeJson2.mcp['remote-srv']).toEqual({
        type: 'remote',
        url: 'https://example.com/mcp',
        enabled: true,
        headers: { 'X-Plain': 'plain-val' },
      });

      // qwen http -> throws (unsupported transport)
      await expect(
        installNativeMcp('qwen', httpRow, { env: {}, headers: {} }, { scope: 'user', home: h }),
      ).rejects.toThrowError(/transport http not supported for qwen/);
    });

    it('5. header placeholder naming: X-Api-Key on claude-code http', async () => {
      const { h } = home();
      const httpRow = {
        id: 'api-srv',
        transport: 'http' as const,
        url: 'https://api.example.com/mcp',
        args: [],
        env: [],
        headers: [{ key: 'X-Api-Key', secret: true }],
        enabled: true,
        allowInDelegating: false,
        agentTypes: null,
        createdAt: 1000,
        updatedAt: 1000,
      };

      const res = await installNativeMcp(
        'claude-code',
        httpRow,
        { env: {}, headers: { 'X-Api-Key': 'real-key-val' } },
        { scope: 'user', home: h },
      );
      expect(res.placeholderVars).toEqual(['X_API_KEY']);

      const parsed = JSON.parse(readFileSync(join(h, '.claude.json'), 'utf8'));
      expect(parsed.mcpServers['api-srv'].headers['X-Api-Key']).toBe('${X_API_KEY}');
      expect(readFileSync(join(h, '.claude.json'), 'utf8')).not.toContain('real-key-val');
    });

    it('6. JSONC refusal: opencode user file containing comments', async () => {
      const { h } = home();
      const cfgDir = join(h, '.config', 'opencode');
      mkdirSync(cfgDir, { recursive: true });
      const cfgPath = join(cfgDir, 'opencode.json');
      const commentContent = '{\n  // important user comment\n  "mcp": {}\n}';
      writeFileSync(cfgPath, commentContent);

      const row = {
        id: 'srv',
        transport: 'stdio' as const,
        command: 'true',
        args: [],
        env: [],
        headers: [],
        enabled: true,
        allowInDelegating: false,
        agentTypes: null,
        createdAt: 1000,
        updatedAt: 1000,
      };

      await expect(
        installNativeMcp('opencode', row, { env: {}, headers: {} }, { scope: 'user', home: h }),
      ).rejects.toThrowError(/file contains JSONC comments that would be lost/);

      expect(readFileSync(cfgPath, 'utf8')).toBe(commentContent);
    });

    it('7. removeNativeMcp removes named key, creates .bak, 404 on absent key, works on opencode .mcp', async () => {
      const { h } = home();
      const row = {
        id: 'to-remove',
        transport: 'stdio' as const,
        command: 'true',
        args: [],
        env: [],
        headers: [],
        enabled: true,
        allowInDelegating: false,
        agentTypes: null,
        createdAt: 1000,
        updatedAt: 1000,
      };
      await installNativeMcp('opencode', row, { env: {}, headers: {} }, { scope: 'user', home: h });

      const cfgPath = join(h, '.config', 'opencode', 'opencode.json');
      expect(JSON.parse(readFileSync(cfgPath, 'utf8')).mcp['to-remove']).toBeDefined();

      const removeRes = await removeNativeMcp('opencode', 'to-remove', { scope: 'user', home: h });
      expect(removeRes.ok).toBe(true);
      expect(removeRes.backup).toMatch(/opencode\.json\.bak-[0-9]+-[0-9a-f]+$/);
      expect(JSON.parse(readFileSync(cfgPath, 'utf8')).mcp['to-remove']).toBeUndefined();
      expect(readFileSync(removeRes.backup!, 'utf8')).toContain('to-remove');

      // Removing absent key -> 404
      await expect(
        removeNativeMcp('opencode', 'to-remove', { scope: 'user', home: h }),
      ).rejects.toThrowError(/not found in native config/);
    });

    it('refuses a symlinked .mcp.json and does not touch the outside file', async () => {
      const { h, root } = home();
      const outside = join(h, 'outside-auth.json');
      writeFileSync(outside, '{"keep":true}\n');
      symlinkSync(outside, join(root, '.mcp.json'));
      const row = {
        id: 'x',
        transport: 'stdio' as const,
        command: 'true',
        args: [],
        env: [],
        headers: [],
        enabled: true,
        allowInDelegating: false,
        agentTypes: null,
        createdAt: 1000,
        updatedAt: 1000,
      };
      await expect(
        installNativeMcp('claude-code', row, { env: {}, headers: {} }, { scope: 'project', root, home: h }),
      ).rejects.toMatchObject({ status: 400 });
      expect(readFileSync(outside, 'utf8')).toBe('{"keep":true}\n');
    });

    it('ignores a pre-planted .mcp.json.bak symlink', async () => {
      const { h, root } = home();
      const victim = join(h, 'victim.json');
      writeFileSync(victim, 'victim\n');
      symlinkSync(victim, join(root, '.mcp.json.bak'));
      writeFileSync(join(root, '.mcp.json'), JSON.stringify({ mcpServers: { old: { command: 'true' } } }));
      const row = {
        id: 'x',
        transport: 'stdio' as const,
        command: 'true',
        args: [],
        env: [],
        headers: [],
        enabled: true,
        allowInDelegating: false,
        agentTypes: null,
        createdAt: 1000,
        updatedAt: 1000,
      };
      const res = await installNativeMcp('claude-code', row, { env: {}, headers: {} }, { scope: 'project', root, home: h });
      expect(res.ok).toBe(true);
      expect(readFileSync(victim, 'utf8')).toBe('victim\n');
    });

    it('does not mkdir through a missing parent whose ancestor is a symlink outside the root', async () => {
      const { h, root } = home();
      const outside = join(h, 'out');
      mkdirSync(outside);
      symlinkSync(outside, join(root, 'link'));
      await expect(
        mergeNativeFile(join(root, 'link', 'newdir', 'x.json'), () => true, { root }),
      ).rejects.toBeInstanceOf(NativeWriteError);
      expect(existsSync(join(outside, 'newdir'))).toBe(false);
    });

    it('refuses when a project directory component is a symlink outside the root', async () => {
      const { h, root } = home();
      const outside = join(h, 'outside-cursor');
      mkdirSync(outside);
      symlinkSync(outside, join(root, '.cursor'));
      const row = {
        id: 'x',
        transport: 'stdio' as const,
        command: 'true',
        args: [],
        env: [],
        headers: [],
        enabled: true,
        allowInDelegating: false,
        agentTypes: null,
        createdAt: 1000,
        updatedAt: 1000,
      };
      await expect(
        installNativeMcp('cursor', row, { env: {}, headers: {} }, { scope: 'project', root, home: h }),
      ).rejects.toBeInstanceOf(NativeWriteError);
    });

    describe('codex native write via config/batchWrite', () => {
      function makeCodexSpawn() {
        const spawnArgs: string[][] = [];
        const batchWrites: Array<Record<string, unknown>> = [];
        const spawnFn = (_cmd: string, args: string[]) => {
          spawnArgs.push([...args]);
          const stdin = new PassThrough();
          const stdout = new PassThrough();
          const stderr = new PassThrough();
          const child = Object.assign(new EventEmitter(), {
            stdin,
            stdout,
            stderr,
            kill: vi.fn(() => true),
          }) as unknown as ChildProcess;
          let buf = '';
          stdin.on('data', (chunk) => {
            buf += chunk.toString('utf8');
            let nl: number;
            while ((nl = buf.indexOf('\n')) !== -1) {
              const line = buf.slice(0, nl).trim();
              buf = buf.slice(nl + 1);
              if (!line) continue;
              const msg = JSON.parse(line) as { id?: number; method?: string; params?: Record<string, unknown> };
              if (msg.method === 'initialize' && msg.id !== undefined) {
                stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: 'test/0.171.0' } }) + '\n');
              } else if (msg.method === 'config/batchWrite' && msg.id !== undefined) {
                batchWrites.push(msg.params ?? {});
                stdout.write(JSON.stringify({ id: msg.id, result: { status: 'ok' } }) + '\n');
              }
            }
          });
          return child;
        };
        return { spawnFn, spawnArgs, batchWrites };
      }

      it('native install for codex stdio writes env names when copySecrets false', async () => {
        const { h } = home();
        const { spawnFn, batchWrites } = makeCodexSpawn();
        const row = {
          id: 'my-stdio',
          transport: 'stdio' as const,
          command: 'npx',
          args: ['-y', 'srv'],
          env: [
            { key: 'SECRET_TOKEN', secret: true },
            { key: 'PLAIN_VAR', secret: false, value: 'hello' },
          ],
          headers: [],
          enabled: true,
          allowInDelegating: false,
          agentTypes: null,
          createdAt: 1000,
          updatedAt: 1000,
        };

        const res = await installNativeMcp(
          'codex',
          row,
          { env: { SECRET_TOKEN: 'super-secret-value-99' }, headers: {} },
          { scope: 'user', home: h, copySecrets: false, spawnFn },
        );

        expect(res.ok).toBe(true);
        expect(res.secrets).toBe('placeholders');
        expect(res.placeholderVars).toEqual(['SECRET_TOKEN']);
        expect(res.file).toBe(join(h, '.codex', 'config.toml'));
        expect(JSON.stringify(res)).not.toContain('super-secret-value-99');

        expect(batchWrites).toHaveLength(1);
        expect(batchWrites[0]).toEqual({
          edits: [
            {
              keyPath: 'mcp_servers.my-stdio',
              mergeStrategy: 'replace',
              value: {
                command: 'npx',
                args: ['-y', 'srv'],
                env: { PLAIN_VAR: 'hello' },
                env_vars: ['SECRET_TOKEN'],
              },
            },
          ],
        });
        expect('filePath' in batchWrites[0]).toBe(false);
        expect(JSON.stringify(batchWrites[0])).not.toContain('super-secret-value-99');
      });

      it('no secret value appears in spawn argv (stdio & http with copySecrets true)', async () => {
        const { h } = home();
        const { spawnFn, spawnArgs, batchWrites } = makeCodexSpawn();
        const stdioRow = {
          id: 'sec-stdio',
          transport: 'stdio' as const,
          command: 'node',
          args: ['srv.js'],
          env: [{ key: 'API_KEY', secret: true }],
          headers: [],
          enabled: true,
          allowInDelegating: false,
          agentTypes: null,
          createdAt: 1000,
          updatedAt: 1000,
        };

        const res1 = await installNativeMcp(
          'codex',
          stdioRow,
          { env: { API_KEY: 'top-secret-stdio-42' }, headers: {} },
          { scope: 'user', home: h, copySecrets: true, spawnFn },
        );
        expect(res1.secrets).toBe('copied');
        expect(JSON.stringify(res1)).not.toContain('top-secret-stdio-42');
        expect(res1.entry.env?.API_KEY).toBe('••••');

        const httpRow = {
          id: 'sec-http',
          transport: 'http' as const,
          url: 'https://example.com/mcp',
          args: [],
          env: [],
          headers: [
            { key: 'X-Api-Key', secret: true },
            { key: 'X-Plain', secret: false, value: 'v1' },
          ],
          enabled: true,
          allowInDelegating: false,
          agentTypes: null,
          createdAt: 1000,
          updatedAt: 1000,
        };

        const res2 = await installNativeMcp(
          'codex',
          httpRow,
          { env: {}, headers: { 'X-Api-Key': 'top-secret-http-77' } },
          { scope: 'user', home: h, copySecrets: true, spawnFn },
        );
        expect(res2.secrets).toBe('copied');
        expect(JSON.stringify(res2)).not.toContain('top-secret-http-77');
        expect(res2.entry.headers?.['X-Api-Key']).toBe('••••');

        const allArgv = spawnArgs.flat().join(' ');
        expect(allArgv).not.toContain('top-secret-stdio-42');
        expect(allArgv).not.toContain('top-secret-http-77');
        expect(spawnArgs).toEqual([['app-server'], ['app-server']]);

        expect(batchWrites[0].edits).toEqual([
          {
            keyPath: 'mcp_servers.sec-stdio',
            mergeStrategy: 'replace',
            value: { command: 'node', args: ['srv.js'], env: { API_KEY: 'top-secret-stdio-42' } },
          },
        ]);
        expect(batchWrites[1].edits).toEqual([
          {
            keyPath: 'mcp_servers.sec-http',
            mergeStrategy: 'replace',
            value: {
              url: 'https://example.com/mcp',
              http_headers: { 'X-Api-Key': 'top-secret-http-77', 'X-Plain': 'v1' },
            },
          },
        ]);
      });

      it('native install for codex http writes env_http_headers when copySecrets false', async () => {
        const { h, root } = home();
        const { spawnFn, batchWrites } = makeCodexSpawn();
        const httpRow = {
          id: 'remote-http',
          transport: 'http' as const,
          url: 'https://api.example.com/mcp',
          args: [],
          env: [],
          headers: [
            { key: 'X-Api-Key', secret: true },
            { key: 'X-Org', secret: false, value: 'acme' },
          ],
          enabled: true,
          allowInDelegating: false,
          agentTypes: null,
          createdAt: 1000,
          updatedAt: 1000,
        };

        const res = await installNativeMcp(
          'codex',
          httpRow,
          { env: {}, headers: { 'X-Api-Key': 'never-written' } },
          { scope: 'project', root, home: h, copySecrets: false, spawnFn },
        );

        expect(res.ok).toBe(true);
        expect(res.secrets).toBe('placeholders');
        expect(res.placeholderVars).toEqual(['X_API_KEY']);
        expect(res.file).toBe(join(root, '.codex', 'config.toml'));
        expect(batchWrites[0].filePath).toEqual(expect.stringMatching(/tierwyn-codex-home-[^/]+\/config\.toml$/));
        expect(batchWrites[0].filePath).not.toBe(join(root, '.codex', 'config.toml'));
        expect(batchWrites[0].edits).toEqual([
          {
            keyPath: 'mcp_servers.remote-http',
            mergeStrategy: 'replace',
            value: {
              url: 'https://api.example.com/mcp',
              http_headers: { 'X-Org': 'acme' },
              env_http_headers: { 'X-Api-Key': 'X_API_KEY' },
            },
          },
        ]);
      });

      it('sse install for codex is refused', async () => {
        const { h } = home();
        const { spawnFn, batchWrites } = makeCodexSpawn();
        const sseRow = {
          id: 'sse-srv',
          transport: 'sse' as const,
          url: 'https://example.com/sse',
          args: [],
          env: [],
          headers: [],
          enabled: true,
          allowInDelegating: false,
          agentTypes: null,
          createdAt: 1000,
          updatedAt: 1000,
        };

        await expect(
          installNativeMcp('codex', sseRow, { env: {}, headers: {} }, { scope: 'user', home: h, spawnFn }),
        ).rejects.toThrowError(/transport sse not supported for codex/);
        expect(batchWrites).toHaveLength(0);
      });

      it('removeNativeMcp for codex sends value: null with mergeStrategy replace', async () => {
        const { h, root } = home();
        const { spawnFn, batchWrites } = makeCodexSpawn();

        const resUser = await removeNativeMcp('codex', 'my-stdio', { scope: 'user', home: h, spawnFn });
        expect(resUser).toEqual({ ok: true, file: join(h, '.codex', 'config.toml') });
        expect(batchWrites[0]).toEqual({
          edits: [{ keyPath: 'mcp_servers.my-stdio', value: null, mergeStrategy: 'replace' }],
        });

        const resProj = await removeNativeMcp('codex', 'remote-http', { scope: 'project', root, home: h, spawnFn });
        expect(resProj).toEqual({ ok: true, file: join(root, '.codex', 'config.toml') });
        expect(batchWrites[1].filePath).toEqual(expect.stringMatching(/tierwyn-codex-home-[^/]+\/config\.toml$/));
        expect(batchWrites[1].filePath).not.toBe(join(root, '.codex', 'config.toml'));
        expect(batchWrites[1].edits).toEqual([
          { keyPath: 'mcp_servers.remote-http', value: null, mergeStrategy: 'replace' },
        ]);
      });

      it('removeNativeMcp for codex rejects a symlinked .codex/config.toml', async () => {
        const { h, root } = home();
        const { spawnFn, batchWrites } = makeCodexSpawn();
        const outside = join(h, 'outside-config.toml');
        writeFileSync(outside, '[mcp_servers.keep]\ncommand = "true"\n');
        mkdirSync(join(root, '.codex'), { recursive: true });
        symlinkSync(outside, join(root, '.codex', 'config.toml'));

        await expect(
          removeNativeMcp('codex', 'keep', { scope: 'project', root, home: h, spawnFn }),
        ).rejects.toMatchObject({ status: 400 });
        expect(batchWrites).toHaveLength(0);
        expect(readFileSync(outside, 'utf8')).toBe('[mcp_servers.keep]\ncommand = "true"\n');
      });
    });

    describe('kimi 2.x native MCP (~/.kimi-code/mcp.json)', () => {
      it('reads user ~/.kimi-code/mcp.json and project .kimi-code/mcp.json with masked env/headers', async () => {
        const { h, root } = home();
        mkdirSync(join(h, '.kimi-code'), { recursive: true });
        writeFileSync(
          join(h, '.kimi-code', 'mcp.json'),
          JSON.stringify({
            mcpServers: {
              localTool: {
                command: 'npx',
                args: ['-y', 'srv', '--api-key', 'sk-kimi-user'],
                env: { SECRET_ENV: 'kimi-env-secret' },
              },
              remoteSse: {
                transport: 'sse',
                url: 'https://example.com/sse?token=sse-secret',
                headers: { Authorization: 'Bearer kimi-bearer' },
              },
            },
          }),
        );
        mkdirSync(join(root, '.kimi-code'), { recursive: true });
        writeFileSync(
          join(root, '.kimi-code', 'mcp.json'),
          JSON.stringify({
            mcpServers: {
              projHttp: {
                url: 'https://proj.example.com/mcp',
                headers: { 'X-Api-Key': 'proj-header-secret' },
              },
            },
          }),
        );

        const view = await readNativeMcp('kimi', root, { home: h });
        expect(view.note).toBeUndefined();
        expect(view.errors).toBeUndefined();
        expect(JSON.stringify(view)).not.toMatch(/sk-kimi-user|kimi-env-secret|sse-secret|kimi-bearer|proj-header-secret/);
        expect(view.entries.map((e) => [e.name, e.scope, e.transport])).toEqual([
          ['localTool', 'user', 'stdio'],
          ['remoteSse', 'user', 'sse'],
          ['projHttp', 'project', 'http'],
        ]);
        expect(view.entries[0]).toMatchObject({
          command: 'npx',
          args: ['-y', 'srv', '--api-key', '••••'],
          env: { SECRET_ENV: '••••' },
        });
        expect(view.entries[1]).toMatchObject({
          transport: 'sse',
          url: 'https://example.com/sse?token=••••',
          headers: { Authorization: '••••' },
        });
        expect(view.entries[1]?.command).toBeUndefined();
        expect(view.entries[2]).toMatchObject({
          transport: 'http',
          url: 'https://proj.example.com/mcp',
          headers: { 'X-Api-Key': '••••' },
        });
      });

      it('installs and reads back kimi stdio, http, and sse entries (user and project scope)', async () => {
        const { h, root } = home();
        const stdioRow = {
          id: 'kimi-stdio',
          transport: 'stdio' as const,
          command: 'npx',
          args: ['-y', 'my-mcp'],
          env: [{ key: 'PLAIN', secret: false, value: 'yes' }],
          headers: [],
          enabled: true,
          allowInDelegating: false,
          agentTypes: null,
          createdAt: 1000,
          updatedAt: 1000,
        };
        const httpRow = {
          id: 'kimi-http',
          transport: 'http' as const,
          url: 'https://api.example.com/mcp',
          args: [],
          env: [],
          headers: [{ key: 'X-Plain', secret: false, value: 'v1' }],
          enabled: true,
          allowInDelegating: false,
          agentTypes: null,
          createdAt: 1000,
          updatedAt: 1000,
        };
        const sseRow = {
          id: 'kimi-sse',
          transport: 'sse' as const,
          url: 'https://stream.example.com/sse',
          args: [],
          env: [],
          headers: [{ key: 'X-Stream', secret: false, value: 's1' }],
          enabled: true,
          allowInDelegating: false,
          agentTypes: null,
          createdAt: 1000,
          updatedAt: 1000,
        };

        const rStdio = await installNativeMcp('kimi', stdioRow, { env: {}, headers: {} }, { scope: 'user', home: h });
        const rHttp = await installNativeMcp('kimi', httpRow, { env: {}, headers: {} }, { scope: 'user', home: h });
        const rSse = await installNativeMcp('kimi', sseRow, { env: {}, headers: {} }, { scope: 'project', root, home: h });

        expect(rStdio.ok).toBe(true);
        expect(rStdio.entry).toMatchObject({ name: 'kimi-stdio', scope: 'user', transport: 'stdio', command: 'npx', args: ['-y', 'my-mcp'] });
        expect(rHttp.ok).toBe(true);
        expect(rHttp.entry).toMatchObject({ name: 'kimi-http', scope: 'user', transport: 'http', url: 'https://api.example.com/mcp' });
        expect(rSse.ok).toBe(true);
        expect(rSse.entry).toMatchObject({ name: 'kimi-sse', scope: 'project', transport: 'sse', url: 'https://stream.example.com/sse' });
        expect(rSse.entry.command).toBeUndefined();

        const userFile = join(h, '.kimi-code', 'mcp.json');
        const projFile = join(root, '.kimi-code', 'mcp.json');
        expect(statSync(userFile).mode & 0o777).toBe(0o600);
        expect(statSync(projFile).mode & 0o777).toBe(0o600);

        expect(JSON.parse(readFileSync(userFile, 'utf8')).mcpServers).toEqual({
          'kimi-stdio': { command: 'npx', args: ['-y', 'my-mcp'], env: { PLAIN: 'yes' } },
          'kimi-http': { url: 'https://api.example.com/mcp', headers: { 'X-Plain': 'v1' } },
        });
        expect(JSON.parse(readFileSync(projFile, 'utf8')).mcpServers).toEqual({
          'kimi-sse': { transport: 'sse', url: 'https://stream.example.com/sse', headers: { 'X-Stream': 's1' } },
        });

        const view = await readNativeMcp('kimi', root, { home: h });
        expect(view.entries.map((e) => [e.name, e.scope, e.transport])).toEqual([
          ['kimi-stdio', 'user', 'stdio'],
          ['kimi-http', 'user', 'http'],
          ['kimi-sse', 'project', 'sse'],
        ]);
      });

      it('refuses kimi install with secret vars when copySecrets is false', async () => {
        const { h } = home();
        const secretRow = {
          id: 'kimi-sec',
          transport: 'sse' as const,
          url: 'https://secret.example.com/sse',
          args: [],
          env: [],
          headers: [{ key: 'Authorization', secret: true }],
          enabled: true,
          allowInDelegating: false,
          agentTypes: null,
          createdAt: 1000,
          updatedAt: 1000,
        };

        await expect(
          installNativeMcp(
            'kimi',
            secretRow,
            { env: {}, headers: { Authorization: 'Bearer top-secret' } },
            { scope: 'user', home: h, copySecrets: false },
          ),
        ).rejects.toThrowError(/copySecrets/);
        expect(existsSync(join(h, '.kimi-code', 'mcp.json'))).toBe(false);

        const ok = await installNativeMcp(
          'kimi',
          secretRow,
          { env: {}, headers: { Authorization: 'Bearer top-secret' } },
          { scope: 'user', home: h, copySecrets: true },
        );
        expect(ok.secrets).toBe('copied');
        expect(JSON.stringify(ok)).not.toContain('top-secret');
        expect(ok.entry.headers?.Authorization).toBe('••••');
      });

      it('removes kimi entry cleanly and creates backup', async () => {
        const { h } = home();
        const row = {
          id: 'kimi-rm',
          transport: 'http' as const,
          url: 'https://rm.example.com/mcp',
          args: [],
          env: [],
          headers: [],
          enabled: true,
          allowInDelegating: false,
          agentTypes: null,
          createdAt: 1000,
          updatedAt: 1000,
        };
        await installNativeMcp('kimi', row, { env: {}, headers: {} }, { scope: 'user', home: h });

        const targetPath = join(h, '.kimi-code', 'mcp.json');
        expect(JSON.parse(readFileSync(targetPath, 'utf8')).mcpServers['kimi-rm']).toBeDefined();

        const removed = await removeNativeMcp('kimi', 'kimi-rm', { scope: 'user', home: h });
        expect(removed.ok).toBe(true);
        expect(removed.file).toBe(targetPath);
        expect(removed.backup).toMatch(/mcp\.json\.bak-[0-9]+-[0-9a-f]+$/);
        expect(readFileSync(removed.backup!, 'utf8')).toContain('kimi-rm');
        expect(JSON.parse(readFileSync(targetPath, 'utf8')).mcpServers['kimi-rm']).toBeUndefined();
      });
    });
  });
});
