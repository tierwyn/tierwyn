import { describe, expect, it } from 'vitest';
import { pickSeedProfile } from './profileSeed.js';

const base = { userPicked: false, isRemote: false };

describe('pickSeedProfile', () => {
  it('returns null when the operator already picked', () => {
    expect(pickSeedProfile({ ...base, userPicked: true, draft: 'a', lastSession: 'b', fallback: 'c' })).toBeNull();
  });
  it('prefers draft > lastSession > fallback > blank', () => {
    expect(pickSeedProfile({ ...base, draft: 'a', lastSession: 'b', fallback: 'c' })).toBe('a');
    expect(pickSeedProfile({ ...base, lastSession: 'b', fallback: 'c' })).toBe('b');
    expect(pickSeedProfile({ ...base, fallback: 'c' })).toBe('c');
    expect(pickSeedProfile(base)).toBe('');
  });
  it('remote: lastSession, else grok-bot draft, else blank', () => {
    expect(pickSeedProfile({ ...base, isRemote: true, draft: 'grok-bot:x', lastSession: 'grok-bot:y' })).toBe('grok-bot:y');
    expect(pickSeedProfile({ ...base, isRemote: true, draft: 'grok-bot:x' })).toBe('grok-bot:x');
    expect(pickSeedProfile({ ...base, isRemote: true, draft: 'codex:z' })).toBe('');
  });
});
