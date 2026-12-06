import type { SuperExposureRow, SuperLevel } from '@tierwyn/shared';

export type ExposureBadge = 'none' | 'observe' | 'request' | 'blocked';

export function exposureBadge(row: SuperExposureRow): ExposureBadge {
  if (row.blocked === 'host_opt_in') return 'blocked';
  if (row.level === 'request') return 'request';
  if (row.level === 'observe') return 'observe';
  return 'none';
}

const BADGE_ORDER: Record<ExposureBadge, number> = {
  request: 0,
  observe: 1,
  blocked: 2,
  none: 3,
};

export function sortExposureRows(rows: SuperExposureRow[]): SuperExposureRow[] {
  return [...rows].sort((a, b) => {
    const ba = BADGE_ORDER[exposureBadge(a)];
    const bb = BADGE_ORDER[exposureBadge(b)];
    if (ba !== bb) return ba - bb;
    const ha = a.hostId === null ? 0 : 1;
    const hb = b.hostId === null ? 0 : 1;
    if (ha !== hb) return ha - hb;
    return a.projectName.localeCompare(b.projectName);
  });
}

export function nextLevel(current: SuperLevel | null): SuperLevel | null {
  if (current === null) return 'observe';
  if (current === 'observe') return 'request';
  return null;
}

/**
 * Returns true when no project has an active Super Agent grant
 * (all projects are either 'none' or 'blocked').
 */
export function hasZeroGrantedProjects(badges: Iterable<ExposureBadge>): boolean {
  for (const badge of badges) {
    if (badge !== 'none' && badge !== 'blocked') {
      return false;
    }
  }
  return true;
}
