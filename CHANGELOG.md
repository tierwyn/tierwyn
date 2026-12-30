# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Upgrade notes
- **Back up first.** Database migrations 8 to 16 run automatically on the first start and cannot be reversed. `tierwyn update` does not make a backup: use **Database Backups** in Settings, or copy the database file while Tierwyn is stopped.
- **Cursor is now part of Grok Build.** Existing Cursor chats, settings, schedules and templates move to Grok Build automatically. Models Grok Build does not recognise become `grok-4.6`, the `-fast` variant is dropped, and the reasoning effort in an old Cursor model name is carried over to chats, timers and spawn templates (not to scheduled jobs, drafts or handoffs).
- **Grok Build may ask for trust.** Projects that use its unified model list need **Trust repository configuration** turned on in Edit Project before Grok Build starts.
- **Update your remote hosts.** Custom sandbox needs a current node: run `tierwyn node update` on each host. Older nodes refuse with `node_update_required`.
- **Scripts that turn on Coordinators for agents other than Claude Code** must send the new confirmation phrase, `allow other coordinators`.

### Added
- **Chat hotkeys.** `Alt+I` focuses the message input, `Alt+M` opens the model picker, and `Alt+V` starts or hangs up the voice call.
- **Assistants:** private helpers that each live in their own sealed folder with one ongoing chat. They see nothing else unless you grant read-only access to a project, and you control their internet access, local network rules and a list of allowed sites. They run on Claude Code, Codex, Pi, Antigravity or DeepSeek, and need a host with sandbox networking.
- **Hands-free voice calls:** talk to a chat and hear its replies. Keep one call live and up to two on hold, switch microphone or speaker mid-call, use push-to-talk (on a phone, swipe up to lock a longer recording) or headphones mode, and rejoin after a page refresh or a server restart. You can choose the model that answers.
- **Model fallbacks:** set an ordered list of backup models for background jobs, compaction, spawn roles and scheduled jobs. When a chat hits a confirmed usage limit, it can resume by itself after the reset, or you can pick **Continue with …** to carry on with another model.
- **Coordinator plans:** Coordinators can propose ordered plans with a brief for each step, attach notes, and follow their own standing rules. An optional check can auto-approve a request that carries a note.
- **Compaction you can see:** `/compact` in Pi now runs Pi's own compaction, and compaction appears in the transcript.
- **DeepSeek:** messages sent mid-turn now reach the running agent (`DEEPSEEK_STEER=0` turns this off), the session continues when you switch between DeepSeek models, and DeepSeek can be chosen for background tasks such as summaries.
- **Grok Build:** shows its full model list across providers, with the reasoning effort levels each model supports.
- **Direct LLM:** choose a different model for each use, with suggestions from the provider, including Gemini.
- **Sandbox info bar** above the message box shows what the chat can reach; select it to open the permissions.
- **Turn details** now include file changes made by shell commands and scripts. In a shared checkout these may come from another agent.
- **Agent Spawn cards** show the agent, its task and its live status.
- **Unified "Needs you" inbox:** one header bell and modal now collect every item that needs your attention across regular projects, Coordinators, and Assistants — including waiting prompts, spawn approvals, stopped chats, failed handoffs (with recorded summariser errors), errored delegates, failed timers, failed schedules, stale tasks, and Coordinator cards/plans — without duplicating items across grants and without requiring a Coordinator to be enabled. It replaces the Coordinator-only Needs you list.
- **Per-project custom sandbox (file masks):** projects now offer a fourth **Custom** sandbox mode alongside Default, On, and Off, on both hub and remote-host (`tierwyn node` with `sandbox_masks`) projects. Operators can mask sensitive files and folders inside the project checkout (with `*.example`, `*.sample`, `*.template`, and `.git/` exempt), edit remote masks even while a host is offline, see live warnings for git-tracked matches in Edit Project and the sandbox access modal, and switch between Custom and other modes without losing saved rules. Outdated remote nodes fail closed (`node_update_required`) rather than falling back to plain On.
- **Controlled network for Custom projects:** optionally cut a project's agents off the host network on both hub and remote-host (`tierwyn node` with `sandbox_net` and network-namespace support) projects, with separate Internet and Local network switches, Allowed sites, host/port rules for that host's LAN (always blocking the host's own addresses and the hub's private address), and a Test button. Sessions that cannot enforce the rules do not start. Built-in model hosts under Internet Off cover Claude Code, Codex, Pi, Antigravity, DeepSeek, Kiro, Kimi Code, Qwen Code, KiloCode, OpenCode, and GitHub Copilot (other stdio agents such as Grok Build and Hermes can run with explicit Allowed sites; OpenClaw is refused under a controlled network).
- **Custom sandbox workflow improvements:** opt-in **Allow hub plugins** toggle under Internet Off (on remote hosts, **Allow hub plugins and MCP**, blocking hub-placed MCP servers unless opted in; with warning and typed confirmation, respecting each chat's capability profile), **Custom** sandbox option in Create Project (saved atomically on create, then opens Edit Project), saved transcript notices when the controlled-network bridge blocks a host (surviving remote reconnects), and an **Add common secret masks** starter button in Edit Project. File masks are limited to 64 entries of up to 256 characters and 3 wildcards each.

### Changed
- **Super Agent is now Coordinator** throughout the app and docs. Web addresses and settings keep their old names.
- A message is labelled **Steer** only when it reaches the agent mid-turn. Agents that cannot do that, now including Hermes, show **Queue**.
- Agents are told to create git worktrees in `.worktrees/` inside the project. In a sandboxed session, writing next to the project folder (for example `git worktree add ../name`) now fails with an error instead of being silently discarded.
- **Sidebar:** Projects have their own collapsible section with a **+** button, a **Create New** menu sits in the header, and Grok Bots now appear at the end of the Assistants section.

### Removed
- The separate Cursor agent (see Upgrade notes).
- The importable `cursor-usage` plugin. Grok Build's built-in usage card shows its quotas. If you installed it, delete it under Settings → Plugins: it does not match Grok Build chats, and its stored key and settings have moved to the retired `grok-build-usage` id.

### Security
- The development web server stays on this machine when `AUTH_DISABLED=true`. Before, it accepted connections from the network and exposed an API with no login.

### Fixed
- **Models with chat history can be deleted.** They are retired, and come back if you add them again. Models a provider no longer offers also leave the lists.
- **Sandboxed agents can read the files their own plugin calls produce**, such as generated images.
- **Read-aloud recordings** no longer speak Markdown symbols, and more provider quota errors (including Z.AI) are recognised as usage limits.
- **Kokoro speech:** one very long read-aloud no longer blocks all other speech for minutes; interactive playback is limited to 45 seconds of processing.
- **Server crash when a sandboxed agent dropped a connection:** a Coordinator that hung up mid-request on its sandbox network bridge could restart the whole server.
- **One failed request can no longer stop the server.** An unexpected error now returns an error for that request, and running chats carry on.
- **Stop during start-up** now stops the agent instead of leaving its process running and the chat listed as live.
- **Long-running and resumed agents** no longer lose access to spawning, schedules and plugins with "unauthorized" errors when you message them.
- **DeepSeek:** a message sent right after a turn ended no longer gets an empty reply, and MCP servers that need secrets now receive them.
- **Sandboxed sessions** can read files you attach, Kilo Code stays signed in, and Antigravity signs in using a file-based token (sign in again if it asks).
- **Claude Code login:** when chats run on a stored token but the CLI's own login is missing, Settings now offers **Log in CLI**.
- **Coordinator** no longer reports work as finished while the agent is still between messages, and refuses file paths containing line breaks.
- **Pending timers** refresh after the browser reconnects.
- **Adding a remote host:** the agent choices you pick are now applied to the enrolment command.
- **Allow Coordinator access** on a remote host always looked off, could not be turned off again, and left that host's projects greyed out when choosing what a Coordinator can access. Check this switch on each host after updating: it may already be on.

## [0.3.1] - 2026-12-12

### Changed

- Super Agent settings are now grouped into separate cards, so each set of options is easier to find and manage.

## [0.3.0] - 2026-12-12

### Added
- **Super Agent (Overseer)**: an optional supervising agent that reads granted projects, searches history and memories, and proposes work as approval cards that you review, edit, approve or reject before anything is dispatched.
  - Settings → Super Agent: project exposure and grants, path masks, limits, timing, and support for several Super Agents with a per-agent model picker.
  - Per-host opt-in for remote host projects.
  - A **Needs you** modal and header chip collect pending cards, stuck work requests, errored children and stale tasks. It also has a compact mobile entry.
  - Super Agents get a dedicated group at the top of the sidebar, with status, kill switch and disabled states. A disabled Super Agent is hidden and its composer is locked.
  - Prompts that a Super Agent starts carry a "requested by" label, and settle/approve cards appear inline in the Super chat.
  - Hybrid context with compaction at 100k tokens, plus self-search and transcript-tail tools. Idle and tail settings are per agent.
  - New per-agent `autoApproveWorkRequests` setting (off by default). It immediately dispatches work requests that the operator explicitly asked for.
  - Non-Claude Super Agents (Codex) are available behind a toggle that requires typed confirmation. Pickers are filtered to supported agents.
- Remote hosts support read-only file grep, so a Super Agent can search remote projects.
- Glass interface skin with an appearance toggle, and a true-black OLED theme option.
- In-place plugin upgrade and downgrade. Vault credentials, enabled state and invocation history are kept, and the plugin rolls back if activation fails.
- A memory rule suggestion can be promoted to a global rule preset. The preset editor is prefilled from the suggestion.
- The file modal opens safe extensionless and allowlisted dotfiles (such as `.gitignore`) as plain text.
- Gemini image plugin: adds the Nano Banana 3 model and raises the capability timeout to 600s.
- The feature-wave idle stop threshold is now configurable.
- The Usage panel splits the context breakdown into tabs, and the panel now scrolls.

### Changed
- Claude Code: in auto mode, actions the mode cannot check now raise permission cards instead of being decided silently.
- The Firecrawl plugin now uses the Firecrawl v2 API.
- Improved rule preset editor layout.

### Fixed
- Removed a freeze of two minutes or more after server boot during model discovery.
- Claude Code context usage now uses the context window that the CLI reports.
- Timeline tooltips now show dates.
- Contrast fixes: glass-skin labels, the active recordings tab, and conversation text.
- The transcript stays sharp behind the Usage panel in the glass skin.
- Memory row actions wrap and stack below the text at every width.
- Git compare branch pickers fit on phones.
- The git name dialog uses the standard modal styling.
- The header menu button no longer gets cut off by horizontal overflow.
- The connection status icon has a fixed position in the topbar.
- The Super Agent exposure table no longer overflows on narrow screens.

### Security
- Super Agents always run in a dedicated sandbox with:
  - no direct network access, only an allowlisted egress proxy for each agent;
  - an isolated, credentials-only home directory;
  - read-only access to granted projects, with masks applied;
  - hard denial of hub-sensitive paths.
- At launch, planted agent configuration is wiped from the Super Agent workspace (`.claude/`, `AGENTS.override.md`, `.agents/`, `CLAUDE.local.md`).
- Super Agent lockdown turns off provider-native tools. Codex fails closed when native MCP servers are configured.
- Card approval is cookie-only by default (with an opt-in per-agent auto-approve toggle for operator-asked work requests). Work-request dispatch is serialized, with quota floors, daily self-caps and quote checks on operator intent.

## [0.2.0] - 2026-12-05

### Added
- Remote Hosts: choose which agents and models each host offers, rename a host by clicking its card title, and see the detected hostname under the configured name.
- Per-turn Gantt timeline for a conversation and all its descendants.
- Branch and worktree management: modals to delete branches and remove worktrees, with guard warnings. These also work on projects bound to remote hosts.
- Memories modal: multi-select bulk actions, search across the whole tab, consistent row actions, and a pinned header with a scrolling list.
- Search box for the MCP server registry in Settings.
- Interval schedules accept an optional time of day. Runs stay on the same clock time across DST changes. Supported in the UI, in agent-created jobs, in operator edits, and in schedule packs.
- New plugins: `gemini-music` (Google Lyria music generation) and `gemini-video` (Gemini Omni video generation).
- Interactive login for Kiro and Kimi (device flow) and Antigravity (paste-back code), on the hub and on remote hosts. Kimi adds a region picker (global kimi.ai or mainland kimi.com).
- Claude Code:
  - Context-usage breakdown in the Usage panel.
  - Send a running helper to the background.
  - Native compaction now shows in the transcript and in the context %.
  - Live slash-command list that includes MCP skills and project `.claude/skills`.
  - Per-turn `auto` permission mode.
  - Soft interrupt that stops the turn without ending the session.
  - MCP needs-auth chip that explains `claude mcp login` and Reconnect.
- Codex:
  - Per-turn reasoning effort up to `max`.
  - Live context % during a turn.
  - Native helper snapshots.
  - `requestUserInput` shown as question cards.
  - Skills in the command picker.
  - Live MCP status chip.
  - Native `/compact` with compaction cards.
  - Write-through install of MCP servers into native config.
- GitHub Copilot: new ACP transport (now the default) with permission cards and soft cancel. Registry MCP servers can now be injected.
- Antigravity: new ACP transport with permission cards and soft cancel, `xhigh`/`max` effort, and helper snapshots.
- OpenCode and KiloCode: moved to the ACP transport, with context %, permission cards, and child-session helpers.
- Cursor:
  - Context % and per-category context breakdown.
  - Per-turn effort.
  - Per-turn `--plugin-dir` option.
  - Skills from `~/.agents/skills` and the plugin skill cache.
- Hermes: messages can be injected mid-turn, "allow for session" labels on approvals, `delegate_task` helpers, and per-conversation reasoning effort.
- Qwen Code: plan, auto-edit and auto modes, with plan cards and task helpers.
- Grok Build: `plan` and `acceptEdits` permission modes.
- Kiro: live MCP status chip.
- Kimi Code 2.x: plan mode, relabelled yolo/auto modes, and a native MCP viewer with write-through.
- OpenClaw: `xhigh`/`adaptive`/`ultra` thinking levels and composer effort.
- Composer: a non-default Permission Mode is highlighted, and active overrides show on the `+ More` button and on the closed mobile bar.
- New Conversation modal: prompts to pick a roster when creating a depth-0 conversation without one selected, and labels the field `Delegation template / Roster` across conversation modals.

### Changed
- Claude Code:
  - Agent SDK upgraded to 0.3.332.
  - The `claude` on PATH is used when it is at least the bundled version.
  - MCP servers are delivered through the SDK `initialize` step, falling back to argv for older CLIs.
- OpenClaw turns go through the running Gateway and fall back to `--local` when no Gateway is listening.
- Kiro ACP client upgraded to V3.
- Copilot seeds only the Fusion model and no longer probes for models over ACP.
- Permission Mode now sits at the top of the `+ More` menu. The attachment strip sits above the model picker on desktop and in the mobile sheet.

### Fixed
- Cursor:
  - Fatal exits with no result now end the turn as an error.
  - Model rejections are now shown instead of a silent empty turn.
- Pasted attachments backed by a local file are kept in conversation drafts.
- Subagent timeline layout works on mobile and in landscape.
- Remote host cards prefer the hub-configured name over the detected hostname.
- Seeding skips a profile whose agent and model are already held by another profile id.
- Memories modal no longer flickers or shows empty tabs when switching tabs, and rows no longer shrink.
- Antigravity login detection trusts agy's newest log over the marker file.
- Antigravity no longer reports duplicate file changes, and effort is now wired on the ACP path.
- Prompt options:
  - No longer reset before the first send.
  - Cleared defaults now apply correctly.
  - Mid-turn and live model switches now pick them up.
- Antigravity's terminal sandbox is locked mid-turn and kept across sends.
- Interaction cards wrap long text and show an Approval or Question header.
- Kimi, Qwen and Kiro restore the conversation's mode after a per-turn permission override.
- Codex:
  - A parked session is closed and restarted when effort changes.
  - A parked session keeps its effort when a prompt omits it.
- A conversation permission change now replaces the Claude Code per-turn override.
- Claude Code:
  - The live command list is ignored when the picker shows a different agent.
  - Zero-token task-notification results are ignored.
- Interval schedules keep their time of day across DST gaps.
- `tierwyn node setup` fails fast when no systemd user session is available.

### Security
- Permission changes fail closed:
  - If a tighter mode cannot be applied live, the in-flight turn is stopped.
  - If an ACP agent cannot leave an elevated mode, its process is killed.
  - Adapters that cannot apply a policy now raise an error instead of continuing silently.
- ACP auto-allow, unknown ACP methods, and unrecognised Codex server requests are now rejected.
- Pi is treated as bypass-only and is no longer listed as permission-capable.
- Removing a Codex MCP entry refuses a symlinked config, and each project gets its own `CODEX_HOME`.
- Login processes no longer open a browser on the host, and Kiro, Kimi and Antigravity login banners are redacted.
- Deleting a worktree that has another worktree nested inside it is refused.

## [0.1.2] - 2026-11-22

### Performance

- Replaced `O(C × E)` correlated subqueries in `listCheckpoints()` with a two-query `O(E + C log P)` match, eliminating multi-second main-thread event-loop freezes on long conversations with hundreds of checkpoints (e.g. 19.2 s → 43 ms on a 348-checkpoint chat).
- Added an indexed pre-check in `upsertDiscoveredModels()` so model discovery skips full `events` table scans when no enabled discovered models are stale, cutting post-restart boot discovery freezes on large databases.

### Fixed

- Added a 5 s `AbortController` timeout, `cache: 'no-store'`, and non-OK response guard to `auth.session()` so stalled `/auth/session` checks abort and retry cleanly instead of hanging indefinitely on the `INITIALIZING…` splash screen.
- Removed the no-op `fetch` pass-through listener from the PWA service worker (`sw.js`) so refreshes no longer block on service worker boot or stalled sockets (push notifications remain unchanged).
- Updated the `tierwin` npm alias package (`0.1.1`) to depend on `tierwyn >=0.1.0`.

## [0.1.1] - 2026-11-22

### Fixed

- Setup run via `npx tierwyn` failed to install npm-based agents (pi, kilocode, codex, …) with `EACCES` when Node lives in a root-owned prefix (e.g. NodeSource under `/usr`). npx exports `npm_config_prefix`, which made the installer skip its `~/.npm-global` fallback; it now checks the effective prefix is writable.
- npm launcher text: Linux-only (bash + systemd), not macOS; "meta-harness" spelled consistently.

## [0.1.0] - 2026-11-22

### Added

Initial public release of Tierwyn: a single-operator meta-harness for driving multiple local AI coding agents from a web browser.

#### Core Runtime & Adapters
- Multi-adapter architecture supporting 15 CLI coding agents (Claude Code, Pi, OpenCode, KiloCode, Antigravity, Cursor, Hermes, Codex, Grok Build, Kiro, Qwen Code, OpenClaw, Kimi Code, GitHub Copilot, and DeepSeek), plus the Grok Bot desktop app.
- Normalized event streaming over WebSocket for messages, tool executions, file edits, thinking blocks, and process statuses.
- Live session steering: inject prompts mid-turn into active agent processes or queue follow-ups, with cross-device live timer updates and idle-safe draft sync.
- Interaction modes: `bypass`, `questions` only, or full `prompt` mode for per-tool approval gates.
- Per-conversation and per-role effort/thinking level controls tailored to supported adapters.
- Hub-local interactive agent login and a catalogue UI with bulk enable, enabled/total model counts, context window resolution, and mobile drill-down navigation.

#### Cross-Agent Delegation, Helpers & Automation
- Cross-agent spawn tree allowing agents to delegate sub-tasks to designated roles with structured handoffs, configurable depth/caps, and upstream one-shot completion notifications.
- Native CLI helper tracking with a dedicated Helpers modal (tree view, inner messages, run summaries, and stop controls) for Claude Code and Grok Build.
- Scheduled jobs engine supporting one-shot and recurring intervals with pipeline stages and context passing.
- Artificial Analysis catalogue cache and role "use when" suggestions in the template editor.
- Loopback-only `/agent/help` documentation endpoints and error help hints for agents.

#### Search, Workspace & Media
- Command palette with per-conversation message search and project-scoped sidebar search (including terminal helper snapshots with jump-and-highlight).
- Find-in-transcript bar with word, regex, and case-sensitive modes.
- Agent conversation history search API with per-project scope overrides and tighter scope caps for sandboxed and remote agents.
- File modal with an image album viewer (filmstrip, swipe navigation, preloaded transitions) and GitHub-style alert callouts.
- Nightly retention trimming of old tool output (`toolResultTrimDays`).

#### Isolation, Security & Remote Execution
- Bubblewrap (`bwrap`) sandbox support for local CLI processes with 6-tier configuration precedence and a sandbox audit pill.
- Remote host agent daemon (`tierwyn node`) with release version reporting and host unbind on delete, plus an optional dedicated hub-user install for filesystem isolation.
- Operator rules and project memories with FTS5 keyword recall.
- Hardened cookie-based authentication (Argon2 password hashing, HMAC session secret, session floors), CSRF origin checks, request body size limits, and frame headers.

#### Installer & Updates
- `tierwyn` CLI installer (`curl | bash`, `tierwyn setup|doctor|update|restart|logs`) with an explicit HTTP/HTTPS access menu and plain-HTTP cookie diagnostics on the login screen.
- npm launcher: `npx tierwyn` or `npm install -g tierwyn` (alias `tierwin`) runs the same installer CLI.
- Release channels: `stable` (default) follows the newest `vX.Y.Z` tag, `edge` follows `main` (`tierwyn channel stable|edge` or `TIERWYN_CHANNEL=edge`); stable never downgrades a checkout.
- Remote nodes start on enroll, connect within ~10 s of the operator clicking Trust, and survive reboots (systemd linger).
- Ubuntu 24.04 bwrap support: setup installs bubblewrap and an AppArmor profile mirroring 26.04's `bwrap-userns-restrict` (capabilities dropped inside the sandbox).

#### Voice & Capabilities
- Local speech-to-text dictation via `whisper.cpp` with model management and Fast/Slow enhance modes.
- Text-to-speech integration with local Piper and Kokoro TTS sidecars.
- Built-in plugin capabilities including Firecrawl web search/scraping and Gemini media/audio generation.

[unreleased]: https://github.com/tierwyn/tierwyn/compare/v0.1.1...HEAD
[0.1.1]: https://github.com/tierwyn/tierwyn/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/tierwyn/tierwyn/releases/tag/v0.1.0
