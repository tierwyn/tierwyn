# Agent sandbox (bwrap)

Optional OS-level isolation for agent CLI processes, built on [bubblewrap](https://github.com/containers/bubblewrap) (`bwrap`). Off by default. When on, the hub (or a `tierwyn node`) wraps **every stdio agent CLI process it starts** in a bwrap sandbox: private mount namespace, private PID namespace, `--die-with-parent`. Nothing runs "half" sandboxed; the setting is resolved once per session start and the process lives or dies inside it.

This is Tierwyn's own sandbox, distinct from the per-agent CLI sandbox flags some harnesses expose natively (codex `read-only`/`danger-full-access`, grok-build `--sandbox`, qwen `-s`). Those configure the agent's own internals; the bwrap sandbox wraps the whole CLI process regardless of agent.

## Host requirement: user namespaces

bwrap needs unprivileged user namespaces. Ubuntu 24.04 blocks them through AppArmor (`kernel.apparmor_restrict_unprivileged_userns=1`), and its `apparmor` 4.0 package ships no bwrap profile (26.04's `apparmor` 5 includes `bwrap-userns-restrict`). Without one, every `bwrap` call fails (`Failed RTM_NEWADDR: Operation not permitted`) and the sandbox is unavailable. `tierwyn setup` (Prerequisites) and `tierwyn node setup` detect this and offer to write `/etc/apparmor.d/tierwyn-bwrap`, a copy of 26.04's `bwrap-userns-restrict`: `/usr/bin/bwrap` may set up namespaces, but everything it runs is confined to an `unpriv_bwrap` profile with every capability denied. bwrap therefore cannot be used to obtain a capable user namespace (the hole the global restriction closes), and the global restriction stays on. Same trade-off as 26.04: no nested bwrap inside the sandbox (the codex adapter already switches its own sandbox off when Tierwyn sandboxes it). Installs that wrote the earlier `flags=(unconfined)` profile are offered the tightened one on the next `tierwyn setup`. To see the exact profile, run `tierwyn setup` or read `bwrap_profile()` in `scripts/install.sh`; apply manually with `sudo apparmor_parser -r /etc/apparmor.d/tierwyn-bwrap`.

`tierwyn doctor` reports the bwrap state. Restart Tierwyn afterwards.

## Where it is enforced

- **At session start.** Every new CLI process for a turn is spawned through the sandbox wrapper when the conversation resolves to sandbox on (`apps/server/src/sandbox/bwrap.ts`, `sandboxSpawnFor`). A running process is never hot-swapped: changing a setting affects the conversation's **next** session, not the live one.
- **Process trees die together.** bwrap runs with `--die-with-parent --unshare-pid`; stopping a session signals the inner CLI first so it can flush state, then reaps the whole tree.
- **Agent-internal subagents inherit it for free.** A CLI's own sub-processes (a Task tool, internal helpers, the agent spawning its own sub-clients) are ordinary children of the CLI process and stay inside the same mount/PID namespace for their entire lifetime. They cannot opt out and cannot escape.

## Settings and precedence

Sandbox state resolves per session start through a most-specific-wins chain:

| # | Tier | Stored where | Set by |
|---|---|---|---|
| 1 | Conversation | `conversations.sandbox` (`NULL` / `'on'` / `'off'`) | Sandbox pill / conversation settings (operator) |
| 2 | Project | `projects.sandbox` (`NULL` / `'on'` / `'off'` / `'custom'`) | Project edit modal (operator) |
| 3 | Host + agent default | Settings → Sandbox matrix | Operator |
| 4 | Agent default (all hosts) | Settings → Sandbox matrix | Operator |
| 5 | Host default (all agents) | Settings → Sandbox matrix | Operator |
| 6 | Global default | Settings → Sandbox | Operator |

`NULL` means *inherit the next tier down*; the global default is the floor. With no saved Settings → Sandbox row, the global default is **off**, except on a dedicated hub install (`TIERWYN_DEDICATED_HUB=1` in `hub.env`, written only by `tierwyn setup` → hub mode), where it is **on**. A dev checkout never sets it. A dedicated hub also refuses a project rooted at or above its own checkout, because the project cwd is writable even under bwrap. See [Dedicated hub user](../deploy/hub-user.md). The resolved value, which tier won, and the effective custom paths are visible per conversation via `GET /conversations/:id/sandbox`.

Every tier is **operator-controlled**. There is no agent-writable sandbox setting anywhere: the conversation/project PATCH routes and Settings are cookie-only, and the spawn bearer token an agent holds cannot reach them.

Sandboxed agents' history search is capped to the project even when the operator enabled All projects; see [agent-search.md](agent-search.md).

## Capability overrides and fail-closed behaviour

The resolved *wanted* state is filtered through host capability:

- **Remote node policy `sandbox: "require"`** forces sandbox **on** regardless of any tier; the node refuses to run unsandboxed.
- **Wanted on but the host can't sandbox** (no `bwrap` binary, agent has no sandbox profile, node too old, node policy `off`):
  - If the ON came from an **inherited** tier (defaults/global), the turn runs **unsandboxed with a loud notice**: `Sandbox: off (host can't sandbox)`.
  - If the ON is an **explicit** conversation/project `on`, the session **fails** (`sandbox_unavailable` / `sandbox_unsupported_agent`) rather than silently running unsandboxed. Fail-closed.
- **grok-bot is never sandboxed** (CDP attach to a desktop app, not a spawned CLI).
- **antigravity** on desktop Linux normally stores its OAuth token in the OS keyring (Secret Service over `/run/user/<uid>/bus`), which `bwrap` intentionally blocks. Sandboxed Antigravity uses `agy`'s file-backed token store instead: Tierwyn sets `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`, strips `DBUS_SESSION_BUS_ADDRESS`, and binds `~/.gemini` and `~/.config/antigravity` read-write so hourly token refreshes persist atomically. Sign in once via **Settings → Agents → Antigravity → Log in** (or **Settings → Remote Hosts** for a remote node), or run `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy acp --login` on the host; both write the file token under `~/.gemini/antigravity-cli/` without touching the OS keyring. If the file token is missing when sandbox is on (and neither `GEMINI_API_KEY` nor `AGY_ADC_AUTH` is configured), the turn fails fast at start with an actionable error instead of hanging on an unreachable OAuth prompt.
- Every stdio agent has a sandbox profile. GitHub Copilot's keyring sign-in is unreachable inside bwrap, so a sandboxed Copilot authenticates with `COPILOT_GITHUB_TOKEN` set in **Settings → Agents → Copilot → Environment** (a GitHub OAuth token from `gh auth token`, prefixed with `gho_`; stored in the encrypted vault under `tierwyn:agents` as `env.copilot.COPILOT_GITHUB_TOKEN`, write-only via `PUT|DELETE /settings/agent-env/copilot/COPILOT_GITHUB_TOKEN` (cookie), redacted from persisted events). Note that Copilot backend endpoints reject standard PATs (`github_pat_...` / `ghp_...`) with *Personal Access Tokens are not supported for this endpoint*. Sandboxed Copilot aliases the vault token to `GH_TOKEN` while blanking `GITHUB_TOKEN`, and runs `--allow-all` (paths + URLs, deny list kept) since bwrap is the boundary. Unset while sandboxed → the turn fails at start instead of escaping. The same vault token is injected when Copilot runs unsandboxed. On a remote host the token arrives through the per-host **Allow agent env secrets** toggle ([remote-hosts.md § Agent env secrets](remote-hosts.md#agent-env-secrets)); with it off, a sandboxed Copilot there has no token source and fails the same way.

## What runs inside the sandbox

Built per CLI process (`buildBwrapArgv`):

- **`$HOME` is a tmpfs.** Toolchain and config dirs are bound back read-only (`.nvm`, `.npm-global`, `.cargo/bin`, `.local/bin`, …); the agent's own profile dirs are read-write (e.g. `~/.claude` for claude-code, `~/.codex` for codex, `apps/server/src/sandbox/profiles.ts`).
- **System trees read-only** (`/usr`, `/etc`, `/bin`, `/lib*`, `/opt`, …), `/tmp` a tmpfs, `/dev` and `/proc` private.
- **Working tree read-write**: the conversation cwd (spawn worktree or project root) plus the git common dir, so worktree commits work. `cwd/.git` is self-bound as a mount point so directory renaming (`mv .git .gitold`) fails with `EBUSY`. Repository control files (`.git/config`, `.git/hooks`, `.git/info`, `.git/config.worktree`, `.git/commondir`, and a worktree's `.git` file) are then overlaid **read-only** (`--ro-bind`). If `.git/hooks` is missing, an empty tmpfs remounted read-only (`--tmpfs <path> --remount-ro <path>`) is mounted over the path to prevent creating new hook scripts. Agents inside bwrap cannot write git config or install hooks, so commands that alter repository config like `git config` or `git push -u` fail; use `git push origin <branch>`.
- **Writes outside the workspace fail loudly.** When the cwd sits at least two levels under `$HOME` (e.g. `~/projects/app`), the top-level dir holding it (`~/projects`) gets its own tmpfs; after every bind, it and `/` are remounted read-only. A sibling write such as `git worktree add ../app-feature` then fails with `Read-only file system` instead of landing on a tmpfs that vanishes on exit while `.git/worktrees` keeps a dangling entry. Create worktrees under `.worktrees/<name>` inside the repo. The rest of `$HOME` stays a writable, throwaway tmpfs. A cwd directly under `$HOME` (`~/app`) is not covered. Coordinator and Assistant sandboxes are unchanged.
- **Custom paths** (Settings → Sandbox host paths ∪ project `sandboxPaths`) bound ro/rw; on remote nodes rw paths must sit inside the node's configured roots.
- **Deny masks** over secrets regardless of the above: `~/.ssh`, `~/.gnupg`, `~/.git-credentials`, `~/.config/tierwyn`, the hub data dir, `/etc/tierwyn`, and `.env*` files (except `.env.example`) directly in the **Tierwyn install root** (`tierwynEnvDenyPaths`; a top-level listing, not a recursive scan, and not the project's root). The list is fixed and not operator-configurable. The project working tree itself is mounted read-write with no secret hiding, so a project's own `.env` stays readable (except to a sandboxed DeepSeek Harness, where it is hidden because `dsh` would load it at boot). Coordinator instead uses operator glob masks over read-only grant roots plus a pre-launch tree walk; see [super-agent.md § Coordinator vs project-agent secret handling](super-agent.md#coordinator-vs-project-agent-secret-handling).
- **Plugin artifacts:** the conversation's own `<dataDir>/artifacts/<conversationId>/` is mounted **read-only** on top of the data dir mask, so a sandboxed agent can `cp` a generated file into its project. Other conversations' shards, including a child's, stay hidden. Not applied to Coordinator or Assistant boxes.
- **Argv auto-bind** only mounts regular files that are not under `/proc`, `/sys`, `/dev`, `/run`, `/etc`, `/boot`, `/root`, or `/var/{lib,run}`.

## Git execution safety (hub `gitExec`)

All hub-side git invocations (checkpoints, git panel, worktree creation, status, diffs) are centralized through `apps/server/src/git/gitExec.ts` (`gitSync` / `gitAsync`).

- **Safe command-line overrides (`GIT_SAFE_CONFIG`):** Invocations apply command-line `-c` options that take precedence over repository and user config:
  - `core.hooksPath=/dev/null` (skipped only when `TIERWYN_GIT_RUN_HOOKS=1` and running under an operator profile).
  - `core.editor=true`, `sequence.editor=true`, and `core.pager=cat` to prevent editor or pager spawns.
  - `protocol.ext.allow=never` and `protocol.file.allow=user` to prevent arbitrary protocol transport execution.
  - `commit.gpgSign=false` for background operations (retained for operator profile).
- **Environment sanitization:** Strips execution-hijacking environment variables (`GIT_EXTERNAL_DIFF`, `GIT_SSH_COMMAND`, `GIT_SSH`, `GIT_ASKPASS`, `GIT_EXEC_PATH`, `GIT_PROXY_COMMAND`, `GIT_PAGER`, `GIT_EDITOR`, `GIT_DIR`, `GIT_WORK_TREE`, `GIT_COMMON_DIR`, `SSH_ASKPASS`, and `GIT_CONFIG*`). Sets `GIT_TERMINAL_PROMPT=0` and `GIT_CONFIG_NOSYSTEM=1`. Background operations force `GIT_CONFIG_GLOBAL=/dev/null` and set fixed committer/author identities (`Tierwyn <tierwyn@localhost>`).
- **Safe repo configuration checks (`assertSafeRepoConfig`):** Before running git in any repository or worktree, the repository-level `.git/config` (and `config.worktree` if present) is scanned for unsafe execution keys:
  - Custom filter, diff, or merge drivers (`clean`, `smudge`, `process`, `textconv`, `command`, `driver`).
  - Exec keys including `diff.external`, `submodule.*.update`, `core.fsmonitor`, `core.hookspath`, `core.sshcommand`, `core.gitproxy`, `core.askpass`, `core.editor`, `core.pager`, `core.alternaterefscommand`, `uploadpack.packobjectshook`, and `remote.*.{uploadpack,receivepack,vcs}`.
  - Inclusion directives (`include.*`, `includeif.*`).
  - Credential and signing helpers (`credential.*`, `gpg.*`, `sequence.editor`).
- **Permitted configuration exceptions:**
  - Standard `git-lfs` filter configurations (`filter.lfs.clean`, `filter.lfs.smudge`, `filter.lfs.process`, `filter.lfs.required`).
  - Standard `core.hooksPath` configurations where the resolved path matches `<gitDir>/hooks` or `<commonDir>/hooks`. Non-standard hook directories (e.g. `.husky/`, `/tmp`) are refused with `GitUnsafeConfigError`.
- **Scan cache integrity:** Scan verdicts are cached by `dev:ino:ctime:size:mtime` (using 64-bit integer file stats, up to 256 entries). Because `ctime` is maintained by the filesystem kernel and cannot be forged by user-space timestamp tools, modifying `.git/config` immediately invalidates cache hits. Repositories with unsafe configuration keys lose git panel and checkpoint operations until those keys are removed or relocated to `~/.gitconfig`.
- **Operator hooks flag (`TIERWYN_GIT_RUN_HOOKS`):** Operator UI commits bypass `core.hooksPath=/dev/null` only when `TIERWYN_GIT_RUN_HOOKS=1` is set in the environment, provided `assertSafeRepoConfig` passes. Unsandboxed same-UID agents can still edit repository files, so enabling hooks remains an operator opt-in.

## Secrets: `prod.env`, per-agent vault, and sandbox

A sandboxed agent can still read its **own** saved logins (the config and data folders its sandbox profile mounts) and its own environment variables. Keep only the keys that agent needs there.

bwrap hides **files** (`/etc/tierwyn`, the hub data dir, `.env*` at the Tierwyn install root) from a sandboxed CLI. It does **not** strip **environment variables**: if a provider key lives only in `/etc/tierwyn/prod.env`, the hub loads it into `process.env` and `buildChildEnv()` still passes it to **every** agent child until the name is vault-managed.

Per-agent vault entries (`env.<agentType>.<NAME>` under `tierwyn:agents`, Settings → Agents → **Encrypted environment (vault)**) change env behaviour: every vault-managed name is deleted from **all** spawns (agents, MCP stdio, shell), then only the matching agent type gets its own values back. That fixes cross-agent **env leakage** even when keys remain in `prod.env`; deleting them from `prod.env` and restarting prod clears them from the hub process too.

Full column definitions and the operator comparison table (no sandbox / sandbox + prod.env / sandbox + vault) are in [SECURITY.md § Per-agent env vault](../../SECURITY.md#per-agent-env-vault). Summary:

| Setup | Env file on disk | Database / vault | Other agents’ processes | Other agents’ keys in its own environment |
|---|---|---|---|---|
| No sandbox, keys in `prod.env` | exposed | exposed | exposed | exposed |
| Sandbox on, keys in `prod.env` | hidden | hidden | hidden | exposed |
| Sandbox on + per-agent vault | hidden | hidden | hidden | hidden |

Enable sandbox for agents that hold vault secrets so the CLI cannot read `prod.env` or decrypt the database. On remote hosts the vault injection reaches the node only behind the per-host **Allow agent env secrets** toggle (node memory, see [remote-hosts.md § Agent env secrets](remote-hosts.md#agent-env-secrets)). A sandboxed agent there (`--unshare-pid`) cannot inspect the node process's memory and receives only its own agent type's values, with every vault-managed name scrubbed from the rest; the sandbox boundary still applies. What sandbox does **not** contain on the node is the node's own user and unsandboxed agents: they can read the node's memory, and the node decides which agent types it claims, so keep the toggle off on hosts you do not fully trust.

## Spawn inheritance: the monotonic pin

Spawned subagents (and scheduled-job children) get their sandbox from the **server**, not from the requesting agent:

1. **The spawn protocol is sandbox-agnostic.** `POST /spawn` carries role, profile, prompt, workdir, timing; there is **no sandbox field**. An agent cannot request, veto, or observe-and-adjust the sandbox state of anything it spawns.
2. **The server decides at spawn time** from database state. It resolves the *parent's* effective sandbox (conversation → project → defaults → global) and writes the result onto the child conversation row:
   - Parent effective **on** → child row written **`'on'`** (its own explicit conversation-level pin).
   - Parent effective **off** or unset → child row written **`NULL`**: *not* `'off'`. The child then inherits through its own chain, with its own agent type and host, on every turn.
3. **This is a one-time snapshot.** The parent's setting is read exactly once, at the child's creation. Nothing the parent does afterwards; flipping its own pill, messaging or steering the child, spawning siblings, switching the child's profile; re-reads it or changes the child's row.

Consequences:

- **A sandboxed agent can never mint an unsandboxed Tierwyn descendant.** ON propagates down the spawn tree and sticks; that pin only comes off if the operator edits that child's own row.
- **OFF does not propagate.** An unsandboxed parent produces an *unpinned* (`NULL`) child that follows the operator's project/default/global tiers, including future changes to them.
- **Siblings can differ.** Each child snapshots the parent's state at its own spawn moment. Spawn one child while the parent is on, flip the parent off, spawn another: the first is pinned sandboxed permanently, the second follows the defaults.
- **A pinned child ignores later tier changes**; an unpinned child re-resolves on **every new turn**, so flipping a project/global setting moves it on its next turn.
- **Grandchildren follow their own parent**: a pinned `'on'` child pins its own children `'on'`; an unpinned child's children resolve from its chain.
- **Messaging an existing child never changes its sandbox.** Steer into a live turn: the running process keeps the state it started with. Start a new turn: the child's *own* row is resolved; a pinned child comes back sandboxed, an unpinned child re-resolves its tiers. The parent's current state is irrelevant either way.

The only way any conversation's sandbox changes after creation is an **operator edit of that conversation's own row** (or a tier beneath an unpinned conversation). Parents, agents and schedules have no path to it.

## Timing summary

| Action | Existing conversations | Future spawns from that conversation |
|---|---|---|
| Flip a conversation's pill | Next session start of *that* conversation | Immediately; spawn-time resolution reads the row fresh |
| Flip a project / global / default tier | Next session start of every **unpinned** (`NULL`) conversation in scope; pinned `'on'`/`'off'` conversations are immune | Immediately |
| Operator edits a child's row directly | That child's next session start | That child's future children, from then on |

Note the one asymmetry this permits: a parent whose *running process* is still unsandboxed (its pill was flipped mid-turn; the process re-sandboxes on its next session) can spawn a child that is immediately pinned `'on'`. The dangerous direction; sandboxed parent producing an unsandboxed child; is the one the monotonic pin makes impossible.

## Project custom sandbox

Hub projects and remote-host projects (`tierwyn node` advertising `sandbox_masks`) support a fourth **Custom** option (`projects.sandbox = 'custom'`) alongside **Default (Inherit)**, **On**, and **Off**, with rules stored separately in `projects.sandbox_custom` (migration 14) so switching away to Default, On, or Off preserves the saved configuration.

- **Precedence:** `'custom'` resolves as an explicit project-level **On**. Conversations set to **Inherit** or **On** (including monotonically pinned spawned children) run with the project's Custom rules; an explicit conversation-level **Off** runs unsandboxed.
- **File masks:** Operator-configured globs (at most 64, each up to 256 characters with up to 3 `*` runs; e.g. `.env`, `.env.local`, `*.pem`, `*.key`, `secrets/`) are walked on the session's working folder at each spawn (`collectMaskedPaths`, 50,000-entry cap; fails closed with `sandbox_mask_limit`). Edit Project also offers an **Add common secret masks** button that adds a safe starter set (never `.env*`). Matched files are overlaid with `--ro-bind /dev/null` (returning **Permission denied** and preventing writes); matched folders are overlaid with an empty `--tmpfs`. Overlays are applied after `sandboxPaths` and `.git` binds and before `--remount-ro`.
- **Exemptions:** `.git` and everything under it are never masked by project masks. Example/template files (`*.example`, `*.sample`, `*.template`, including `.env.example`) are never masked, even under broad patterns like `.env*`, and are excluded from the tracked-file warning in Edit Project. One exception: an example file **inside** a masked folder such as `secrets/` is hidden along with the folder.
- **Create Project:** **Custom** can also be selected when creating a project (`POST /projects` with `sandbox: 'custom'`). The sandbox setting and default config are written in the same database insert (outdated remote nodes without `sandbox_masks` are rejected with 501 `node_update_required` before any clone or mkdir), and Edit Project opens next for mask preview and network configuration.
- **Tracked git files:** Masking a git-tracked file still hides it and warns in Edit Project and `GET /conversations/:id/sandbox`. Git commands such as `git add -u` / `git commit -a` fail loudly on a masked tracked file instead of committing an emptied file; masking a tracked **folder** causes `git add -A` to stage deletions.
- **Fail-closed:** A Custom project with a missing or invalid `sandbox_custom` JSON, a remote host whose node lacks `sandbox_masks` (or `sandbox_net` + `netAvailable` when controlled network is enabled — never falls back to plain On or open network), or a controlled network it cannot enforce refuses to start before an adapter is created.
- **Known limits:** Masks do not hide git history (`git show`), files created after launch, files inside skipped build trees (`node_modules`, `dist`, `target`, `.venv*`), or extra `sandboxPaths`. Hub-side helpers that read the project outside bwrap ignore masks. **Downgrade caveat:** older builds do not recognise `'custom'` and fall back to the inherited setting; switch Custom projects to **On** before rolling back.

### Controlled network

Edit Project → Custom → **Control network access** (`sandbox_custom.networkMode: 'controlled'`). The default, `host`, leaves the network untouched.

- **Enforcement:** the agent runs with `--unshare-net --unshare-ipc` and reaches the outside only through two per-session Unix sockets: an HTTP/CONNECT proxy applying the same address policy as Assistants, and a hub bridge limited to the API paths the session preamble advertises, scoped to this project and conversation. The real `$HOME` and checkout stay as in any project sandbox.
- **Internet:** On allows public ports 80 and 443. Off allows only the model provider and **Allowed sites**, turns off provider web tools for Claude Code and Codex (other vendors may still search the web on their own servers), blocks hub plugin calls by default (listing and help still work), and refuses to start when no model or Allowed-site host is known.
  - Built-in model hosts cover the five isolated adapters (**Claude Code**, **Codex**, **Pi**, **Antigravity**, **DeepSeek**) plus a project-only table (`PROJECT_MODEL_HOSTS` in `packages/shared/src/sandbox.ts`, leaving `ISOLATED_ADAPTERS` untouched for Assistants and Coordinator) for **Kiro**, **Kimi Code**, **Qwen Code**, **KiloCode**, **OpenCode**, and **GitHub Copilot**, plus provider-prefix mapping (`zai` / `zai-coding-plan` → `api.z.ai`) and per-agent base-URL env vars.
  - **Per-agent caveats:** **GitHub Copilot** allows `api.github.com` alongside Copilot API hosts (intentionally omitting `github.com` so `git push` over HTTPS stays blocked) and requires `COPILOT_GITHUB_TOKEN` in Settings → Agents → Copilot → Environment; note that if the token grants write scopes (e.g. repository contents, gists, or issues), `api.github.com` can receive data or create commits via the API even though `git push` is blocked. **Kiro** covers `us-east-1` and `eu-central-1` (other sign-in regions need Allowed sites). **Qwen Code**, **KiloCode**, and **OpenCode** need Allowed sites (or `OPENAI_BASE_URL` / `KILO_API_URL`) for third-party providers outside the built-in list. **Grok Build** and **Hermes** are left unlisted because proxy support for their primary launch paths is unverified; they can still run under Internet Off by adding their provider hosts under **Allowed sites**. Sign in outside the sandbox first; interactive browser sign-in is not supported under Internet Off.
- **Hub plugins under Internet Off (opt-in):** **Allow hub plugins** (`sandbox_custom.hubPlugins: true`) requires typed confirmation (`allow plugins with internet off`) and lets chats invoke plugins allowed by their capability profile while Internet is off. **Risk:** this opt-in is a real exfiltration path — plugins run on the hub with its normal network access (for example, `web.scrape` fetches a URL chosen by the agent).
- **Blocked-host notices:** When the bridge refuses one or more hosts during a Custom project turn (excluding DNS lookup failures), Tierwyn saves a system notice to the transcript once per host per session, pointing to Edit Project → Agent sandbox (with no one-click Allow button, so a prompt-injected agent cannot ask for its own exit).
- **Local network:** rules by host or CIDR and port. The hub's own addresses are always blocked. A whole-LAN rule, or a CIDR of /16 or wider, needs a typed confirmation when first added. Several narrower ranges do not ask.
- **Test:** `POST /projects/:id/sandbox/network/test` evaluates the unsaved rules for one host and port (and optional `agentType` / `model` using the same `projectNetworkEgress` helper as launch and `GET /conversations/:id/sandbox`).
- **Fail closed:** missing `bwrap`, network namespaces or `forwarder.mjs` refuses the session. **Grok Bot** cannot run under a controlled network. **OpenClaw** is also refused under a controlled network (both Internet Off and Internet On) because it relies on a local Gateway on the host loopback that is unreachable inside `--unshare-net` and must not be exposed into the sandbox.
- **Limits:** HTTP and CONNECT only (no ICMP/`ping`, no raw sockets), so tools that ignore proxy variables (plain SSH, database drivers) cannot connect out of the box even when a rule matches. **CONNECT tunneling note:** because the proxy supports HTTP `CONNECT` to any explicitly allowed `host:port`, an agent *can* tunnel arbitrary TCP protocols (such as SSH via `ProxyCommand`, `nc`/`netcat`, or `socat`) to any host and port permitted by an active rule — treat every allowed port (including `22` on a Local rule, or `80`/`443` with Internet On) as reachable by non-HTTP TCP tools too. Internet port `22` stays blocked unless a rule explicitly permits it. MCP servers that need direct network access fail, and a dev server started by the agent is not reachable from your browser. With Internet on, anything the agent can read can be sent out; writable extra paths remain writable.

## Remote hosts

Projects bound to a `tierwyn node` resolve the same chain, with capability from the node's hello (`sandbox.available`, `sandbox.netAvailable`, policy, features). Node policy `require` forces on; a wanted-but-incapable combination behaves as above (soft off with notice when inherited, fail-closed when explicit). Custom paths reaching a node are gated by the node's policy and roots; Custom file masks require the `sandbox_masks` node feature (checked on both last-known hello and live hello; outdated nodes fail closed with `node_update_required`, masks can still be edited while the host is offline, and live preview uses `sandbox.masksPreview` when online). Controlled network on remote hosts requires `sandbox_net` and `sandbox.netAvailable === true`: the node runs its own network bridge in a host-specific socket directory (`tierwyn-node-<uid>-<shortHostId>`), blocks both its own addresses and the hub's private addresses (Local network rules apply to the remote host's LAN), reports blocked hosts back on session event/error frames, evaluates Test requests via `sandbox.netTest`, and blocks hub MCP servers under Internet Off unless **Allow hub plugins and MCP** (`hubPlugins: true`) is enabled. See [`remote-hosts.md`](remote-hosts.md).

## Coordinator shape

The **Coordinator** (`claude-code` by default; `codex` also allowed once the operator enables the cookie-only, typed-confirm `super_global.allowOtherAgents` toggle; adapters come from `SUPER_ADAPTERS` in `packages/shared/src/super.ts`; see [super-agent.md § Non-Claude Coordinators](super-agent.md#non-claude-coordinators-allowotheragents-toggle)) does **not** follow the conversation → project → global sandbox chain above. Each Coordinator turn uses a dedicated **`super` bwrap profile** whenever the operator enables it, independent of Settings → Sandbox **global** default. Tierwyn refuses Coordinator starts only when `bwrap`, `bwrap --unshare-net`, or the compiled `forwarder.mjs` bridge is missing—not when global sandbox is off.

That shape always adds `--unshare-net` and `--unshare-ipc`, binds hub granted project roots read-only with configurable secret masks, keeps the Coordinator workspace under `<dataDir>/super/<id>/`, and injects proxy environment variables pointing at two per-session Unix sockets (HTTPS CONNECT allowlist + hub API path allowlist). The CONNECT allowlist is per adapter (`SUPER_ADAPTERS[agentType].egressHosts`, port 443 only): Claude Code gets `api.anthropic.com`, `console.anthropic.com`, `platform.claude.com` (plus the `ANTHROPIC_BASE_URL` host when set); Codex gets `api.openai.com`, `chatgpt.com`, `auth.openai.com` (plus the `OPENAI_BASE_URL` host when set). Everything else is denied. Grant roots are mounted at `realpath`; masks are collected (and rebased) on that same path so a symlinked project cannot bypass `.env` overlays. Masks are globs, so a pre-launch walk (`collectMaskedPaths`, capped at 50,000 entries per root, fails closed with `mask_walk_limit`) converts them into explicit `/dev/null` / tmpfs overlays; build directories such as `node_modules`, `dist`, `target` are not descended and so are **not** hidden unless a mask names them. Details: [super-agent.md § Mask walk](super-agent.md#mask-walk-collectmaskedpaths). `$HOME` and deny trees are realpath'd in the grant checks (fail closed). Remote Host project trees are not bind-mounted; the Coordinator reads them via `/agent/super/files/*` and node `files.grep`.

Host agent config dirs (`~/.claude`, `~/.codex`) are **not** bound. A hub-owned dummy home at `<dataDir>/super-home/<id>/` (outside the agent-writable Coordinator workspace; older installs used `super-claude/<id>/`) holds one subdir per adapter `homeDirs` entry, each bind-mounted onto `$HOME/<dir>`; the adapter env points at it (`CLAUDE_CONFIG_DIR=$HOME/.claude` or `CODEX_HOME=$HOME/.codex`). At spawn, the adapter's `credFiles` (`~/.claude/.credentials.json` or `~/.codex/auth.json`) are **copied** into that dummy (mode 0600) so the CLI can read credentials; token refresh, if it happens, writes only that copy. Every other dummy entry is wiped on launch, except native session dirs (`.claude/projects`, `.codex/sessions`) on flowing turns that resume natively (`preserveSession`). The host credentials file is never opened for write. The Coordinator workspace is not the bind source, so a parked session cannot TOCTOU-swap `<ws>/.claude` into the next spawn's mount.

A later live Coordinator smoke (not covered by unit tests) must check: the Coordinator Claude Code session is authenticated (no login prompt); `cat` of host `~/.claude/.credentials.json` from inside bwrap is blocked; after a turn that would refresh OAuth, the host file's mtime and bytes are unchanged.

Operator guide: [super-agent.md](super-agent.md). `tierwyn doctor` reports whether `bwrap --unshare-net` is available for Coordinator.

## Isolated / Assistant shape

An **Assistant** (`projects.kind = 'isolated'`) uses the **same isolated bwrap engine** as Coordinator (`IsolatedBwrapSpec` in `sandbox/bwrap.ts`, launch prep in `sandbox/isolatedLaunch.ts`, CONNECT + hub path bridge in `sandbox/netBridge.ts` + `netPolicy.ts`). Coordinator is a thin caller of that shape with a fixed allowlist. Operator guide: [private-assistants.md](private-assistants.md). Threat model: [SECURITY.md § Assistants](../../SECURITY.md#assistants).

Like Coordinator, isolated sessions **do not** follow the conversation → project → global sandbox chain. They always run this shape, independent of Settings → Sandbox. Missing `bwrap`, `bwrap --unshare-net`, or the forwarder refuses the turn (`isolated_sandbox_unavailable`) — never a silent unsandboxed fallback.

| Piece | Behaviour |
|---|---|
| **Space** | `<dataDir>/isolated/<projectId>/` (0700, `git init`), cwd, **rw**. Planted agent config (`ISOLATED_WORKSPACE_WIPE`, including `.antigravity`) is wiped on every spawn. |
| **Dummy home** | Inbox home `<dataDir>/isolated-home/<projectId>/<agentType>/` (outside the space); forks and spawn children use `<dataDir>/isolated-home/<projectId>/threads/<conversationId>/<agentType>/` (deleted with the assistant). Host `~/.<agent>` is **not** bound. Only `ISOLATED_ADAPTERS` `credFiles` are copied 0600; native session dirs stay only on flowing turns (`preserveSession`). |
| **Network** | Always `--unshare-net`. Model API hosts always allowed. **Public** = any public IP on ports **80/443**. **Local** = private IPs matching `localRules` (CIDR / hostname / `private` keyword). Always blocked: loopback, link-local, cloud metadata, multicast, **every hub-host address** (`os.networkInterfaces()` at bridge start). Forwarder classifies the resolved IP and connects to that IP. `TIERWYN_OUTBOUND_ALLOW` does not widen assistants. |
| **Grants** | Opt-in hub projects, read-only at `realpath`, Coordinator-style glob masks (`collectMaskedPaths`). Grants cover files only — not memories or chat history. |
| **Hub socket** | Path allowlist from the token + capability profile (`hubPathAllowFor`): help always; plugins / usage / memory / search / spawn only when granted. Cookies stripped. |
| **Token** | `{plugin, memory}` plus `spawn` only when a delegation template is set. Never `schedule`, `mesh`, `tasks`. Default profile `minimal`. |
| **Fail closed** | No isolation row → picker grey + session `isolated_profile`. Remote Host bind → `isolated_remote`. |

Shipped isolation rows: `claude-code`, `codex`, `pi`, `antigravity`, `deepseek`. Never: `grok-bot`. The **Assistant Sandbox** bar above the composer opens the read-only Sandbox access modal (`GET /conversations/:id/sandbox` `isolated` block). Settings → Sandbox pills do not apply.

## Quick reference

| Question | Answer |
|---|---|
| Can an agent turn its own sandbox off? | No; every tier is cookie-only, operator-writable. |
| Can an agent choose the sandbox state of a child? | No; the spawn protocol has no sandbox field; the server decides. |
| Child of a sandboxed parent? | Pinned `'on'` at spawn, permanently. |
| Child of an unsandboxed parent? | `NULL`; follows project/defaults/global, per turn. |
| Parent flips its sandbox after spawning? | Existing children unaffected, forever. |
| When does a setting change take effect? | Next session start (running processes never hot-swap); spawn-time pins read the DB fresh. |
