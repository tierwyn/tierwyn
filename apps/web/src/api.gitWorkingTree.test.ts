import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  fetchWorkingTree, stageWorkingTreePath, unstageWorkingTreePath, commitWorkingTree,
  generateWorkingTreeCommitMessage, putWorkingTreeCommitMessage,
  discardWorkingTreePath,
  deleteWorkingTreeBranch, fetchGitBranchDeleteInspect, fetchGitWorktreeRemoveInspect, removeGitWorktree,
  ApiError,
} from './api.js';
import { UnauthorizedError } from './api.js';

describe('git working tree API', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    global.fetch = vi.fn();
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('fetchWorkingTree sends credentials include', async () => {
    (global.fetch as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ isRepo: true, cwd: '/r', staged: [], unstaged: [] }),
    });
    await fetchWorkingTree({ projectId: 'p1' });
    expect(global.fetch).toHaveBeenCalledWith(
      '/files/working-tree?projectId=p1',
      { credentials: 'include' },
    );
  });

  it('fetchWorkingTree throws UnauthorizedError on 401', async () => {
    (global.fetch as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: false, status: 401 });
    await expect(fetchWorkingTree({ projectId: 'p1' })).rejects.toBeInstanceOf(UnauthorizedError);
  });

  it('fetchWorkingTree throws with server error on 4xx', async () => {
    (global.fetch as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: false,
      status: 400,
      json: async () => ({ error: 'bad request' }),
    });
    await expect(fetchWorkingTree({ projectId: 'p1' })).rejects.toThrow('bad request');
  });

  it('stageWorkingTreePath sends credentials include', async () => {
    (global.fetch as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: true, status: 200, json: async () => ({}) });
    await stageWorkingTreePath({ cwd: '/r', path: 'a.ts', projectId: 'p1' });
    const call = (global.fetch as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(call[1].credentials).toBe('include');
    expect(call[1].method).toBe('POST');
  });

  it('unstageWorkingTreePath throws on 4xx with error text', async () => {
    (global.fetch as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: false,
      status: 409,
      json: async () => ({ error: 'index.lock' }),
    });
    await expect(unstageWorkingTreePath({ cwd: '/r', path: 'a.ts', projectId: 'p1' }))
      .rejects.toThrow('index.lock');
  });

  it('commitWorkingTree throws UnauthorizedError on 401', async () => {
    (global.fetch as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: false, status: 401 });
    await expect(commitWorkingTree({ cwd: '/r', message: 'm', projectId: 'p1' }))
      .rejects.toBeInstanceOf(UnauthorizedError);
  });

  it('putWorkingTreeCommitMessage issues PUT with credentials and message', async () => {
    (global.fetch as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: true, status: 200, json: async () => ({ ok: true }),
    });
    await putWorkingTreeCommitMessage({ cwd: '/r', projectId: 'p1', message: 'draft' });
    expect(global.fetch).toHaveBeenCalledWith(
      '/files/working-tree/commit-message',
      expect.objectContaining({
        method: 'PUT',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cwd: '/r', projectId: 'p1', message: 'draft' }),
      }),
    );
  });

  it('putWorkingTreeCommitMessage throws UnauthorizedError on 401', async () => {
    (global.fetch as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: false, status: 401 });
    await expect(putWorkingTreeCommitMessage({ cwd: '/r', projectId: 'p1', message: 'x' }))
      .rejects.toBeInstanceOf(UnauthorizedError);
  });

  it('putWorkingTreeCommitMessage surfaces server error on 4xx', async () => {
    (global.fetch as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: false,
      status: 400,
      json: async () => ({ error: 'commit message too long' }),
    });
    await expect(putWorkingTreeCommitMessage({ cwd: '/r', projectId: 'p1', message: 'x' }))
      .rejects.toThrow('commit message too long');
  });

  it('generateWorkingTreeCommitMessage returns { ok: true, generating: true }', async () => {
    (global.fetch as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: true, status: 200, json: async () => ({ ok: true, generating: true }),
    });
    await expect(generateWorkingTreeCommitMessage({ cwd: '/r', projectId: 'p1' }))
      .resolves.toEqual({ ok: true, generating: true });
  });

  it('discardWorkingTreePath posts to /files/working-tree/discard with credentials include', async () => {
    (global.fetch as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: true, status: 200, json: async () => ({ ok: true, path: 'a.ts' }),
    });
    await discardWorkingTreePath({ cwd: '/r', path: 'a.ts', projectId: 'p1' });
    expect(global.fetch).toHaveBeenCalledWith(
      '/files/working-tree/discard',
      expect.objectContaining({
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cwd: '/r', path: 'a.ts', projectId: 'p1' }),
      }),
    );
  });

  const mockJson = (status: number, body: unknown) =>
    (global.fetch as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: status < 400, status, json: async () => body });

  it('deleteWorkingTreeBranch POSTs the request to /files/working-tree/delete-branch', async () => {
    mockJson(200, { ok: true, branch: 'feat' });
    await expect(deleteWorkingTreeBranch({ cwd: '/r', branch: 'feat', force: true, projectId: 'p1' })).resolves.toEqual({ ok: true, branch: 'feat' });
    expect(global.fetch).toHaveBeenCalledWith(
      '/files/working-tree/delete-branch',
      expect.objectContaining({
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cwd: '/r', branch: 'feat', force: true, projectId: 'p1' }),
      }),
    );
  });

  it('a 409 { error, code } surfaces as ApiError with status and code, message unchanged', async () => {
    mockJson(409, { error: 'branch has unmerged commits', code: 'unmerged' });
    const err = await deleteWorkingTreeBranch({ cwd: '/r', branch: 'feat', projectId: 'p1' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toBeInstanceOf(Error);
    expect((err as ApiError).message).toBe('branch has unmerged commits');
    expect((err as ApiError).status).toBe(409);
    expect((err as ApiError).code).toBe('unmerged');
    mockJson(409, { error: 'worktree has uncommitted or untracked files', code: 'dirty' });
    await expect(removeGitWorktree({ cwd: '/r/wt', projectId: 'p1' })).rejects.toMatchObject({ status: 409, code: 'dirty' });
  });

  it('ApiError without a code keeps the old message shape (error text, or path -> status)', async () => {
    mockJson(404, { error: 'branch not found' });
    const err = await deleteWorkingTreeBranch({ cwd: '/r', branch: 'x', projectId: 'p1' }).catch((e: unknown) => e);
    expect(err).toMatchObject({ name: 'ApiError', message: 'branch not found', status: 404 });
    expect((err as ApiError).code).toBeUndefined();
    mockJson(500, {});
    await expect(removeGitWorktree({ cwd: '/r/wt', projectId: 'p1' })).rejects.toThrow('/files/working-tree/remove-worktree -> 500');
    mockJson(401, {});
    await expect(removeGitWorktree({ cwd: '/r/wt', projectId: 'p1' })).rejects.toBeInstanceOf(UnauthorizedError);
  });

  it('fetchGitBranchDeleteInspect / fetchGitWorktreeRemoveInspect GET the inspect routes with the context query', async () => {
    mockJson(200, { branch: 'feat', isMerged: true });
    await expect(fetchGitBranchDeleteInspect({ projectId: 'p1', cwd: '/r', branch: 'feat' })).resolves.toMatchObject({ isMerged: true });
    expect(global.fetch).toHaveBeenLastCalledWith('/files/git-branches/inspect?projectId=p1&cwd=%2Fr&branch=feat', { credentials: 'include' });
    mockJson(200, { isMain: false, liveAgents: [] });
    await expect(fetchGitWorktreeRemoveInspect({ projectId: 'p1', cwd: '/r/wt' })).resolves.toMatchObject({ isMain: false });
    expect(global.fetch).toHaveBeenLastCalledWith('/files/git-worktrees/inspect?projectId=p1&cwd=%2Fr%2Fwt', { credentials: 'include' });
    // inspect refusals are reportable, not fatal: the status travels on the error
    mockJson(404, { error: 'working tree directory does not exist: /r/gone' });
    await expect(fetchGitWorktreeRemoveInspect({ projectId: 'p1', cwd: '/r/gone' })).rejects.toMatchObject({ status: 404 });
  });
});
