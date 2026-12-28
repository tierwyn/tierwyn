import { describe, it, expect } from 'vitest';
import { DISMISSABLE_NEEDS_YOU_KINDS, NEEDS_YOU_ORDER, type NeedsYouItem } from '@tierwyn/shared';
import {
  groupNeedsYou,
  isNeedsYouDismissable,
  NEEDS_YOU_HEADINGS,
  needsYouBadgeCount,
  needsYouLabel,
  needsYouSections,
} from './needsYou.js';

function makeItem(over: Partial<NeedsYouItem> & Pick<NeedsYouItem, 'kind' | 'refId'>): NeedsYouItem {
  return {
    projectId: 'p1',
    projectName: 'Alpha',
    conversationId: 'c1',
    superId: null,
    superName: null,
    title: 'Item',
    since: 1000,
    action: 'Open',
    detail: null,
    ...over,
  };
}

describe('needsYou helpers', () => {
  it('labels 0, 1, and many items', () => {
    expect(needsYouLabel(0)).toBeNull();
    expect(needsYouLabel(-1)).toBeNull();
    expect(needsYouLabel(1)).toBe('1 item needs you');
    expect(needsYouLabel(4)).toBe('4 items need you');
  });

  it('formats badge counts with 99+ cap', () => {
    expect(needsYouBadgeCount(0)).toBeNull();
    expect(needsYouBadgeCount(7)).toBe('7');
    expect(needsYouBadgeCount(100)).toBe('99+');
  });

  it('provides a non-empty heading for every NeedsYouKind', () => {
    for (const kind of NEEDS_YOU_ORDER) {
      expect(NEEDS_YOU_HEADINGS[kind]).toBeTruthy();
    }
  });

  it('matches DISMISSABLE_NEEDS_YOU_KINDS', () => {
    for (const kind of NEEDS_YOU_ORDER) {
      expect(isNeedsYouDismissable(kind)).toBe(
        (DISMISSABLE_NEEDS_YOU_KINDS as readonly string[]).includes(kind),
      );
    }
  });

  it('groups items in NEEDS_YOU_ORDER', () => {
    const groups = groupNeedsYou([
      makeItem({ kind: 'stale_task', refId: 't1' }),
      makeItem({ kind: 'spawn_approval', refId: 'sp1' }),
      makeItem({ kind: 'errored_session', refId: 'e1' }),
    ]);
    expect(groups.map((g) => g.kind)).toEqual(['spawn_approval', 'errored_session', 'stale_task']);
  });

  it('sections Coordinators first, then projects, ordered by most urgent kind then name', () => {
    const sections = needsYouSections([
      makeItem({ kind: 'stale_task', refId: 't1', projectId: 'pA', projectName: 'Alpha' }),
      makeItem({ kind: 'waiting_interaction', refId: 'w1', projectId: 'pZ', projectName: 'Zeta' }),
      makeItem({ kind: 'waiting_interaction', refId: 'w2', projectId: 'pB', projectName: 'Beta' }),
      makeItem({ kind: 'stuck_request', refId: 'st1', projectId: 'pA', projectName: 'Alpha', superId: 's2', superName: 'Ops' }),
      makeItem({ kind: 'pending_card', refId: 'pc1', projectId: 'pA', projectName: 'Alpha', superId: 's1', superName: 'Main' }),
    ]);
    expect(sections.map((s) => `${s.superId ? 'S' : 'P'}:${s.name}`)).toEqual([
      'S:Main',
      'S:Ops',
      'P:Beta',
      'P:Zeta',
      'P:Alpha',
    ]);
  });
});
