import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { runMigrations } from '../db/migrate.js';
import { migrations } from '../db/migrations/index.js';
import { seedDefaultSettings } from '../db/seed.js';
import { createProject } from '../repositories/projects.js';
import { createConversation } from '../repositories/conversations.js';
import { createIsolatedProject, setGrants } from '../repositories/isolated.js';
import { updateGeneralSettings } from '../repositories/settings.js';
import { hubPathAllowFor, describeSandboxAccess, templateIsolatable, assistantEgress } from './access.js';
import { decide } from '../sandbox/netPolicy.js';
import type { Project } from '@tierwyn/shared';
import type { TokenCapability } from '../spawn/tokens.js';

describe('hubPathAllowFor', () => {
  const memory = new Set<TokenCapability>(['plugin', 'memory']);

  it('minimal profile excludes /agent/plugins/ and includes /agent/memory', () => {
    const rules = hubPathAllowFor(memory, { id: 'minimal', plugins: [], usage: false, memory: false });
    const prefixes = rules.map((r) => r.prefix);
    expect(prefixes).toContain('/agent/help/');
    expect(prefixes).toContain('/agent/memory');
    expect(prefixes).toContain('/agent/search');
    expect(prefixes).not.toContain('/agent/plugins/');
    expect(prefixes.some((p) => p.includes('schedules') || p.includes('timers'))).toBe(false);
  });

  it('firecrawl grant includes /agent/plugins/', () => {
    const rules = hubPathAllowFor(memory, { id: 'web', plugins: ['firecrawl'], usage: false });
    expect(rules.some((r) => r.prefix === '/agent/plugins/' && r.methods.includes('POST'))).toBe(true);
  });

  it('usage grant includes /agent/usage GET', () => {
    const rules = hubPathAllowFor(memory, { id: 'u', plugins: [], usage: true });
    expect(rules.some((r) => r.prefix === '/agent/usage' && r.methods.includes('GET'))).toBe(true);
  });

  it('spawn includes exact /spawn POST and /spawn/ GET+POST; never schedules or timers', () => {
    const caps = new Set<TokenCapability>(['plugin', 'memory', 'spawn']);
    const rules = hubPathAllowFor(caps, { id: 'minimal', plugins: [], usage: false });
    expect(rules.some((r) => r.prefix === '/spawn' && r.exact && r.methods.includes('POST'))).toBe(true);
    expect(rules.some((r) => r.prefix === '/spawn/' && r.methods.includes('GET') && r.methods.includes('POST'))).toBe(true);
    expect(JSON.stringify(rules)).not.toMatch(/schedules|timers|\/tasks|\/agent\/super/);
  });
});

describe('assistantEgress allowed sites', () => {
  it('opens a listed site on public 443 only, for any adapter, with Public off', () => {
    const project = (allowHosts?: string[]) =>
      ({ isolation: { network: { public: false, private: false, localRules: [], allowHosts } } }) as unknown as Project;
    const reach = (p: Project, ip: string, port: number) =>
      decide('openrouter.ai', port, ip, assistantEgress(p, 'pi', 'openrouter/x'), new Set()).allow;

    expect(reach(project(), '104.18.2.115', 443)).toBe(false);
    expect(reach(project(['openrouter.ai']), '104.18.2.115', 443)).toBe(true);
    for (const port of [80, 8443]) expect(reach(project(['openrouter.ai']), '104.18.2.115', port)).toBe(false);
    for (const ip of ['192.168.1.5', '127.0.0.1', '169.254.169.254']) {
      expect(reach(project(['openrouter.ai']), ip, 443)).toBe(false);
    }
  });
});

