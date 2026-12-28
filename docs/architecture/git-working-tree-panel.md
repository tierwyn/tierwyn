# Git working tree panel

Operator guide for reviewing a git working tree, staging paths, inspecting diffs, and committing; without a terminal or agent shell.

| | |
|---|---|
| **UI** | Command palette **Git working tree** or conversation ⋯ **Git working tree…** |
| **Code** | `apps/server/src/routes/gitWorkingTree.ts`, `apps/server/src/git/workingTree.ts`, `apps/web/src/components/GitWorkingTreeModal.tsx`; branch / worktree management in `GitBranchListModal.tsx` and `GitWorktreeListModal.tsx` |
| **Types** | `@tierwyn/shared` → `gitWorkingTree.ts` |
| **Server ops** | [Git Server Operations](./git-server-ops.md): `/files/working-tree*`, `/files/git-*` route architecture and live-agent 409s |

This panel focuses on staging, unstaging, and committing; branch and worktree management open from its dropdowns (below). See [git-server-ops.md](./git-server-ops.md) for server-side behaviour.
Pushing committed changes to configured remotes (`origin`) is supported.

---

## What it does

- Lists **Staged** and **Unstaged** paths for one selected git tree (project root or conversation worktree).
- **Stage** / **Unstage** per path (`git add -- <path>` / `git restore --staged -- <path>`).
- **Stage all** / **Unstage all** on the group header when that list has two or more eligible files (conflicted paths are skipped). Still one literal pathspec per git call; never `git add .`.
- Click a path → **FileModal** git-diff vs `HEAD` (existing `GET /files/git-diff`).
  Closing the diff (Esc, ✕, overlay, **Close**) returns straight to the working tree panel; the pen icon in the diff header opens the file view/editor instead.
- **Generate / Regenerate** fills the commit message box from the `commit` sidecar (Settings → Direct LLM). Overwrites the box; the operator still presses **Commit**.
- **Commit** records **only the index** with a message + confirm step (supports Ctrl+Enter shortcut).
- **Push to origin** pushes committed changes to `origin` (shown when remotes are configured), with confirmation on `main` / `master` or while an agent is live on the tree.
- **Discard** (tracked file, restores it to the index) and **Delete** (untracked file) on unstaged rows, each behind a confirm.
- **Fetch** / **Pull** (fast-forward only), **Stash** (includes untracked files) / **Pop stash**.
- Branch switching and creation, worktree creation, and a commit-history browser.

Vocabulary is **Stage / Unstage**, never Track.

---

## Entry points and default tree

| Opened from | Default tree |
|---|---|
| Conversation ⋯ on **C** | C's `workdirPath` if set, else project `rootPath` (uses **C**, not the transcript selection) |
| Command palette + conversation selected | That conversation's tree |
| Command palette + project only | Project `rootPath` |

The switcher lists project root, every conversation `workdir_path` in the project (including archived / schedule rows), plus extra paths from `git worktree list` for the same repository. Opening or refreshing the panel (`GET /files/working-tree`) nulls conversation `workdir_path` values whose directories are gone (conversations stay) and runs `git worktree prune` on that project root; missing paths are omitted and a stale selected cwd falls back to the project root.

Non-git roots show an empty state; mutations are disabled.

---

## Staged list vs FileModal diff

The panel's Staged/Unstaged groups come from `git status --porcelain` (accurate index view).

FileModal's diff is `git diff HEAD -- <file>`: **combined staged + unstaged vs HEAD**. That mismatch is intentional in v1; do not expect a staged-only diff in FileModal.

---

## Warnings (non-blocking)

- **Live agent** on this tree: names the conversation; commit is allowed locally. On remote hosts, mutations return 409 (see [git-server-ops.md](./git-server-ops.md)).
- **`main` / `master`**: reminds that prod may serve this checkout.

---

## Security

- **Cookie session only**: routes mount after `requireAuth`; spawn/schedule bearers cannot call them.
- **Cwd allow-list**: project `rootPath` or a worktree of that repo (stored conversation workdir or `git worktree list` entry).
- **Pathspec validation**: no `..`, no `.git` segments, no symlink escape; `index.lock` surfaces as git stderr (409 when locked).
- Repository hooks (pre-commit included) are **disabled** unless the server runs with `TIERWYN_GIT_RUN_HOOKS=1`.
- **Commit-message LLM input** is `git diff --cached` + `git log --format=%s` only; no transcripts, env, or vault. The generated message (subject + short body) is model output over untrusted repo content; always read the diff you are committing.

---

## Additional features

### Managing branches and worktrees

Two entries at the bottom of the panel's dropdowns open list modals; every
button in them is re-checked by the server on click, so the panel only decides
what to *show*.

- **Branch dropdown → `Manage branches…`**: one row per local branch (name,
short sha, upstream, state: `current` / `merged into <target>` / `unmerged`).
  **Delete** is disabled, with the reason as tooltip, for the current branch,
  `main` / `master` ("main/master is protected"), and a branch checked out in
  another worktree ("checked out at <path>"). The confirm dialog lists
  `Merged into <target>`; for an **unmerged** branch it warns that the commits
  become unreachable and requires the **Delete anyway (force)** checkbox before
  **Delete branch** enables. If the branch moved since the list was inspected,
  the server answers `409 code: unmerged` and the dialog re-opens with the
  checkbox required. Remote branch deletion is not offered.
- **Tree dropdown → `Manage worktrees…`**: one row per linked worktree or
  conversation-pinned tree (label, branch — `HEAD` when detached — shortened
  path, state: `clean` / `dirty` / `locked` / `detached` / `N agent(s)`). The
  project root has no row. **Remove** is disabled for the main worktree, a
  **locked** worktree (`force` does not override; unlock from a terminal), and
  a checkout with live agents; one that contains other worktrees is refused
  until those are removed. A **dirty** worktree needs the **Remove anyway
  (force)** checkbox (its uncommitted and untracked files are discarded
  permanently); a detached HEAD is called out because its commits live on no
  branch. Removing the tree that was selected in the switcher falls back to the
  project root, and conversations pinned to the removed checkout are un-pinned
  straight away.
