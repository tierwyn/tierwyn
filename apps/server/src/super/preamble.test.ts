import { describe, it, expect } from 'vitest';
import { SUPER_SETTINGS_DEFAULTS } from '@tierwyn/shared';
import { buildSuperPreamble, buildSuperStub } from './preamble.js';

const granted = [
  { id: 'p-hub', name: 'HubApp', level: 'observe' as const, remote: false },
  { id: 'p-box', name: 'RemoteBox', level: 'request' as const, remote: true },
];

describe('buildSuperPreamble', () => {
  const text = buildSuperPreamble({
    superName: 'Atlas',
    conversationId: 'c1',
    token: 'tok-1',
    port: 8788,
    granted,
    settings: SUPER_SETTINGS_DEFAULTS,
    context: '--- STATE.md ---\nStanding note\n--- END STATE.md ---',
  });

  it('adds an Operator rules block only when rules are set', () => {
    const base = { superName: 'Atlas', conversationId: 'c1', token: 't', port: 1, granted, context: '' };
    const withRules = buildSuperPreamble({ ...base, settings: { ...SUPER_SETTINGS_DEFAULTS, rules: 'Always ask first.' } });
    expect(withRules).toContain('## Operator rules');
    expect(withRules).toContain('### Coordinator\nAlways ask first.');
    expect(text).not.toContain('## Operator rules');
    expect(text).toContain('No operator rules are set');
    expect(buildSuperStub({ token: 't', port: 1, grantFp: 'f', rules: 'x' })).toContain('Operator rules given earlier still apply.');
  });

  it('identifies the Coordinator and lists granted projects', () => {
    expect(text).toContain('Coordinator');
    expect(text).toContain('Atlas');
    expect(text).toContain('HubApp');
    expect(text).toContain('RemoteBox');
  });

  it('embeds the server-built context block and durable state rules', () => {
    expect(text).toContain('Standing note');
    expect(text).toContain('Durable state: your workspace is your memory');
    expect(text).toContain('rewrite STATE.md');
    expect(text).toContain('GET /agent/super/memories');
  });

  it('does not teach spawn or memory save', () => {
    expect(text).not.toContain('/spawn');
    expect(text).not.toContain('/agent/memory');
  });

  it('explains atlas.profiles, permissionCapable, profile names, LATEST intent, and help/super', () => {
    expect(text).toContain('atlas.profiles');
    expect(text).toContain('permissionCapable: false');
    expect(text).toContain('does NOT block filing a work-request card');
    expect(text).toContain('"profile"');
    expect(text).toContain('best-guess');
    expect(text).not.toContain('ambiguous_profile');
    expect(text).toContain('/agent/help/super');
    expect(text).toContain('LATEST');
    expect(text).toContain('"1"');
    expect(text).toContain('requests:');
    expect(text).toContain('targetConversationId');
    expect(text).not.toContain('Oversee, do not act');
  });

  it('lists the Super API and UNTRUSTED rule', () => {
    expect(text).toContain('/agent/super/atlas');
    expect(text).toContain('/agent/super/self/tail?n=&offset=');
    expect(text).toContain('offset counts merged messages back from newest');
    expect(text).toContain('/agent/super/self/search?q=');
    expect(text).toContain('after an idle period');
    expect(text).not.toContain('after an idle hour');
    expect(text).toContain('check self/tail or self/search');
    expect(text).toContain('/agent/super/cards');
    expect(text).toContain('/agent/usage');
    expect(text).toContain('UNTRUSTED');
  });

  it('notes whether auto-approve is off (approval card required) or ON', () => {
    expect(text).toContain('Auto-approve: off (approval card required)');
    const autoText = buildSuperPreamble({
      superName: 'Atlas',
      conversationId: 'c1',
      token: 'tok-1',
      port: 8788,
      granted,
      settings: { ...SUPER_SETTINGS_DEFAULTS, autoApproveWorkRequests: true },
      context: '',
    });
    expect(autoText).toContain('Auto-approve: ON');
    expect(autoText).toContain('dispatched immediately');
  });
});

describe('buildSuperStub', () => {
  it('carries the token and grant fingerprint', () => {
    const stub = buildSuperStub({ token: 'tok-2', port: 8788, grantFp: 'abc123' });
    expect(stub).toContain('tok-2');
    expect(stub).toContain('8788');
    expect(stub).toContain('abc123');
  });

  it('points at /agent/help/super', () => {
    const stub = buildSuperStub({ token: 'tok-2', port: 8788, grantFp: 'abc123' });
    expect(stub).toContain('/agent/help/super');
  });
});
