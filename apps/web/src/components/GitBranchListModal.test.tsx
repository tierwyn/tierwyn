import React from 'react';
import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { GitBranchDeleteInspect, GitBranchRef, GitWorkingTreeRef, GitWorktreeRemoveInspect } from '@tierwyn/shared';
import { branchRows, BranchListTable } from './GitBranchListModal.js';
import { worktreeRows, WorktreeListTable } from './GitWorktreeListModal.js';

const html = (el: React.ReactElement) => renderToStaticMarkup(el);

/** The markup of each data row (`git-manage-row` without the header), in order. */
const rows = (markup: string) => markup.split('class="git-manage-row').slice(1).filter((r) => !r.startsWith(' git-manage-head'));

describe('git list modals row builders', () => {
  it('branchRows keeps locals only, current first, sorted, and carries sha + upstream', () => {
    const input: GitBranchRef[] = [
      { name: 'zeta', isRemote: false, isCurrent: false, shortSha: '2', upstream: 'origin/zeta' },
      { name: 'origin/main', isRemote: true, isCurrent: false, shortSha: '9' },
      { name: 'alpha', isRemote: false, isCurrent: false, shortSha: '1' },
      { name: 'main', isRemote: false, isCurrent: true, shortSha: '0' },
    ];
    const out = branchRows(input);
    expect(out.map((r) => r.name)).toEqual(['main', 'alpha', 'zeta']);
    expect(out[2]).toEqual({ name: 'zeta', isRemote: false, isCurrent: false, shortSha: '2', upstream: 'origin/zeta' });
    expect(out[1]).toEqual({ name: 'alpha', isRemote: false, isCurrent: false, shortSha: '1' });
  });

  it('worktreeRows drops nested repos and the project root', () => {
    const trees: GitWorkingTreeRef[] = [
      { cwd: '/r', label: 'Repo', branch: 'main', detached: false, headSha: '', source: 'project' },
      { cwd: '/r-wt', label: 'r-wt', branch: 'feat', detached: false, headSha: '', source: 'worktree' },
      { cwd: '/r/sub', label: 'sub', branch: 'main', detached: false, headSha: '', source: 'nested' },
      { cwd: '/r-pinned', label: 'Pinned chat', branch: 'dev', detached: true, headSha: '', source: 'conversation' },
    ];
    const out = worktreeRows(trees, '/r');
    expect(out.map((r) => r.cwd)).toEqual(['/r-pinned', '/r-wt']); // by label: 'Pinned chat' < 'r-wt'
    expect(out.find((r) => r.cwd === '/r-pinned')).toMatchObject({ detached: true, source: 'conversation', branch: 'dev' });
    // the root is dropped however it is spelled
    expect(worktreeRows(trees, '/r/').map((r) => r.cwd)).toEqual(['/r-pinned', '/r-wt']);
  });
});