describe('describeSandboxAccess', () => {
  let db: Database.Database;
  let dataDir: string;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db, migrations);
    seedDefaultSettings(db);
    dataDir = mkdtempSync(join(tmpdir(), 'tierwyn-iso-acc-'));
  });

  afterEach(() => {
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('default assistant: one rw space, public off, empty plugins, no delegation', () => {
    const asst = createIsolatedProject(db, dataDir, { name: 'Research' });
    const conv = createConversation(db, { projectId: asst.id, title: 'chat' });
    const access = describeSandboxAccess(db, conv.id, { dataDir });
    expect(access).not.toBeNull();
    expect(access!.files.filter((f) => f.mode === 'rw')).toHaveLength(1);
    expect(access!.network.public).toBe(false);
    expect(access!.tierwyn.plugins).toEqual([]);
    expect(access!.tierwyn.delegation).toBeNull();
    expect(access!.files.some((f) => f.mode === 'hidden')).toBe(true);
  });

  it('masked grant entries carry counts and no masked basename', () => {
    const asst = createIsolatedProject(db, dataDir, { name: 'Research' });
    const grantRoot = mkdtempSync(join(tmpdir(), 'tierwyn-grant-'));
    const secretName = 'secret-token-xyz.pem';
    writeFileSync(join(grantRoot, secretName), 'nope');
    writeFileSync(join(grantRoot, 'README.md'), 'ok');
    const granted = createProject(db, { name: 'App', rootPath: grantRoot });
    setGrants(db, asst.id, [granted.id]);
    const conv = createConversation(db, { projectId: asst.id, title: 'chat' });
    const access = describeSandboxAccess(db, conv.id, { dataDir });
    const ro = access!.files.find((f) => f.mode === 'ro');
    expect(ro?.maskedCount).toBeGreaterThan(0);
    expect(JSON.stringify(access)).not.toContain(secretName);
    rmSync(grantRoot, { recursive: true, force: true });
  });

  it('returns null for a normal project conversation', () => {
    const p = createProject(db, { name: 'App', rootPath: '/tmp/app' });
    const conv = createConversation(db, { projectId: p.id, title: 'chat' });
    expect(describeSandboxAccess(db, conv.id, { dataDir })).toBeNull();
  });

  it('zips RO grants by root/name so a missing grant does not shift later names', () => {
    const asst = createIsolatedProject(db, dataDir, { name: 'Research' });
    const missing = createProject(db, { name: 'Missing', rootPath: join(dataDir, 'no-such-grant-root') });
    const grantRoot = mkdtempSync(join(tmpdir(), 'tierwyn-grant-ok-'));
    writeFileSync(join(grantRoot, 'README.md'), 'ok');
    const real = createProject(db, { name: 'RealApp', rootPath: grantRoot });
    setGrants(db, asst.id, [missing.id, real.id]);
    const conv = createConversation(db, { projectId: asst.id, title: 'chat' });
    const access = describeSandboxAccess(db, conv.id, { dataDir });
    const ro = access!.files.filter((f) => f.mode === 'ro');
    expect(ro.map((f) => f.label)).toEqual(['RealApp']);
    expect(ro[0]?.path).toBeTruthy();
    expect(JSON.stringify(access)).not.toContain('Missing');
    rmSync(grantRoot, { recursive: true, force: true });
  });

  it('lists claude-code model hosts when agentType is passed', () => {
    const asst = createIsolatedProject(db, dataDir, { name: 'Research' });
    const conv = createConversation(db, { projectId: asst.id, title: 'chat' });
    const access = describeSandboxAccess(db, conv.id, { dataDir, agentType: 'claude-code' });
    expect(access!.network.modelHosts).toContain('api.anthropic.com');
  });

  it('includes ANTHROPIC_BASE_URL host from process.env (N-3)', () => {
    const asst = createIsolatedProject(db, dataDir, { name: 'Research' });
    const conv = createConversation(db, { projectId: asst.id, title: 'chat' });
    const prev = process.env.ANTHROPIC_BASE_URL;
    process.env.ANTHROPIC_BASE_URL = 'https://gw.example.com/v1';
    try {
      const access = describeSandboxAccess(db, conv.id, { dataDir, agentType: 'claude-code' });
      expect(access!.network.modelHosts).toContain('gw.example.com');
    } finally {
      if (prev === undefined) delete process.env.ANTHROPIC_BASE_URL;
      else process.env.ANTHROPIC_BASE_URL = prev;
    }
  });

  it('ANDs the memory flag with the general memories setting', () => {
    const asst = createIsolatedProject(db, dataDir, { name: 'Research' });
    const conv = createConversation(db, { projectId: asst.id, title: 'chat', capabilityProfile: 'all' });
    expect(describeSandboxAccess(db, conv.id, { dataDir })!.tierwyn.memory).toBe(false);
    updateGeneralSettings(db, { memories: true });
    expect(describeSandboxAccess(db, conv.id, { dataDir })!.tierwyn.memory).toBe(true);
    updateGeneralSettings(db, { memories: false });
    expect(describeSandboxAccess(db, conv.id, { dataDir })!.tierwyn.memory).toBe(false);
  });
});

describe('templateIsolatable', () => {
  it('rejects a roster that names a non-isolatable agent', () => {
    const r = templateIsolatable(
      { name: 't', roles: [{ role: 'ui', profileId: 'cursor:composer', when: 'x' }] },
      (id) => id.split(':')[0],
    );
    expect(r.ok).toBe(false);
  });

  it('accepts claude-code and pi roles', () => {
    const r = templateIsolatable(
      { name: 't', roles: [
        { role: 'a', profileId: 'claude-code:sonnet-4.6', when: 'x' },
        { role: 'b', profileId: 'pi:glm', when: 'x' },
      ] },
      (id) => id.split(':')[0],
    );
    expect(r.ok).toBe(true);
  });
});
