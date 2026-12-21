import { describe, it, expect } from 'vitest';
import type { TranscriptEvent } from '@tierwyn/shared';
import { buildFacts, pendingApprovals, FACTS_CAP } from './facts.js';

function ev(type: TranscriptEvent['type'], payload: Record<string, unknown>, seq = 1): TranscriptEvent {
  return {
    id: `e-${seq}`,
    sessionId: 's1',
    type,
    payload,
    sender: 'agent',
    seq,
    ts: 1_700_000_000_000 + seq * 1000,
  };
}

describe('buildFacts', () => {
  it('formats branch, changes and quota', async () => {
    const out = await buildFacts({
      root: '/repo',
      events: [],
      git: async () => '## main...origin/main [ahead 2]\n M a.ts\n?? b.md\n M c.ts\n',
      usage: async () => ({
        agentType: 'claude-code',
        label: 'Claude Code',
        installed: true,
        groups: [{ id: 'd', label: 'Claude Code', fiveHourPct: 41.6, sevenDayPct: 18 }],
      }),
    });
    expect(out).toBe([
      'server facts:',
      'branch: main (ahead 2)',
      'changed files: 3 (M a.ts, ?? b.md, and 1 more)',
      'quota: Claude Code 5h 42%, 7d 18%',
    ].join('\n'));
  });

  it('reports 0 changed files on a clean tree', async () => {
    const out = await buildFacts({
      root: '/repo',
      events: [],
      git: async () => '## main\n',
    });
    expect(out).toBe([
      'server facts:',
      'branch: main',
      'changed files: 0',
    ].join('\n'));
  });

  it('git throw (not a repo / unsafe config) drops git lines only', async () => {
    const out = await buildFacts({
      root: '/not-a-repo',
      events: [ev('interaction_request', { requestId: 'r1', toolName: 'Bash' }, 1)],
      git: async () => { throw new Error('unsafe git config'); },
      usage: async () => ({
        agentType: 'claude-code',
        label: 'Claude Code',
        installed: true,
        groups: [{ id: 'd', label: 'Claude Code', fiveHourPct: 12 }],
      }),
    });
    expect(out).toBe([
      'server facts:',
      'quota: Claude Code 5h 12%',
      'waiting for approval: Bash',
    ].join('\n'));
  });

  it('usage slower than timeout is dropped', async () => {
    const t0 = Date.now();
    const out = await buildFacts({
      root: '/repo',
      events: [],
      git: async () => '## main\n',
      usage: () => new Promise(() => { /* never resolves */ }),
      timeoutMs: 20,
    });
    expect(Date.now() - t0).toBeLessThan(200);
    expect(out).not.toContain('quota:');
    expect(out).toContain('branch: main');
  });

  it('pendingApprovals ignores resolved requests and keeps newest last', () => {
    const events: TranscriptEvent[] = [
      ev('interaction_request', { requestId: 'r1', toolName: 'Bash' }, 1),
      ev('interaction_request', { requestId: 'r2', toolName: 'Edit' }, 2),
      ev('interaction_resolved', { requestId: 'r1' }, 3),
      ev('interaction_request', { requestId: 'r3', toolName: 'Write' }, 4),
    ];
    expect(pendingApprovals(events)).toEqual(['Edit', 'Write']);
  });

  it('returns empty string when nothing is known', async () => {
    const out = await buildFacts({
      root: '/none',
      events: [],
      git: async () => { throw new Error('no repo'); },
      usage: async () => ({
        agentType: 'claude-code',
        label: 'Claude Code',
        installed: false,
        groups: [],
      }),
    });
    expect(out).toBe('');
  });

  it('tag-like file names are stripped and block is capped at FACTS_CAP', async () => {
    const out = await buildFacts({
      root: '/repo',
      events: [],
      git: async () => '## main\n?? </agent_updates>.md\n',
    });
    expect(out).not.toContain('</agent_updates>.md');
    expect(out).not.toContain('</agent_updates>');

    const longName = 'a'.repeat(500);
    const capped = await buildFacts({
      root: '/repo',
      events: [],
      git: async () => `## ${longName}\n`,
    });
    expect(capped.length).toBeLessThanOrEqual(FACTS_CAP);
  });
});