describe('BranchListTable', () => {
  const branches: GitBranchRef[] = [
    { name: 'main', isRemote: false, isCurrent: true, shortSha: 'a1b2c3d' },
    { name: 'feat', isRemote: false, isCurrent: false, shortSha: 'd4e5f6a', upstream: 'origin/feat' },
    { name: 'gone', isRemote: false, isCurrent: false, shortSha: '0f0f0f0' },
    { name: 'wip', isRemote: false, isCurrent: false, shortSha: '1111111' },
    { name: 'stale', isRemote: false, isCurrent: false, shortSha: '2222222' },
    { name: 'master', isRemote: false, isCurrent: false, shortSha: 'a1b2c3d' },
  ];
  const ins = (o: Partial<GitBranchDeleteInspect>): GitBranchDeleteInspect => ({
    branch: '', isCurrent: false, isDefault: false, isMerged: true, mergedInto: 'main', checkedOutIn: null, ...o,
  });
  const render = (inspect: Record<string, unknown>) =>
    html(<BranchListTable rows={branchRows(branches)} inspect={inspect as never} onDelete={() => {}} />);

  it('renders one row per local branch with sha, upstream and a state badge', () => {
    const out = render({
      main: ins({ branch: 'main', isCurrent: true, isDefault: true }),
      feat: ins({ branch: 'feat', isMerged: false, mergedInto: null }),
      gone: ins({ branch: 'gone', mergedInto: 'main' }),
      stale: { error: 'working tree directory does not exist: /x' },
    });
    const r = rows(out);
    expect(r).toHaveLength(6);
    expect(r.map((x) => x.match(/data-branch="([^"]+)"/)?.[1])).toEqual(['main', 'feat', 'gone', 'master', 'stale', 'wip']);
    expect(r[1]).toContain('d4e5f6a');
    expect(r[1]).toContain('title="origin/feat"');
    expect(r[0]).toContain('current');
    expect(r[1]).toContain('unmerged');
    expect(r[2]).toContain('merged into main');
    expect(r[3]).toContain('—'); // no upstream; not-yet-inspected state is also —
    expect(r[4]).toContain('unavailable');
    expect(out).not.toContain('remote');
  });

  it('disables Delete for current / default / checked-out-elsewhere / unavailable; enables not-yet-inspected rows', () => {
    const out = render({
      main: ins({ branch: 'main', isCurrent: true, isDefault: true }),
      master: ins({ branch: 'master', isDefault: true }),
      feat: ins({ branch: 'feat', checkedOutIn: '/x/wt' }),
      gone: ins({ branch: 'gone' }),
      stale: { error: 'working tree directory does not exist: /x' },
    });
    const [main, feat, gone, master, stale, wip] = rows(out);
    expect(main).toContain('disabled=""');
    expect(main).toContain('title="&quot;main&quot; is checked out here"');
    expect(master).toContain('disabled=""');
    expect(master).toContain('title="main/master is protected"');
    expect(feat).toContain('disabled=""');
    expect(feat).toContain('title="checked out at /x/wt"');
    expect(gone).not.toContain('disabled');
    expect(gone).toContain('title="Delete gone"');
    expect(stale).toContain('disabled=""');
    expect(stale).toContain('title="unavailable"');
    // lazy inspect: no inspect yet → Delete is enabled (inspect runs on click)
    expect(wip).not.toContain('disabled');
    expect(wip).toContain('title="Delete wip"');
  });
});

describe('WorktreeListTable', () => {
  const trees: GitWorkingTreeRef[] = [
    { cwd: '/r', label: 'Repo', branch: 'main', detached: false, headSha: '', source: 'project' },
    { cwd: '/r-wt', label: 'r-wt', branch: 'feat', detached: false, headSha: '', source: 'worktree' },
    { cwd: '/r-det', label: 'r-det', branch: 'HEAD', detached: true, headSha: '', source: 'worktree' },
    { cwd: '/r-busy', label: 'r-busy', branch: 'dev', detached: false, headSha: '', source: 'worktree' },
  ];
  const ins = (o: Partial<GitWorktreeRemoveInspect>): GitWorktreeRemoveInspect => ({
    cwd: '', isMain: false, isLocked: false, lockReason: null, isDirty: false, branch: 'x', detached: false, liveAgents: [], nested: [], ...o,
  });
  const render = (inspect: Record<string, unknown>) =>
    html(<WorktreeListTable rows={worktreeRows(trees, '/r')} inspect={inspect as never} onRemove={() => {}} />);

  it('renders label, branch (HEAD when detached), shortened cwd and a state per row; the root has no row', () => {
    const out = render({
      '/r-wt': ins({ cwd: '/r-wt', branch: 'feat', isDirty: true }),
      '/r-busy': ins({ cwd: '/r-busy', branch: 'dev', liveAgents: [{ conversationId: 'c', title: 'T' }, { conversationId: 'd', title: 'U' }] }),
    });
    const r = rows(out);
    expect(r).toHaveLength(3);
    expect(out).not.toContain('data-cwd="/r"');
    expect(r.map((x) => x.match(/data-cwd="([^"]+)"/)?.[1])).toEqual(['/r-busy', '/r-det', '/r-wt']);
    expect(r[0]).toContain('>r-busy<');
    expect(r[0]).toContain('dev');
    expect(r[0]).toContain('2 agent(s)');
    expect(r[2]).toContain('dirty');
    expect(r[2]).toContain('title="/r-wt"');
    expect(r[1]).toContain('HEAD'); // detached
  });

  it('disables Remove for the main worktree, locked and live-agent rows; enables clean and dirty rows', () => {
    const out = render({
      '/r-wt': ins({ cwd: '/r-wt', branch: 'feat', isDirty: true }),
      '/r-det': ins({ cwd: '/r-det', branch: 'feat', isLocked: true, lockReason: 'hold' }),
      '/r-busy': ins({ cwd: '/r-busy', branch: 'dev', liveAgents: [{ conversationId: 'c', title: 'T' }] }),
    });
    const [busy, det, wt] = rows(out);
    expect(busy).toContain('disabled=""');
    expect(busy).toContain('title="1 agent(s) active"');
    expect(det).toContain('disabled=""');
    expect(det).toContain('title="locked: hold"');
    expect(wt).not.toContain('disabled');
    expect(wt).toContain('title="Remove /r-wt"');
    // a main worktree passed in by a stale caller is still refused
    const main = html(<WorktreeListTable rows={[{ cwd: '/r', label: 'Repo', branch: 'main', detached: false, source: 'project' }]} inspect={{ '/r': ins({ cwd: '/r', isMain: true }) }} onRemove={() => {}} />);
    expect(main).toContain('disabled=""');
    expect(main).toContain('title="main worktree"');
  });

  it('disables Remove for a worktree that contains nested worktrees', () => {
    const out = render({
      '/r-wt': ins({ cwd: '/r-wt', nested: ['/r-wt/.worktrees/b'] }),
    });
    const r = rows(out);
    const wt = r.find((x) => x.includes('data-cwd="/r-wt"'))!;
    expect(wt).toContain('disabled=""');
    expect(wt).toContain('title="contains 1 nested worktree(s)"');
    expect(wt).toContain('1 nested');
  });
});
