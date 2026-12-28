import { describe, expect, it } from 'vitest';
import { devServerHost } from './devHost.js';

describe('devServerHost', () => {
  it('stays on loopback when auth is disabled', () => {
    expect(devServerHost({ AUTH_DISABLED: 'true' })).toBe('127.0.0.1');
  });
  it('serves the network when auth is on, or with the explicit override', () => {
    expect(devServerHost({})).toBe('0.0.0.0');
    expect(devServerHost({ AUTH_DISABLED: 'true', TIERWYN_ALLOW_AUTH_DISABLED_NONLOCAL: '1' })).toBe('0.0.0.0');
  });
});
