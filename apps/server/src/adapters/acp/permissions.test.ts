import { describe, it, expect } from 'vitest';
import { formatAcpPermissionChoices, pickAcpAutoAllow } from './permissions.js';

describe('formatAcpPermissionChoices', () => {
  it('maps allow_session to "Allow for session" and applies pinned kind labels', () => {
    expect(formatAcpPermissionChoices([
      { optionId: 'o1', kind: 'allow_once' },
      { optionId: 'o2', kind: 'allow_session' },
      { optionId: 'o3', kind: 'allow_always' },
      { optionId: 'o4', kind: 'reject_once' },
      { optionId: 'o5', kind: 'reject_always' },
      { optionId: 'o6', kind: 'deny' },
      { optionId: 'o7', kind: 'custom_kind' },
      { optionId: 'o8' },
    ])).toEqual([
      { id: 'o1', label: 'Allow once' },
      { id: 'o2', label: 'Allow for session' },
      { id: 'o3', label: 'Allow always' },
      { id: 'o4', label: 'Deny' },
      { id: 'o5', label: 'Always deny' },
      { id: 'o6', label: 'Deny' },
      { id: 'o7', label: 'custom_kind' },
      { id: 'o8', label: 'o8' },
    ]);
  });

  it('preserves explicit name/label over kind', () => {
    expect(formatAcpPermissionChoices([
      { optionId: 'o1', kind: 'allow_session', name: 'Approve for this session' },
      { optionId: 'o2', kind: 'allow_once', label: 'Just this once' },
      { optionId: 'o3', kind: 'allow_once', name: 'From name', label: 'From label' },
    ])).toEqual([
      { id: 'o1', label: 'Approve for this session' },
      { id: 'o2', label: 'Just this once' },
      { id: 'o3', label: 'From name' },
    ]);
  });
});

describe('pickAcpAutoAllow', () => {
  it('prefers allow_once over allow_always and allow_session', () => {
    const picked = pickAcpAutoAllow([
      { optionId: 'always', kind: 'allow_always' },
      { optionId: 'session', kind: 'allow_session' },
      { optionId: 'once', kind: 'allow_once' },
      { optionId: 'deny', kind: 'reject_once' },
    ]);
    expect(picked?.optionId).toBe('once');
  });

  it('prefers allow_session over allow_always when allow_once is absent', () => {
    const picked = pickAcpAutoAllow([
      { optionId: 'always', kind: 'allow_always' },
      { optionId: 'session', kind: 'allow_session' },
      { optionId: 'deny', kind: 'reject_once' },
    ]);
    expect(picked?.optionId).toBe('session');
  });

  it('never picks allow_always, unknown kinds, or options[0]', () => {
    expect(pickAcpAutoAllow([
      { optionId: 'deny', kind: 'reject_once' },
      { optionId: 'always', kind: 'allow_always' },
    ])).toBeUndefined();

    expect(pickAcpAutoAllow([
      { optionId: 'first', kind: 'proceed' },
      { optionId: 'second', kind: 'reject_once' },
    ])).toBeUndefined();

    expect(pickAcpAutoAllow([
      { optionId: 'always', kind: 'allow_always' },
      { optionId: 'session', kind: 'allow_session' },
    ])?.optionId).toBe('session');

    expect(pickAcpAutoAllow([
      { optionId: 'nope', kind: 'disallow_x' },
    ])).toBeUndefined();

    expect(pickAcpAutoAllow([])).toBeUndefined();
  });

  it('picks allow_once by optionId when kind is missing (Kiro-shaped options)', () => {
    expect(pickAcpAutoAllow([{ optionId: 'allow-once' }])?.optionId).toBe('allow-once');
    expect(pickAcpAutoAllow([{ optionId: 'allow_once' }])?.optionId).toBe('allow_once');
    expect(pickAcpAutoAllow([{ optionId: 'allowonce' }])?.optionId).toBe('allowonce');
    expect(pickAcpAutoAllow([{ optionId: 'allow_always' }])).toBeUndefined();
    expect(pickAcpAutoAllow([{ optionId: 'proceed' }])).toBeUndefined();
  });
});
