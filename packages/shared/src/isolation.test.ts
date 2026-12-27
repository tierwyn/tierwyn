import { describe, expect, it } from 'vitest';
import {
  ISOLATED_ADAPTERS,
  ISOLATED_UNSUPPORTED,
  ISOLATED_WORKSPACE_WIPE,
  ISOLATION_DEFAULTS,
  isolatedAgentAllowed,
  parsePorts,
  sanitiseIsolation,
} from './isolation.js';
import {
  SUPER_ADAPTERS,
  SUPER_GLOBAL_DEFAULTS,
  superAgentAllowed,
} from './super.js';

describe('ISOLATED_ADAPTERS / SUPER_ADAPTERS split', () => {
  it('Super still offers only claude-code and codex', () => {
    expect(Object.keys(SUPER_ADAPTERS).sort()).toEqual(['claude-code', 'codex']);
  });

  it('pi is isolatable but never Super-eligible', () => {
    expect(isolatedAgentAllowed('pi')).toBe(true);
    expect(superAgentAllowed('pi', SUPER_GLOBAL_DEFAULTS)).toBe(false);
    expect(superAgentAllowed('pi', { allowOtherAgents: true })).toBe(false);
    expect(ISOLATED_ADAPTERS.pi?.superCapable).toBe(false);
  });

  it('antigravity is isolatable but not Super-capable', () => {
    expect(isolatedAgentAllowed('antigravity')).toBe(true);
    expect(ISOLATED_UNSUPPORTED.antigravity).toBeUndefined();
    const row = ISOLATED_ADAPTERS.antigravity!;
    expect(row.superCapable).toBe(false);
    expect(row.providerToolsOff).toBe(false);
    expect(superAgentAllowed('antigravity', { allowOtherAgents: true })).toBe(false);
    expect(ISOLATED_WORKSPACE_WIPE).toContain('.antigravity');
    expect(row.egressHosts).toContain('daily-cloudcode-pa.googleapis.com');
    expect(row.egressHosts).toContain('cloudcode-pa.googleapis.com');
    expect(row.egressHosts).toContain('oauth2.googleapis.com');
    expect(row.egressHosts).toContain('www.googleapis.com');
    for (const h of row.egressHosts) {
      expect(h.startsWith('*')).toBe(false);
    }
  });

  it('workspace wipe includes planted .pi', () => {
    expect(ISOLATED_WORKSPACE_WIPE).toContain('.pi');
  });

  it('deepseek is isolatable with empty credFiles, no telemetry host, not Super-capable, and .dsh wiped', () => {
    expect(isolatedAgentAllowed('deepseek')).toBe(true);
    const row = ISOLATED_ADAPTERS.deepseek!;
    expect(row).toBeDefined();
    expect(row.credFiles).toEqual([]);
    expect(row.superCapable).toBe(false);
    expect(row.providerToolsOff).toBe(true);
    expect(superAgentAllowed('deepseek', { allowOtherAgents: true })).toBe(false);
    expect(row.egressHosts).toEqual(['api.deepseek.com', 'api.z.ai']);
    expect(row.egressHosts.some((h) => h.includes('telemetry') || h.includes('harness') || h.includes('platform.deepseek'))).toBe(false);
    expect(ISOLATED_WORKSPACE_WIPE).toContain('.dsh');
  });
});

