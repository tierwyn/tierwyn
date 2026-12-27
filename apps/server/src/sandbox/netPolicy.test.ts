import { describe, expect, it } from 'vitest';
import {
  classifyIp,
  decide,
  hubOwnAddresses,
  refuseBeforeLookup,
  validateRulesAgainstHost,
  type BridgeEgress,
} from './netPolicy.js';

const hubAddrs = new Set(['192.168.1.10', 'fd12::10', '127.0.0.1', '::1']);

const localNas: BridgeEgress = {
  network: { public: false, private: true, localRules: [{ dest: 'nas.lan', ports: '5000' }] },
  modelHosts: [],
};

describe('classifyIp', () => {
  it('loopback, metadata, multicast, and hub IPs are blocked', () => {
    for (const ip of ['127.0.0.1', '::1', '169.254.169.254', 'fd00:ec2::254', '100.100.100.200', '224.0.0.1', '192.168.1.10']) {
      expect(classifyIp(ip, hubAddrs), ip).toBe('blocked');
    }
  });

  it('RFC1918, CGNAT, and ULA are private', () => {
    for (const ip of ['192.168.1.20', '10.0.0.5', '100.64.1.1', 'fd12::20']) {
      expect(classifyIp(ip, hubAddrs), ip).toBe('private');
    }
  });

  it('a public unicast is public', () => {
    expect(classifyIp('1.1.1.1', hubAddrs)).toBe('public');
  });

  it('mapped, hex-mapped, expanded, compressed, and NAT64 hub spellings are blocked (C-1)', () => {
    for (const ip of [
      '::ffff:192.168.1.10',
      '::ffff:c0a8:10a',
      'FD12:0:0:0:0:0:0:10',
      'fd12:0::10',
      '64:ff9b::c0a8:10a',
    ]) {
      expect(classifyIp(ip, hubAddrs), ip).toBe('blocked');
    }
  });
});

describe('decide { network }', () => {
  it('hostname rule allows the private IP and falls through when DNS returns public (Review Focus 1)', () => {
    expect(decide('nas.lan', 5000, '192.168.1.12', localNas, hubAddrs)).toEqual({
      allow: true,
      ip: '192.168.1.12',
      rule: 0,
    });
    expect(decide('nas.lan', 5000, '8.8.8.8', localNas, hubAddrs)).toEqual({
      allow: false,
      reason: 'public_off',
    });
    expect(decide('nas.lan', 22, '192.168.1.12', localNas, hubAddrs)).toEqual({
      allow: false,
      reason: 'no_local_rule',
    });
  });

  it('hub LAN address stays blocked even with dest private (Review Focus 2)', () => {
    const egress: BridgeEgress = {
      network: { public: false, private: true, localRules: [{ dest: 'private', ports: '*' }] },
      modelHosts: [],
    };
    expect(decide('x', 4173, '192.168.1.10', egress, hubAddrs)).toEqual({
      allow: false,
      reason: 'blocked_class',
    });
    for (const ip of ['::ffff:192.168.1.10', '::ffff:c0a8:10a', 'FD12:0:0:0:0:0:0:10', 'fd12:0::10', '64:ff9b::c0a8:10a']) {
      expect(decide('x', 4173, ip, egress, hubAddrs), ip).toEqual({
        allow: false,
        reason: 'blocked_class',
      });
    }
  });

  it('allowed mapped private IP is returned in canonical dotted form', () => {
    const egress: BridgeEgress = {
      network: { public: false, private: true, localRules: [{ dest: 'private', ports: '*' }] },
      modelHosts: [],
    };
    expect(decide('x', 80, '::ffff:192.168.1.20', egress, hubAddrs)).toEqual({
      allow: true,
      ip: '192.168.1.20',
      rule: 0,
    });
  });

  it('public switch allows 80/443 and rejects other ports', () => {
    const egress: BridgeEgress = {
      network: { public: true, private: false, localRules: [] },
      modelHosts: [],
    };
    expect(decide('example.com', 443, '93.184.216.34', egress, hubAddrs)).toEqual({
      allow: true,
      ip: '93.184.216.34',
    });
    expect(decide('example.com', 8443, '93.184.216.34', egress, hubAddrs)).toEqual({
      allow: false,
      reason: 'public_port',
    });
  });

  it('CIDR port range and *.lan wildcard match private IPs only', () => {
    const egress: BridgeEgress = {
      network: {
        public: false,
        private: true,
        localRules: [
          { dest: '192.168.1.0/24', ports: '8000-8100' },
          { dest: '*.lan', ports: '80' },
        ],
      },
      modelHosts: [],
    };
    expect(decide('x', 8050, '192.168.1.40', egress, hubAddrs)).toMatchObject({ allow: true, ip: '192.168.1.40' });
    expect(decide('x', 8101, '192.168.1.40', egress, hubAddrs)).toEqual({ allow: false, reason: 'no_local_rule' });
    expect(decide('a.b.lan', 80, '10.0.0.5', egress, hubAddrs)).toMatchObject({ allow: true, ip: '10.0.0.5' });
    expect(decide('a.b.lan', 80, '1.1.1.1', egress, hubAddrs)).toEqual({ allow: false, reason: 'public_off' });
  });
});

