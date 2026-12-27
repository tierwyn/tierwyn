import { describe, expect, it } from 'vitest';
import type { Project } from '@tierwyn/shared';
import { assistantRows, coordinatorSummary, needsDelegateConfirm, newCoordinatorRows } from './projectAccess.js';

const projects: Project[] = [
  { id: 'hub', name: 'Hub', rootPath: '/srv/a', createdAt: 1 },
  { id: 'rem', name: 'Remote', rootPath: '/srv/b', createdAt: 1, remoteHostId: 'h1' },
  { id: 'iso', name: 'Iso', rootPath: '/srv/c', createdAt: 1, kind: 'isolated' },
  { id: 'sys', name: 'Sys', rootPath: '', createdAt: 1, system: true },
];

describe('projectAccess', () => {
  it('shows remote projects to Assistants as unavailable, never delegable', () => {
    const rows = assistantRows(projects, new Set(['hub']));
    expect(rows.map((r) => [r.id, r.level, r.canDelegate, Boolean(r.disabledReason)])).toEqual([
      ['hub', 'observe', false, false],
      ['rem', null, false, true],
    ]);
  });

  it('blocks remote projects for a new Coordinator until the host opts in', () => {
    const row = (superAccess: boolean) =>
      newCoordinatorRows(projects, [{ id: 'h1', name: 'box', superAccess }], new Map())[1]!;
    expect(row(false).disabledReason).toBeTruthy();
    expect(row(true).disabledReason).toBeUndefined();
  });

  it('summarises Coordinator reach', () => {
    expect(coordinatorSummary(3, 2)).toBe('Reads 3 projects · can delegate to 2');
    expect(coordinatorSummary(1, 0)).toBe('Reads 1 project · can delegate to 0');
  });

  it('asks before delegation meets auto-approve', () => {
    expect(needsDelegateConfirm('request', 'observe', true)).toBe(true);
    expect(needsDelegateConfirm('request', 'request', true)).toBe(false);
    expect(needsDelegateConfirm('observe', null, true)).toBe(false);
    expect(needsDelegateConfirm('request', null, false)).toBe(false);
  });
});