describe('sanitiseIsolation', () => {
  it('defaults are both switches off and no rules', () => {
    expect(ISOLATION_DEFAULTS.network).toEqual({ public: false, private: false, localRules: [] });
    expect(ISOLATION_DEFAULTS.masks).toEqual([]);
    const got = sanitiseIsolation({});
    expect(got.ok).toBe(true);
    if (got.ok) expect(got.value.network).toEqual(ISOLATION_DEFAULTS.network);
  });

  it('33 rules is too_many_rules', () => {
    const localRules = Array.from({ length: 33 }, (_, i) => ({
      dest: `10.0.${Math.floor(i / 256)}.${i % 256}`,
      ports: '80',
    }));
    const got = sanitiseIsolation({
      network: { public: false, private: true, localRules },
      masks: [],
    });
    expect(got).toEqual({ ok: false, error: 'too_many_rules' });
  });

  it('private true with no rules is local_needs_rule', () => {
    const got = sanitiseIsolation({
      network: { public: false, private: true, localRules: [] },
      masks: [],
    });
    expect(got).toEqual({ ok: false, error: 'local_needs_rule' });
  });

  it('ports 0, 70000, and 90-80 are rule_bad_ports', () => {
    for (const ports of ['0', '70000', '90-80']) {
      const got = sanitiseIsolation({
        network: { public: false, private: true, localRules: [{ dest: '192.168.1.0/24', ports }] },
        masks: [],
      });
      expect(got, ports).toMatchObject({ ok: false, error: 'rule_bad_ports' });
    }
    expect(parsePorts('0')).toBeNull();
    expect(parsePorts('70000')).toBeNull();
    expect(parsePorts('90-80')).toBeNull();
  });

  it('CIDR 8.0.0.0/8 is rule_blocked_dest', () => {
    const got = sanitiseIsolation({
      network: { public: false, private: true, localRules: [{ dest: '8.0.0.0/8', ports: '80' }] },
      masks: [],
    });
    expect(got).toMatchObject({ ok: false, error: 'rule_blocked_dest' });
  });

  it('IPv4-mapped hex dest ::ffff:c0a8:10b is rule_bad_dest (N-D)', () => {
    const got = sanitiseIsolation({
      network: {
        public: false,
        private: true,
        localRules: [{ dest: '::ffff:c0a8:10b', ports: '*' }],
      },
      masks: [],
    });
    expect(got).toMatchObject({ ok: false, error: 'rule_bad_dest' });
  });

  it('duplicate dest+ports rules merge to one', () => {
    const got = sanitiseIsolation({
      network: {
        public: false,
        private: true,
        localRules: [
          { dest: 'NAS.LAN', ports: '80,443', label: 'a' },
          { dest: 'nas.lan', ports: '443,80', label: 'b' },
        ],
      },
      masks: [],
    });
    expect(got.ok).toBe(true);
    if (!got.ok) return;
    expect(got.value.network.localRules).toHaveLength(1);
    expect(got.value.network.localRules[0]?.dest).toBe('nas.lan');
  });

  it('defaults enabled=true, idleResetMinutes=60, omits compactAtTokens; clamps idleResetMinutes 0..1440', () => {
    expect(ISOLATION_DEFAULTS.enabled).toBe(true);
    expect(ISOLATION_DEFAULTS.idleResetMinutes).toBe(60);
    expect(ISOLATION_DEFAULTS.compactAtTokens).toBeUndefined();

    const empty = sanitiseIsolation({});
    expect(empty.ok).toBe(true);
    if (empty.ok) {
      expect(empty.value.enabled).toBe(true);
      expect(empty.value.idleResetMinutes).toBe(60);
      expect(empty.value.compactAtTokens).toBeUndefined();
    }

    const custom = sanitiseIsolation({ enabled: false, idleResetMinutes: 0, compactAtTokens: 50_000 });
    expect(custom.ok).toBe(true);
    if (custom.ok) {
      expect(custom.value.enabled).toBe(false);
      expect(custom.value.idleResetMinutes).toBe(0);
      expect(custom.value.compactAtTokens).toBe(50_000);
    }

    const clampedLow = sanitiseIsolation({ idleResetMinutes: -5 });
    expect(clampedLow.ok && clampedLow.value.idleResetMinutes).toBe(0);

    const clampedHigh = sanitiseIsolation({ idleResetMinutes: 9999 });
    expect(clampedHigh.ok && clampedHigh.value.idleResetMinutes).toBe(1440);

    const invalid = sanitiseIsolation({ idleResetMinutes: Number.NaN, compactAtTokens: null });
    expect(invalid.ok).toBe(true);
    if (invalid.ok) {
      expect(invalid.value.idleResetMinutes).toBe(60);
      expect(invalid.value.compactAtTokens).toBeUndefined();
    }
  });
});

describe('allowed sites', () => {
  const save = (allowHosts: unknown[]) => sanitiseIsolation({ network: { allowHosts } });

  it('keeps lowercased, de-duplicated site names and omits an empty list', () => {
    const r = save(['OpenRouter.ai ', 'openrouter.ai', 'api.mistral.ai']);
    expect(r.ok && r.value.network.allowHosts).toEqual(['openrouter.ai', 'api.mistral.ai']);
    const empty = save([]);
    expect(empty.ok && 'allowHosts' in empty.value.network).toBe(false);
  });

  it('rejects anything that is not a plain public-style site name', () => {
    for (const bad of ['https://a.com', 'a.com:443', 'a.com/v1', '*.a.com', '*', 'localhost', '10.0.0.1', '127.1', '::1', 'a.com.', 5]) {
      expect(save([bad]), String(bad)).toMatchObject({ ok: false, error: 'site_bad_host', index: 0 });
    }
  });

  it('caps the list', () => {
    expect(save(Array.from({ length: 33 }, (_, i) => `s${i}.example.com`))).toMatchObject({ error: 'too_many_sites' });
  });
});
