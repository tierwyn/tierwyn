import React from 'react';
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { SandboxAccessBody, type ConversationSandboxResponse } from './SandboxAccessModal.js';

const isolatedFixture: ConversationSandboxResponse = {
  resolved: { on: true, source: 'project', wanted: true },
  isolated: {
    files: [
      { mode: 'rw', label: 'its folder', path: '/data/isolated/asst-1' },
      { mode: 'ro', label: 'Notes', path: '/tmp/notes', maskedCount: 2 },
      { mode: 'hidden', label: 'everything else' },
    ],
    network: {
      modelHosts: ['api.anthropic.com', 'console.anthropic.com'],
      public: true,
      private: true,
      localRules: [{ dest: '192.168.1.50', ports: '80,443', label: 'NAS' }],
      alwaysBlocked: ['loopback', 'link-local', 'cloud metadata', 'this computer'],
    },
    tierwyn: {
      profileId: 'minimal',
      plugins: ['firecrawl'],
      webPlugins: ['firecrawl'],
      memory: true,
      delegation: null,
    },
    liveDiffers: false,
  },
};

const normalFixture: ConversationSandboxResponse = {
  resolved: { on: true, source: 'project', wanted: true },
  network: 'host',
};

describe('SandboxAccessBody (C-3)', () => {
  it('renders isolated files[], modelHosts as strings, and tierwyn tools', () => {
    const html = renderToStaticMarkup(
      <SandboxAccessBody data={isolatedFixture} isIsolated />,
    );
    expect(html).toContain('/data/isolated/asst-1');
    expect(html).toContain('Notes');
    expect(html).toContain('2 masked');
    expect(html).toContain('everything else');
    expect(html).toContain('api.anthropic.com');
    expect(html).toContain('NAS');
    expect(html).toContain('firecrawl');
    expect(html).toContain('minimal');
    expect(html).not.toContain('undefined');
  });

  it('renders resolved.on for normal chats, not resolved.enabled', () => {
    const html = renderToStaticMarkup(
      <SandboxAccessBody data={normalFixture} isIsolated={false} />,
    );
    expect(html).toContain('Sandbox: On');
    expect(html).toContain('unrestricted');
    expect(html).not.toContain('Sandbox: Off');
  });
});
