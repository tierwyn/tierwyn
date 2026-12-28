import {
  DISMISSABLE_NEEDS_YOU_KINDS,
  NEEDS_YOU_ORDER,
  type NeedsYouItem,
  type NeedsYouKind,
} from '@tierwyn/shared';

export const NEEDS_YOU_HEADINGS: Record<NeedsYouKind, string> = {
  pending_card: 'Approval cards',
  paused_plan: 'Paused plans',
  spawn_approval: 'Spawn approvals',
  waiting_interaction: 'Agents waiting on you',
  stuck_request: 'Stuck requests',
  errored_session: 'Stopped chats',
  failed_handoff: 'Failed handoffs',
  errored_child: 'Errored delegates',
  failed_timer: 'Failed timers',
  failed_schedule: 'Failed schedules',
  settled_while_disabled: 'Results while disabled',
  stale_task: 'Stale tasks',
};

export interface NeedsYouSection {
  key: string;
  name: string;
  superId: string | null;
  items: NeedsYouItem[];
}

export function needsYouLabel(n: number): string | null {
  if (n <= 0) return null;
  return n === 1 ? '1 item needs you' : `${n} items need you`;
}

export function needsYouBadgeCount(n: number): string | null {
  if (n <= 0) return null;
  return n > 99 ? '99+' : String(n);
}

export function isNeedsYouDismissable(kind: NeedsYouKind): boolean {
  return (DISMISSABLE_NEEDS_YOU_KINDS as readonly NeedsYouKind[]).includes(kind);
}

export function groupNeedsYou(
  items: NeedsYouItem[],
): { kind: NeedsYouKind; heading: string; items: NeedsYouItem[] }[] {
  const byKind = new Map<NeedsYouKind, NeedsYouItem[]>();
  for (const item of items) {
    const list = byKind.get(item.kind);
    if (list) {
      list.push(item);
    } else {
      byKind.set(item.kind, [item]);
    }
  }

  const groups: { kind: NeedsYouKind; heading: string; items: NeedsYouItem[] }[] = [];
  for (const kind of NEEDS_YOU_ORDER) {
    const groupItems = byKind.get(kind);
    if (groupItems && groupItems.length > 0) {
      groups.push({
        kind,
        heading: NEEDS_YOU_HEADINGS[kind],
        items: groupItems,
      });
    }
  }
  return groups;
}

/** Coordinators first, then projects; each by its most urgent kind, then name. */
export function needsYouSections(items: NeedsYouItem[]): NeedsYouSection[] {
  const map = new Map<string, NeedsYouSection>();
  for (const item of items) {
    const isSuper = item.superId !== null;
    const key = isSuper ? `super:${item.superId}` : `project:${item.projectId ?? 'other'}`;
    const existing = map.get(key);
    if (existing) {
      existing.items.push(item);
    } else {
      map.set(key, {
        key,
        name: isSuper
          ? (item.superName ?? item.projectName ?? 'Coordinator')
          : (item.projectName ?? 'Other'),
        superId: item.superId,
        items: [item],
      });
    }
  }

  const urgency = (sec: NeedsYouSection): number => {
    let min: number = NEEDS_YOU_ORDER.length;
    for (const item of sec.items) {
      const idx = NEEDS_YOU_ORDER.indexOf(item.kind);
      if (idx !== -1 && idx < min) min = idx;
    }
    return min;
  };

  return [...map.values()].sort((a, b) => {
    const aSuper = a.superId !== null ? 0 : 1;
    const bSuper = b.superId !== null ? 0 : 1;
    if (aSuper !== bSuper) return aSuper - bSuper;
    const u = urgency(a) - urgency(b);
    if (u !== 0) return u;
    return a.name.localeCompare(b.name);
  });
}
