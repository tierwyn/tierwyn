import React from 'react';
import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { ISOLATION_DEFAULTS, type AssistantDto } from '@tierwyn/shared';
import { SandboxInfoBar } from './SandboxInfoBar.js';
import type { SandboxControlState } from '../sandboxControl.js';

const sandboxOnState: SandboxControlState = {
  label: 'Sandbox: on (project)',
  on: true,
  locked: false,
  onDisabledReason: null,
  inheritLabel: 'Inherit (project: on)',
  warning: false,
};

const sandboxOffState: SandboxControlState = {
  label: 'Sandbox: off (global)',
  on: false,
  locked: false,
  onDisabledReason: null,
  inheritLabel: 'Inherit (global: off)',
  warning: false,
};

const sampleAssistant: AssistantDto = {
  id: 'asst-1',
  name: 'Research Helper',
  rootPath: '/tmp/assistants/asst-1',
  conversationId: 'conv-1',
  enabled: true,
  archived: false,
  isolation: {
    ...ISOLATION_DEFAULTS,
    defaultProfileId: 'all',
    network: {
      ...ISOLATION_DEFAULTS.network,
      public: true,
      private: true,
    },
  },
  grants: [],
  conversationCount: 1,
  status: 'ready',
};

describe('SandboxInfoBar', () => {
  it('renders interactive button for Assistant that opens sandbox access modal', () => {
    const html = renderToStaticMarkup(
      <SandboxInfoBar
        isSuper={false}
        isIsolated
        sandboxState={sandboxOffState}
        activeAssistant={sampleAssistant}
        onOpenAccess={() => {}}
      />,
    );
    expect(html).toContain('<button');
    expect(html).toContain('sandbox-info-bar is-interactive');
    expect(html).toContain('Assistant Sandbox');
    expect(html).toContain('Internet + Local network');
    expect(html).toContain('all tools');
    expect(html).toContain('0 projects');
    expect(html).toContain('Access');
  });

  it('renders interactive button for Coordinator that opens sandbox permissions modal', () => {
    const html = renderToStaticMarkup(
      <SandboxInfoBar
        isSuper
        isIsolated={false}
        sandboxState={sandboxOffState}
        superReadCount={3}
        superDelegateCount={2}
        onOpenAccess={() => {}}
      />,
    );
    expect(html).toContain('<button');
    expect(html).toContain('sandbox-info-bar is-interactive');
    expect(html).toContain('Coordinator Sandbox');
    expect(html).toContain('Preset');
    expect(html).toContain('Isolated home');
    expect(html).toContain('Reads 3 projects · can delegate to 2');
    expect(html).toContain('Permissions');
  });

  it('renders interactive button for Project when sandbox is on that opens sandbox permissions modal', () => {
    const html = renderToStaticMarkup(
      <SandboxInfoBar
        isSuper={false}
        isIsolated={false}
        sandboxState={sandboxOnState}
        onOpenAccess={() => {}}
      />,
    );
    expect(html).toContain('<button');
    expect(html).toContain('sandbox-info-bar is-interactive');
    expect(html).toContain('Project Sandbox');
    expect(html).toContain('Preset');
    expect(html).toContain('Project dir &amp; caches');
    expect(html).toContain('Isolated home');
    expect(html).toContain('Host network');
    expect(html).toContain('Permissions');
  });

  it('labels a Custom project by its real rules', () => {
    const net = { public: false, private: false, localRules: [] };
    const bar = (sandboxCustom?: object) => renderToStaticMarkup(
      <SandboxInfoBar
        isSuper={false}
        isIsolated={false}
        sandboxState={sandboxOnState}
        project={{ sandbox: 'custom', sandboxCustom } as never}
      />,
    );
    const controlled = (n: object) => bar({ masks: [], networkMode: 'controlled', network: { ...net, ...n } });
    for (const [html, want] of [
      [controlled({}), 'Model provider only'],
      [controlled({ allowHosts: ['example.org'] }), '1 allowed site<'],
      [controlled({ allowHosts: ['a.org', 'b.org'], private: true }), '2 allowed sites + Local network'],
      [controlled({ public: true, allowHosts: ['a.org'] }), '>Internet<'],
      [bar(), 'Custom rules unreadable'],
    ] as const) {
      expect(html).toContain(want);
      expect(html).toContain('>Custom<');
      expect(html).not.toContain('Host network');
    }
    expect(bar({ masks: [], networkMode: 'host', network: net })).toContain('Host network');
  });

  it('renders nothing for Project when sandbox is off or unavailable', () => {
    expect(
      renderToStaticMarkup(
        <SandboxInfoBar
          isSuper={false}
          isIsolated={false}
          sandboxState={sandboxOffState}
        />,
      ),
    ).toBe('');
    expect(
      renderToStaticMarkup(
        <SandboxInfoBar
          isSuper={false}
          isIsolated={false}
          sandboxState={null}
        />,
      ),
    ).toBe('');
  });
});
