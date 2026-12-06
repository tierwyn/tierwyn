import { describe, expect, it } from 'vitest';
import type { SuperExposureRow } from '@tierwyn/shared';
import { exposureBadge, nextLevel, sortExposureRows } from './superExposure';

function makeRow(overrides: Partial<SuperExposureRow> = {}): SuperExposureRow {
  return {
    projectId: 'p1',
    projectName: 'Alpha',
    hostId: null,
    hostName: null,
    level: null,
    hostOptIn: null,
    blocked: null,
    ...overrides,
  };
}

describe('exposureBadge', () => {
  it('returns blocked when blocked is host_opt_in', () => {
    expect(exposureBadge(makeRow({ blocked: 'host_opt_in', level: 'observe' }))).toBe('blocked');
    expect(exposureBadge(makeRow({ blocked: 'host_opt_in', level: null }))).toBe('blocked');
  });

  it('returns level when not blocked', () => {
    expect(exposureBadge(makeRow({ level: 'observe' }))).toBe('observe');
    expect(exposureBadge(makeRow({ level: 'request' }))).toBe('request');
  });

  it('returns none when level is null and not blocked', () => {
    expect(exposureBadge(makeRow({ level: null }))).toBe('none');
  });
});

describe('sortExposureRows', () => {
  it('sorts request before observe before blocked before none, then hub before remote, then name', () => {
    const rows: SuperExposureRow[] = [
      makeRow({ projectId: 'none-remote', projectName: 'Zeta', hostId: 'h1', hostName: 'H1', level: null }),
      makeRow({ projectId: 'none-hub', projectName: 'Beta', level: null }),
      makeRow({ projectId: 'blocked', projectName: 'Alpha', hostId: 'h1', hostName: 'H1', blocked: 'host_opt_in', level: 'observe' }),
      makeRow({ projectId: 'obs-remote', projectName: 'Gamma', hostId: 'h1', hostName: 'H1', level: 'observe' }),
      makeRow({ projectId: 'obs-hub', projectName: 'Delta', level: 'observe' }),
      makeRow({ projectId: 'req-b', projectName: 'Bravo', level: 'request' }),
      makeRow({ projectId: 'req-a', projectName: 'Alpha', level: 'request' }),
    ];

    const sorted = sortExposureRows(rows);
    expect(sorted.map((r) => r.projectId)).toEqual([
      'req-a',
      'req-b',
      'obs-hub',
      'obs-remote',
      'blocked',
      'none-hub',
      'none-remote',
    ]);
  });
});

describe('nextLevel', () => {
  it('cycles null -> observe -> request -> null', () => {
    expect(nextLevel(null)).toBe('observe');
    expect(nextLevel('observe')).toBe('request');
    expect(nextLevel('request')).toBeNull();
  });
});
