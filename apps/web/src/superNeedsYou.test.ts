import { describe, expect, it } from 'vitest';
import type { NeedsYouItem } from '@tierwyn/shared';
import { groupNeedsYou, needsYouBadgeCount, needsYouChipLabel } from './superNeedsYou.js';

describe('needsYouChipLabel', () => {
  it('returns null when count is 0', () => {
    expect(needsYouChipLabel('Super Agent', 0)).toBeNull();
  });

  it('returns formatted label when count > 0', () => {
    expect(needsYouChipLabel('Ops', 3)).toBe('Ops · 3 needs you');
  });
});

describe('needsYouBadgeCount', () => {
  it('returns null when count is 0 or negative', () => {
    expect(needsYouBadgeCount(0)).toBeNull();
    expect(needsYouBadgeCount(-2)).toBeNull();
  });

  it('returns stringified count up to 99', () => {
    expect(needsYouBadgeCount(1)).toBe('1');
    expect(needsYouBadgeCount(99)).toBe('99');
  });

  it('caps badge display at 99+', () => {
    expect(needsYouBadgeCount(100)).toBe('99+');
  });
});

describe('groupNeedsYou', () => {
  it('drops empty kinds and preserves NEEDS_YOU_ORDER', () => {
    const items: NeedsYouItem[] = [
      {
        kind: 'stale_task',
        refId: 't1',
        projectId: 'p1',
        conversationId: 'c1',
        title: 'Stale',
        since: 100,
      },
      {
        kind: 'pending_card',
        refId: 'card1',
        projectId: 'p1',
        conversationId: 'c2',
        title: 'Approve',
        since: 200,
      },
      {
        kind: 'errored_child',
        refId: 'e1',
        projectId: 'p1',
        conversationId: 'c3',
        title: 'Err',
        since: 300,
      },
    ];

    const groups = groupNeedsYou(items);
    expect(groups.map((g) => g.kind)).toEqual(['pending_card', 'errored_child', 'stale_task']);
    expect(groups.map((g) => g.heading)).toEqual([
      'Approval cards',
      'Errored children',
      'Stale tasks',
    ]);
    expect(groups[0].items).toHaveLength(1);
    expect(groups[0].items[0].refId).toBe('card1');
  });

  it('returns empty array for empty input', () => {
    expect(groupNeedsYou([])).toEqual([]);
  });
});
