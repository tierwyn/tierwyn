import { describe, expect, it } from 'vitest';
import { formatNetworkTestResult, parseAssistantNetworkTarget } from './assistantNetwork.js';

describe('parseAssistantNetworkTarget', () => {
  it('parses http URL with explicit port', () => {
    expect(parseAssistantNetworkTarget('http://192.168.1.50:8080/health')).toEqual({
      host: '192.168.1.50',
      port: 8080,
    });
  });

  it('defaults https to 443 and http to 80', () => {
    expect(parseAssistantNetworkTarget('https://nas.lan/status')).toEqual({ host: 'nas.lan', port: 443 });
    expect(parseAssistantNetworkTarget('http://nas.lan')).toEqual({ host: 'nas.lan', port: 80 });
  });

  it('parses host:port without a scheme', () => {
    expect(parseAssistantNetworkTarget('10.0.0.5:3000')).toEqual({ host: '10.0.0.5', port: 3000 });
  });

  it('returns null when host or port is missing', () => {
    expect(parseAssistantNetworkTarget('')).toBeNull();
    expect(parseAssistantNetworkTarget('nas.lan')).toBeNull();
    expect(parseAssistantNetworkTarget('http://')).toBeNull();
  });
});

describe('formatNetworkTestResult', () => {
  it('formats allow with ip and optional rule', () => {
    expect(formatNetworkTestResult({ allow: true, ip: '192.168.1.50', rule: 'lan' }))
      .toBe('Allowed · 192.168.1.50 · lan');
    expect(formatNetworkTestResult({ allow: true, ip: '10.0.0.1' })).toBe('Allowed · 10.0.0.1');
  });

  it('formats deny with reason', () => {
    expect(formatNetworkTestResult({ allow: false, reason: 'always_blocked', ip: '127.0.0.1' }))
      .toBe('Blocked · always_blocked · 127.0.0.1');
    expect(formatNetworkTestResult({ allow: false, reason: 'dns' })).toBe('Blocked · dns');
  });
});
