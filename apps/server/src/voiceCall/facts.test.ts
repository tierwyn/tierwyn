import { describe, it, expect } from 'vitest';
import type { AgentUsageAgentView, TranscriptEvent } from '@tierwyn/shared';
import {
  buildFacts,
  pendingApprovals,
  FACTS_CAP,
  USAGE_CACHE_TTL_MS,
  kickUsageFetch,
  type UsageCache,
} from './facts.js';

const quotaView = (pct: number): AgentUsageAgentView => ({
  agentType: 'claude-code',
  label: 'Claude Code',
  installed: true,
  groups: [{ id: 'd', label: 'Claude Code', fiveHourPct: pct }],
});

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

  it('uses a supplied usageView immediately and does not call usage', async () => {
    let called = 0;
    const out = await buildFacts({
      root: '/repo',
      events: [],
      git: async () => '## main\n',
      usageView: quotaView(30),
      usage: async () => {
        called += 1;
        return quotaView(99);
      },
    });
    expect(called).toBe(0);
    expect(out).toContain('quota: Claude Code 5h 30%');
  });
});

describe('kickUsageFetch', () => {
  it('does not start a second fetch while one is in flight', async () => {
    const cache: UsageCache = {};
    let n = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const fetch = async () => {
      n += 1;
      await gate;
      return quotaView(40);
    };
    kickUsageFetch(cache, fetch, () => 0);
    kickUsageFetch(cache, fetch, () => 0);
    expect(n).toBe(1);
    expect(cache.view).toBeUndefined();
    release();
    await cache.inFlight;
    expect(cache.view?.groups[0]?.fiveHourPct).toBe(40);
  });

  it('refreshes when the cache is older than the TTL', async () => {
    const cache: UsageCache = { view: quotaView(10), fetchedAt: 0 };
    let n = 0;
    kickUsageFetch(cache, async () => {
      n += 1;
      return quotaView(90);
    }, () => USAGE_CACHE_TTL_MS + 1);
    expect(n).toBe(1);
    await cache.inFlight;
    expect(cache.view?.groups[0]?.fiveHourPct).toBe(90);
  });

  it('leaves the cache intact when the fetch throws', async () => {
    const cache: UsageCache = { view: quotaView(30), fetchedAt: 0 };
    kickUsageFetch(cache, async () => {
      throw new Error('probe failed');
    }, () => USAGE_CACHE_TTL_MS + 1);
    await cache.inFlight;
    expect(cache.view?.groups[0]?.fiveHourPct).toBe(30);
  });
});
