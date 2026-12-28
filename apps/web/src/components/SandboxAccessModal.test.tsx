import React from 'react';
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Project } from '@tierwyn/shared';
import {
  SandboxAccessBody,
  SandboxProjectGrantsSection,
  type ConversationSandboxResponse,
} from './SandboxAccessModal.js';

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

  it('renders resolved.on and preset permissions breakdown for Project chats', () => {
    const projectFixture: ConversationSandboxResponse = {
      resolved: { on: true, source: 'project', wanted: true },
      paths: [
        { path: '/opt/shared-data', mode: 'ro', from: 'project', status: 'ok' },
        { path: '/etc/shadow', mode: 'ro', from: 'host', status: 'denied', reason: 'system deny' },
      ],
      network: 'host',
    };
    const html = renderToStaticMarkup(
      <SandboxAccessBody
        data={projectFixture}
        isIsolated={false}
        projectName="Alpha"
        projectRootPath="/srv/alpha"
      />,
    );
    expect(html).toContain('Sandbox: On');
    expect(html).toContain('Preset bubblewrap sandbox for project conversations.');
    expect(html).toContain('Project directory: Alpha (/srv/alpha)');
    expect(html).toContain('Isolated home (tmpfs) &amp; agent tool caches');
    expect(html).toContain('/opt/shared-data');
    expect(html).toContain('/etc/shadow');
    expect(html).toContain('system deny');
    expect(html).toContain('unrestricted');
    expect(html).not.toContain('Sandbox: Off');
  });

  it('renders Custom mode, masks, masked count, and tracked matches for Custom project chats', () => {
    const customFixture: ConversationSandboxResponse = {
      resolved: { on: true, source: 'project', wanted: true },
      paths: [],
      network: 'host',
      custom: {
        config: {
          networkMode: 'host',
          network: { public: false, private: false, localRules: [] },
          masks: ['.env', 'secrets/'],
        },
        maskedCount: 3,
        maskedFilesCount: 2,
        maskedDirsCount: 1,
        trackedMatches: ['prod.key'],
      },
    };
    const html = renderToStaticMarkup(
      <SandboxAccessBody
        data={customFixture}
        isIsolated={false}
        projectName="Vault"
        projectRootPath="/srv/vault"
      />,
    );
    expect(html).toContain('Sandbox: Custom (project)');
    expect(html).toContain('Custom bubblewrap sandbox for project conversations.');
    expect(html).toContain('>.env</code>');
    expect(html).toContain('>secrets/</code>');
    expect(html).toContain('3 masked');
    expect(html).toContain('Tracked git files matched: prod.key');
  });

  it('renders preset read-only permissions breakdown for Coordinator chats', () => {
    const html = renderToStaticMarkup(
      <SandboxAccessBody
        data={normalFixture}
        isIsolated={false}
        isSuper
        superExposure={[
          {
            projectId: 'p-1',
            projectName: 'Alpha',
            hostId: null,
            hostName: null,
            level: 'observe',
            hostOptIn: null,
            blocked: null,
          },
          {
            projectId: 'p-2',
            projectName: 'Beta',
            hostId: 'h-1',
            hostName: 'worker-1',
            level: 'request',
            hostOptIn: true,
            blocked: null,
          },
          {
            projectId: 'p-3',
            projectName: 'Unshared',
            hostId: null,
            hostName: null,
            level: null,
            hostOptIn: null,
            blocked: null,
          },
        ]}
        superMasks={['*.secret']}
      />,
    );
    expect(html).toContain('Preset bubblewrap sandbox (managed');
    expect(html).toContain('Isolated home &amp; scratch workspace');
    expect(html).toContain('Alpha');
    expect(html).toContain('Read');
    expect(html).toContain('Beta');
    expect(html).toContain('Read + delegate');
    expect(html).toContain('worker-1');
    expect(html).not.toContain('Unshared');
    expect(html).toContain('*.secret');
    expect(html).toContain('Isolated network namespace (bridge proxy only)');
    expect(html).toContain('never edits files itself');
  });
});

const sampleProjects: Project[] = [
  { id: 'p-hub-1', name: 'Alpha', rootPath: '/srv/alpha', createdAt: 1, kind: 'normal' },
  { id: 'p-hub-2', name: 'Beta', rootPath: '/srv/beta', createdAt: 2, kind: 'normal' },
  { id: 'p-iso', name: 'Secret Assistant', rootPath: '/data/isolated/1', createdAt: 3, kind: 'isolated' },
  { id: 'p-sys', name: 'Super System', rootPath: '', createdAt: 4, system: true },
  { id: 'p-rem', name: 'Remote App', rootPath: '/remote/app', createdAt: 5, remoteHostId: 'host-1' },
];

describe('SandboxProjectGrantsSection', () => {
  it('lists hub projects as Read/None and remote ones as unavailable', () => {
    const html = renderToStaticMarkup(
      <SandboxProjectGrantsSection
        projects={sampleProjects}
        grantedIds={new Set(['p-hub-1'])}
        onToggleGrant={() => {}}
        onRequestRevokeAll={() => {}}
      />,
    );
    expect(html).toContain('Project access');
    expect(html).toContain('Alpha');
    expect(html).toContain('Beta');
    expect(html).not.toContain('Read + delegate');
    expect(html).toContain('None');
    expect(html).toContain('exposure-level-observe');
    expect(html).toContain('exposure-level-none');
    expect(html).not.toContain('Secret Assistant');
    expect(html).not.toContain('Super System');
    expect(html).toContain('On another computer');
  });

  it('renders empty state and disables Revoke all when there are no grantable projects or grants', () => {
    const html = renderToStaticMarkup(
      <SandboxProjectGrantsSection
        projects={[sampleProjects[2]!, sampleProjects[3]!]}
        grantedIds={new Set()}
        onToggleGrant={() => {}}
        onRequestRevokeAll={() => {}}
      />,
    );
    expect(html).toContain('No hub projects available to grant.');
    expect(html).toMatch(/disabled=""[^>]*>Revoke all</);
  });

  it('renders loading and error states cleanly', () => {
    const loadingHtml = renderToStaticMarkup(
      <SandboxProjectGrantsSection
        projects={sampleProjects}
        grantedIds={new Set()}
        loading
        onToggleGrant={() => {}}
        onRequestRevokeAll={() => {}}
      />,
    );
    expect(loadingHtml).toContain('Loading project grants');

    const errorHtml = renderToStaticMarkup(
      <SandboxProjectGrantsSection
        projects={sampleProjects}
        grantedIds={new Set()}
        error="confirm_required"
        onToggleGrant={() => {}}
        onRequestRevokeAll={() => {}}
      />,
    );
    expect(errorHtml).toContain('confirm_required');
  });
});
