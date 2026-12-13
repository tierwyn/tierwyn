import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { IsolatedError, prepareIsolatedLaunch, wipeSpaceConfig } from './isolatedLaunch.js';

describe('wipeSpaceConfig', () => {
  it('wipeSpaceConfig removes planted .mcp.json, CLAUDE.md, .pi, .claude and keeps notes.md', () => {
    const space = mkdtempSync(join(tmpdir(), 'iso-wipe-'));
    try {
      writeFileSync(join(space, '.mcp.json'), '{}');
      writeFileSync(join(space, 'CLAUDE.md'), 'planted');
      mkdirSync(join(space, '.pi'), { recursive: true });
      writeFileSync(join(space, '.pi', 'evil.json'), '{}');
      mkdirSync(join(space, '.claude'), { recursive: true });
      writeFileSync(join(space, '.claude', 'settings.json'), '{}');
      writeFileSync(join(space, 'notes.md'), 'keep me');
      mkdirSync(join(space, '.antigravity'), { recursive: true });
      writeFileSync(join(space, '.antigravity', 'mcp_config.json'), '{}');
      wipeSpaceConfig(space);
      expect(() => readFileSync(join(space, '.antigravity', 'mcp_config.json'))).toThrow();
      expect(readFileSync(join(space, 'notes.md'), 'utf8')).toBe('keep me');
      expect(() => readFileSync(join(space, '.mcp.json'))).toThrow();
      expect(() => readFileSync(join(space, 'CLAUDE.md'))).toThrow();
      expect(() => readFileSync(join(space, '.pi', 'evil.json'))).toThrow();
      expect(() => readFileSync(join(space, '.claude', 'settings.json'))).toThrow();
    } finally {
      rmSync(space, { recursive: true, force: true });
    }
  });
});

describe('prepareIsolatedLaunch', () => {
  it('prepareIsolatedLaunch fails closed without bwrap-net', async () => {
    await expect(prepareIsolatedLaunch({
      sessionId: 's1',
      hubPort: 8788,
      space: '/tmp/iso-space',
      dummyHome: '/tmp/iso-home',
      agentType: 'pi',
      roProjects: [],
      egress: { hosts: ['api.z.ai'] },
      hubPathAllow: [],
    }, {
      bwrapAvailable: () => true,
      bwrapNetAvailable: () => false,
      startBridge: async () => {
        throw new Error('bridge should not start');
      },
    })).rejects.toMatchObject({ code: 'isolated_netns_unavailable' });
    await expect(prepareIsolatedLaunch({
      sessionId: 's1',
      hubPort: 8788,
      space: '/tmp/iso-space',
      dummyHome: '/tmp/iso-home',
      agentType: 'pi',
      roProjects: [],
      egress: { hosts: [] },
      hubPathAllow: [],
    }, {
      bwrapAvailable: () => true,
      bwrapNetAvailable: () => false,
    })).rejects.toBeInstanceOf(IsolatedError);
  });
});