describe('decide { hosts } Super branch', () => {
  const egress: BridgeEgress = { hosts: ['api.anthropic.com'] };

  it('allows 443 to a listed host with a public IP', () => {
    expect(decide('api.anthropic.com', 443, '1.2.3.4', egress, hubAddrs)).toEqual({
      allow: true,
      ip: '1.2.3.4',
    });
  });

  it('denies port 80 and unlisted hosts', () => {
    expect(decide('api.anthropic.com', 80, '1.2.3.4', egress, hubAddrs)).toEqual({
      allow: false,
      reason: 'public_port',
    });
    expect(decide('evil.example', 443, '1.2.3.4', egress, hubAddrs)).toEqual({
      allow: false,
      reason: 'not_model_host',
    });
  });
});

describe('validateRulesAgainstHost', () => {
  it('rejects loopback, hub, and public literal dests as rule_blocked_dest', () => {
    expect(validateRulesAgainstHost([{ dest: '127.0.0.1', ports: '80' }], hubAddrs)).toEqual({
      ok: false,
      index: 0,
      error: 'rule_blocked_dest',
    });
    expect(validateRulesAgainstHost([{ dest: '192.168.1.10', ports: '80' }], hubAddrs)).toEqual({
      ok: false,
      index: 0,
      error: 'rule_blocked_dest',
    });
    expect(validateRulesAgainstHost([{ dest: '8.8.8.8', ports: '80' }], hubAddrs)).toEqual({
      ok: false,
      index: 0,
      error: 'rule_blocked_dest',
    });
  });

  it('rejects a /32 or /128 that equals a hub address and accepts a broader subnet CIDR (I-2)', () => {
    expect(validateRulesAgainstHost([{ dest: '192.168.1.10/32', ports: '80' }], hubAddrs)).toEqual({
      ok: false,
      index: 0,
      error: 'rule_blocked_dest',
    });
    expect(validateRulesAgainstHost([{ dest: 'fd12::10/128', ports: '80' }], hubAddrs)).toEqual({
      ok: false,
      index: 0,
      error: 'rule_blocked_dest',
    });
    expect(validateRulesAgainstHost([{ dest: '192.168.1.0/24', ports: '80' }], hubAddrs)).toEqual({ ok: true });
    expect(validateRulesAgainstHost([{ dest: 'fd12::/64', ports: '80' }], hubAddrs)).toEqual({ ok: true });
  });
});

describe('hubOwnAddresses', () => {
  it('stores canonical compressed IPv6 and strips the zone', () => {
    const addrs = hubOwnAddresses({
      eth0: [
        {
          address: 'FD12:0:0:0:0:0:0:10',
          netmask: 'ffff:ffff:ffff:ffff::',
          family: 'IPv6',
          mac: '00:00:00:00:00:00',
          internal: false,
          cidr: 'FD12:0:0:0:0:0:0:10/64',
          scopeid: 0,
        },
        {
          address: 'fe80::1%eth0',
          netmask: 'ffff:ffff:ffff:ffff::',
          family: 'IPv6',
          mac: '00:00:00:00:00:00',
          internal: false,
          cidr: 'fe80::1/64',
          scopeid: 2,
        },
      ],
    });
    expect(addrs.has('fd12::10')).toBe(true);
    expect(addrs.has('fe80::1')).toBe(true);
    expect(addrs.has('FD12:0:0:0:0:0:0:10')).toBe(false);
  });
});

describe('refuseBeforeLookup', () => {
  const egress = (network: object, modelHosts: string[] = []) =>
    ({ network: { public: false, private: false, localRules: [], ...network }, modelHosts });

  it('never resolves a name that nothing could allow', () => {
    expect(refuseBeforeLookup('secret.attacker.test', { hosts: ['api.a.com'] })).toBe('not_model_host');
    expect(refuseBeforeLookup('secret.attacker.test', egress({}, ['api.a.com']))).toBe('public_off');
    expect(refuseBeforeLookup('secret.attacker.test', egress({ private: true, localRules: [{ dest: '*.lan', ports: '80' }] }))).toBe('no_local_rule');
  });

  it('with address rules, looks up only local names and names listed as a name rule', () => {
    const range = { dest: 'private', ports: '80' };
    for (const name of ['secret.attacker.test', 'x.lan.attacker.test', 'evil.', 'home.example.com']) {
      expect(refuseBeforeLookup(name, egress({ private: true, localRules: [range] })), name).toBe('no_local_rule');
    }
    const named = egress({ private: true, localRules: [range, { dest: '*.home.example.com', ports: '80' }] });
    expect(refuseBeforeLookup('nas.home.example.com', named)).toBeNull();
  });

  it('resolves names that could be allowed, and passes IP literals to decide()', () => {
    expect(refuseBeforeLookup('API.a.com', egress({}, ['api.a.com']))).toBeNull();
    expect(refuseBeforeLookup('x.test', egress({ public: true }))).toBeNull();
    expect(refuseBeforeLookup('nas.lan', egress({ private: true, localRules: [{ dest: '*.lan', ports: '80' }] }))).toBeNull();
    const range = egress({ private: true, localRules: [{ dest: '192.168.1.0/24', ports: '80' }] });
    for (const name of ['nas', 'nas.home', 'nas.lan', 'ha.home.arpa', 'git.internal']) {
      expect(refuseBeforeLookup(name, range), name).toBeNull();
    }
    expect(refuseBeforeLookup('10.0.0.1', egress({}))).toBeNull();
  });
});

