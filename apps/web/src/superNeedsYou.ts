import { DISMISSABLE_NEEDS_YOU_KINDS, NEEDS_YOU_ORDER, type NeedsYouItem, type NeedsYouKind } from '@tierwyn/shared';

const NEEDS_YOU_HEADINGS: Record<NeedsYouKind, string> = {
  pending_card: 'Approval cards',
  paused_plan: 'Paused plans',
  stuck_request: 'Stuck requests',
  waiting_interaction: 'Agents waiting on you',
  errored_child: 'Errored children',
  stale_task: 'Stale tasks',
  settled_while_disabled: 'Results while disabled',
};

export function needsYouChipLabel(name: string, n: number): string | null {
  if (n <= 0) return null;
  return `${name} · ${n} needs you`;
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
