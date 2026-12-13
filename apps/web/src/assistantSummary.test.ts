import { describe, it, expect } from 'vitest';
import type { AssistantDto } from '@tierwyn/shared';
import { summariseReach } from './assistantSummary';

function makeAssistant(overrides: Partial<AssistantDto> = {}): AssistantDto {
  return {
    id: 'asst-1',
    name: 'Research',
    rootPath: '/tmp/asst-1',
    conversationId: 'conv-1',
    enabled: true,
    archived: false,
    isolation: {
      network: { public: false, private: false, localRules: [] },
      masks: [],
      enabled: true,
      idleResetMinutes: 60,
    },
    grants: [],
    conversationCount: 0,
    status: 'ready',
    ...overrides,
  };
}

describe('summariseReach', () => {
  it('summarises a default assistant with no network, no grants, no plugins', () => {
    const lines = summariseReach(makeAssistant(), undefined, 'Pi');
    expect(lines).toEqual([
      'Talk to Pi',
      'Read/write its own folder',
      'Nothing else',
    ]);
  });

  it('includes web plugin warning when profile grants firecrawl', () => {
    const lines = summariseReach(
      makeAssistant(),
      { plugins: ['firecrawl'] },
      'Pi',
    );
    expect(lines).toContain('Use firecrawl (⚠ reaches the web)');
    expect(lines).not.toContain('Nothing else');
  });

  it('includes public internet when network.public is true', () => {
    const lines = summariseReach(
      makeAssistant({
        isolation: {
          network: { public: true, private: false, localRules: [] },
          masks: [],
          enabled: true,
          idleResetMinutes: 60,
        },
      }),
      undefined,
      'Pi',
    );
    expect(lines).toContain('Browse the public internet (ports 80/443)');
    expect(lines).not.toContain('Nothing else');
  });

  it('includes read-only project grant', () => {
    const lines = summariseReach(
      makeAssistant({
        grants: [
          { id: 'g1', targetProjectId: 'p1', targetName: 'Notes', createdAt: 1 },
        ],
      }),
      undefined,
      'Pi',
    );
    expect(lines).toContain('Read Notes (read-only)');
    expect(lines).not.toContain('Nothing else');
  });

  it('includes local network rule count when local is enabled with rules', () => {
    const lines = summariseReach(
      makeAssistant({
        isolation: {
          network: {
            public: false,
            private: true,
            localRules: [{ dest: '192.168.1.50', ports: '8080', label: 'NAS' }],
          },
          masks: [],
          enabled: true,
          idleResetMinutes: 60,
        },
      }),
      undefined,
      'Pi',
    );
    expect(lines).toContain('Reach 1 local network rule');
    expect(lines).not.toContain('Nothing else');
  });
});
