# Agent Adapters: Architecture, Capabilities & MCP Reference

The operator and developer reference for how Tierwyn integrates and runs local coding agents: process model, resume, steering, permissions, per-message prompt options, MCP/web capability, and failure modes.

> [!NOTE]
> Source of truth is code, not this page. The capability sets live in `packages/shared/src/profiles.ts` (`PERMISSION_CAPABLE_ADAPTERS`, `LIVE_INJECT_ADAPTERS`, `SOFT_CANCEL_ADAPTERS`, `HARD_STOP_ADAPTERS`, `HOLD_OPEN_FOLLOWUP_ADAPTERS`, `IMAGE_CAPABLE_ADAPTERS`, `SLASH_COMMAND_CAPABLE_ADAPTERS`, `BARE_PROMPT_ADAPTERS`) and per-message options in `packages/shared/src/promptOptions.ts` (`PROMPT_OPTIONS_BY_ADAPTER`). If this page and those sets disagree, the sets win.

---

## 1. Architectural overview

- **No vendor API keys in Tierwyn.** Every model call goes through the agent's own locally installed and authenticated CLI/SDK. (The Direct LLM sidecar profiles are a separate, opt-in feature.)
- **Local child processes.** Agents run under Tierwyn's UID with an env built by `buildChildEnv()` (`apps/server/src/childEnv.ts`). It always deletes `PORT`, `HOST`, `SESSION_SECRET`, `OPERATOR_PASSWORD_HASH`, `TIERWYN_PLUGIN_VAULT_KEY`, plus every plugin-declared credential key. `TIERWYN_LISTEN_PORT` is deliberately **kept**; the delegation/schedule preamble curls need it.
- **Normalised events.** Every wire format (SDK message objects, stream-json, JSON-RPC/ACP notifications, JSONL, CDP replica reads) is mapped to `NormalisedEvent` (`packages/shared/src/events.ts`) and fanned out by `SessionHub`.
- **Contract.** Adapters implement `AgentAdapter` from `packages/shared/src/adapter.ts` and are registered at boot. The registry holds **15** agent types: 14 CLI types in `apps/server/src/adapters/registerAll.ts` (13 distinct implementations; `kilocode` is `OpenCodeAdapter` with `bin: 'kilo'`, `~/.config/kilo` and `~/.local/share/kilo/kilo.db`), plus the Grok Bot desktop app (`grok-bot`) registered separately in `index.ts`.

---

## 2. Execution models

| Model | Adapters | Process lifetime | Transport |
|---|---|---|---|
| **A. ACP over stdio** | `grok-build`, `hermes`, `kiro`, `qwen`, `kimi`, `opencode`, `kilocode`, `antigravity`, `copilot` | One process per session, reused across turns | JSON-RPC (Agent Client Protocol) |
| **B. Other long-lived JSON-RPC** | `codex`, `pi`, `deepseek` | One process per session, reused across turns | Vendor JSON-RPC |
| **C. Stream-json stdin, held open** | `claude-code` (SDK), `antigravity` (legacy `print` transport) | One process per session; each turn is a new stdin line | NDJSON in/out |
| **D. Spawn per turn** | `openclaw`; `copilot` (read-only turns / `jsonl` fallback), `opencode`/`kilocode` (`json` fallback) | Fresh process per message, exits at end of turn | stdout JSON / JSONL |
| **E. CDP attach** | `grok-bot` | Tierwyn never launches it; attaches to a running app | Chrome DevTools Protocol |

> [!IMPORTANT]
> "Turn done" and "session done" are different. In models A–C a `status: done` ends the **turn**; the adapter's `'end'` event fires only when the child actually exits or `stop()` runs. Codex is explicit about this: `turn/completed` never emits `'end'`.

### A. ACP adapters

| Adapter | Spawn argv | Notes |
|---|---|---|
| `grok-build` | `agent acp`, or `grok [--sandbox <profile>] agent stdio` when `agent acp` does not return the merged catalogue | Session launch matches model discovery. `--sandbox workspace` or `--sandbox strict` is a grok flag and is not passed to `agent acp`. Does **not** send the ACP `initialized` notification (grok logs a decode error for it). Effort/yolo travel in `_meta` on `session/new`/`session/load`/`session/set_model`. The former `cursor` adapter was removed; those models appear under `grok-build` (migration 9 remapped old ids). Per-turn `permissionMode`: `plan` calls `session/set_mode { modeId: 'plan' }` and restores `'default'` after the turn; `acceptEdits` auto-approves edit/write/create permission requests for that turn while still prompting for other tool kinds. |
| `hermes` | `hermes [--yolo] [--reasoning <effort>] acp` | `--yolo` and `--reasoning` are top-level flags (must precede `acp`); changing either respawns and resumes. Not live-inject: the adapter reads queued messages only after the turn ends. Supports soft cancel, `allow_session` permission cards, and `delegate_task` Path B helper grouping. |
| `kiro` | `kiro-cli acp` | Spawned `detached` on the Kiro V3 engine (`kiro-cli 3.5.0`). `--effort` and `--trust-all-tools` are **not** passed on argv (they pin V2 and are rejected on V3). Passes `_meta.kiro.{modelId,effortLevel}` on `session/new`; updates model and per-turn effort in-place via `session/set_config_option` (`model`, `effortLevel`, falling back to `session/set_model` on V2 / `-32601`). `trustAllTools` auto-approves permissions (and toggles/restores session mode) for that turn without respawning. `_kiro.dev/*` vendor notifications are gated to V2; `_kiro/mcp/status` feeds `mcpStatus()` (`MCP_LIVE_STATUS_ADAPTERS`) and `_meta.kiro.consent` is preserved on permission replies. |
| `qwen` | `qwen --acp [-s]` | `-s` = container sandbox (see §7). Supports `default`, `plan`, `auto-edit`, `auto`, and `yolo` modes via `session/set_mode`. `sessionUpdate: 'plan'` renders a `Plan` tool card + markdown checklist `tool_result`; `task` tool calls inject `subagent_type` for Path B helper grouping. |
| `kimi` | `kimi acp` | Spawned `detached` (Kimi 2.x). Supports `default`, `plan`, `yolo` ("Ask when needed", auto routine edits), and `auto` ("Never ask", fully autonomous) via `session/set_mode` (gated by `availableModes`; `bypass`/`questions` prefers `auto` over `yolo`). Reuses shared `allow_session` permission labels and safe `allow_once`-first auto-allow. Native MCP config lives in `~/.kimi-code/mcp.json` / `<root>/.kimi-code/mcp.json` (project scope requires workspace trust; **never** blindly set `KIMI_CODE_TRUST_WORKSPACE=1` under `bwrap`). |
| `opencode` / `kilocode` | `opencode acp` / `kilo acp` | Spawned `detached: true` (the Go binary can SIGKILL the Tierwyn process group on fatal exit; keep it). `OPENCODE_DISABLE_PROJECT_CONFIG=1` / `KILO_DISABLE_PROJECT_CONFIG=1` stay set unless the project trusts repo config. Soft cancel, `session/request_permission` cards (`PERMISSION_CAPABLE_ADAPTERS`), live context % from `usage_update` (`usageCapabilities` `supportsContextWindow`), and registry MCP injection (`ACP_MCP_ADAPTERS`). **Not** live-inject: a second concurrent `session/prompt` errors. `_meta["opencode/child-session"]` frames map to Path A `helper` snapshots. `transport: 'json'` keeps the old `opencode run --format json` spawn-per-turn path. |
| `antigravity` | `agy acp` | Default transport (`transport: 'print'` keeps the legacy stream-json path). **Never** passes `--dangerously-skip-permissions`; `session/request_permission` uses `pickAcpAutoAllow` in `bypass`/`questions` and emits cards in `prompt`. Session modes `default` / `accept-edits` / `auto` / `plan` come from the `mode` prompt option and the conversation mode is restored after the turn. Soft cancel, `stopHelper`, held open between turns. Not in `LIVE_INJECT_ADAPTERS`. |
| `copilot` | `copilot --acp --no-auto-update --disable-builtin-mcps --deny-tool …` | Default via `registerAll` (`TIERWYN_COPILOT_TRANSPORT=jsonl` reverts; `readOnly` tool-policy turns still use JSONL). Probe on `copilot 1.0.114`: permission cards, `session/cancel` (process survives) and `usage_update` work; a concurrent second `session/prompt` **cancels** the first, so copilot is soft-cancel + permission-capable but **not** live-inject. `DENY_TOOLS` still applies. |

Handshake: `initialize` (advertising `clientCapabilities.subagents: {}`) → `session/new` (fresh) or `session/load` (resume), both with `{ cwd, mcpServers: [] }` → `session/set_model` (or `session/set_config_option` on Kiro V3) → `session/prompt`. Output arrives as `session/update` notifications (`agent_message_chunk`, `agent_thought_chunk`, `tool_call`, `tool_call_update`, `available_commands_update`, `subagent_update`, `plan`, …). Tool gates arrive as the server→client request `session/request_permission`.

- **Shared transport:** `opencode`, `kilocode`, `antigravity` and `copilot` use `apps/server/src/adapters/acp/client.ts` (`AcpStdioClient`): JSON-RPC 2.0 stdio framing, concurrent pending-request map, server→client `onRequest`, optional `detached` process group, `extraEnv`, and clean shutdown. The five older ACP adapters keep their own `acp.ts`.
- **Subagents & `stopHelper`:** The original five ACP adapters share `apps/server/src/adapters/acp/subagents.ts` (`ACP_CLIENT_CAPABILITIES`, `AcpSubagentTracker`). `subagent_update` notifications map to Path A `helper` events, and `stopHelper(taskId)` sends `session/cancel` for the child `sessionId` — throwing `helper_not_cancellable` unless the helper advertised `capabilities.cancel === true` (and `no_live_query` when no live ACP client exists).
- **Resume:** `session/load` replays history as `session/update` notifications. Adapters suppress those replays until `sendPrompt()` sets `_accepting`, so the old transcript is not re-emitted into Tierwyn. `session/load` leaves the model unset on hermes/kiro/kimi, so every adapter follows it with `session/set_model` (or `session/set_config_option` on Kiro V3).
- **Stop:** soft. `interruptTurn()` sends `session/cancel` and the ACP process survives (`SOFT_CANCEL_ADAPTERS`).
- **Kiro gotcha:** `kiro-cli` deserialises `mcpServers` as a `Vec`, not a map. Sending `{}` breaks `session/new`, so it must be `[]`.

### B. Long-lived JSON-RPC (non-ACP)

- **`codex`**: `codex app-server [effort args]` (protocol target: codex-cli `0.171.0`). One thread per conversation (`thread/start`, then `thread/resume`). Each prompt is one `turn/start`, carrying per-turn reasoning `effort` (`low` / `medium` / `high` / `xhigh` / `max`; spawn `-c model_reasoning_effort=` stays the `review/start` default; changing effort on a parked session reaps and resumes). A mid-turn steer is `turn/steer` with `expectedTurnId`. When `interactionMode !== 'bypass'`, approvals and `item/tool/requestUserInput` arrive as server→client RPCs (see §3). The sandbox policy binds at thread creation, so changing it starts a **new** Codex thread. **Helpers & context:** `subAgentActivity` items map to path-A `helper` events (surviving between-turn mapping resets; no `stopHelper`), and `getLiveContextWindowUsage()` reports live context % mid-turn from `thread/tokenUsage/updated`. **Skills & commands:** `listCommands()` surfaces built-in `review` and native `compact` (`thread/compact/start`, with `contextCompaction` rendered as a `Compact` tool card) plus enabled skills from live `skills/list` (refreshed on `skills/changed`) or filesystem scan (`$CODEX_HOME/skills`, `~/.agents/skills`, `/etc/codex/skills`, project `.agents/skills`); invoking a skill sends `$<name>` text plus a `{type:'skill', name, path}` input item when the path is known (falling back to `$<name>` text only).
- **`pi`**: `pi --mode rpc …`. Bypass-only (not in `PERMISSION_CAPABLE_ADAPTERS`): stock Pi has no permission prompts, so `prompt` mode rejects it at send/spawn. In `bypass`/`questions` a `permission_request` (if a Pi extension emits one) is auto-replied `allow` with no card. The conversation composer effort maps to `--thinking <low|medium|high|xhigh|max>` (binds at spawn, so a change respawns). A steer is an RPC prompt with `streamingBehavior: 'steer'`: pi delivers it after the current tool calls and before the next LLM call. Sessions live under `~/.pi/agent/sessions`. Changing thinking/tools options restarts the process and resumes by session path. `/compact` sends Pi's `compact` request between turns; `compaction_*` frames become `compaction` events.
- **`deepseek`**: `dsh --profile sdk`. `reasoningEffort` binds at `initialize`, so changing it respawns. Conversation-level effort accepts `low`, `high`, `max` (live-verified against `deepseek-official/deepseek-chat`; dsh rejects `medium` and `xhigh`). Native `subagent.started` / `subagent.finished` notifications map to path-A `helper` events (`running` → `completed` / `stopped` / `failed`); there is no `stopHelper`. Held open between turns (`HOLD_OPEN_FOLLOWUP_ADAPTERS`) because dsh treats a reused native id as an on-disk collision. Live inject (`LIVE_INJECT_ADAPTERS`): a bundled import-free cordis plugin (`apps/server/src/adapters/deepseek/steer-plugin/`) is passed as an absolute `--patch` overlay (not written under `~/.dsh`); mid-turn operator text goes as `session/query` `/steer` without waiting for `turn/end`, while idle follow-ups stay sequential `session/prompt`. Set `DEEPSEEK_STEER=0` to disable. Sessions are persisted in `.dsh/sessions/<slug>/<sessionId>` and resumed via `session/resume` on respawn. Reasoning chain-of-thought (`reasoning-delta` chunks) are dropped to avoid flooding the transcript. Slash commands come from `~/.dsh/skills` and `~/.agents/skills` (or per-project `.dsh/skills` / `.agents/skills`). Install: `npm i -g @deepseek-ai/dsh`. **Sidecar `oneShot`:** modes `none` and `read_only` (`read`/`glob`/`grep` only) run in a private locked-down session, verified with `dsh --dump-config` before use; see [model-fallbacks.md](model-fallbacks.md#sidecar-jobs).
  - **Multi-provider (`pi-ai`) models (`z.ai/<model>`, `openrouter/<model>`, `openai/<model>`, etc.):** Tierwyn maps `z.ai/*` profiles to `dsh` provider `zai` (lowercasing the model id) and forwards `ZAI_API_KEY`. For any non-`deepseek-official` provider not already configured in `~/.dsh/profiles/sdk/cordis.patch.yml`, `DeepSeekAdapter` automatically passes a `--patch` overlay (`~/.dsh/.tierwyn-patches/pi-ai-<provider>.yml`) enabling that provider on `id: llm-pi-ai` with ambient env-key discovery, so operators only need to set the provider's API key (e.g. `ZAI_API_KEY`) in **Settings → Agents → DeepSeek → Encrypted environment** (works locally, in `bwrap`, and on remote nodes). To override `baseURL` (e.g. standard Z.AI API `https://api.z.ai/api/paas/v4` or China `https://open.bigmodel.cn/api/coding/paas/v4` instead of the default Coding Plan endpoint), configure the provider in `~/.dsh/profiles/sdk/cordis.patch.yml` and Tierwyn will defer to it.

### C. Stream-json, held open

- **`claude-code`**: `@anthropic-ai/claude-agent-sdk` `query()` with a streaming prompt iterator. Resume is SDK `resume: <nativeSessionId>`. `bypass` maps to `permissionMode: 'bypassPermissions'`; `prompt`/`questions` map to `'default'` plus a `canUseTool` callback. That callback also routes `AskUserQuestion` into Tierwyn's question card. A per-turn `permissionMode` override replaces that baseline; when it (or `restricted`) is active in a `bypass` conversation, `canUseTool` is attached in prompt behaviour so gated tools raise permission cards instead of being silently denied. The `restricted` / `safeMode` prompt options go through the SDK `extraArgs` (`--restricted`, `--safe-mode`); `restricted` never runs under `bypassPermissions` (the CLI refuses it) and uses `acceptEdits` when nothing else chose a mode. The adapter drops to the **CLI fallback** only when the SDK cannot start (spawn/ENOENT), and only for `bypass` conversations (and tool-less `textOnly` sessions); otherwise it surfaces a clear error, because the fallback cannot gate tool permissions. Its argv comes from the pure `buildClaudeCliArgs()`: `--dangerously-skip-permissions` is added only when the conversation is bypass, no `permissionMode` override is set and `restricted` is off (the flag overrides `--permission-mode`, and conflicts with `--restricted`); otherwise `--permission-mode` is passed alone. A non-zero exit reports the last stderr line (`claude exited with code N: <line>`). Pinned to Agent SDK `0.3.340`. `permissionMode: 'auto'` sends `askWhenAutoModeCannotCheck` (not in `questions` mode), so actions auto mode could not check raise permission cards. **CLI selection:** unpackaged installs use the PATH `claude` only when its version is >= the SDK-bundled CLI, otherwise the bundled one; `TIERWYN_CLAUDE_CLI=path|bundled` forces either (packaged installs always prefer PATH). **Soft interrupt:** `interruptTurn()` calls `Query.interrupt()` (process survives; Force Steer and sourced notify use it); Stop still kills. **MCP delivery:** registry servers go over SDK `initialize` (`mcpServersDelivery`, no `--mcp-config` argv); an older PATH `claude` and the CLI fallback keep argv `--mcp-config`. **Commands:** the picker lists project `.claude/skills` and the live session list (incl. MCP skills); changes push `commands_updated` and `POST /conversations/:id/commands/reload` refreshes on demand. **Compaction:** native compaction renders as a `Compact` tool card and updates the context %. **Background helper:** the operator `background_helper` WS frame sends one running helper to the background. `GET /conversations/:id/context-usage` returns the live context breakdown.
- **`antigravity`**: `agy --input-format stream-json --output-format stream-json [--add-dir=<cwd>] [--project <id>] --print-timeout 30m [--model …] [--effort …] [--mode …] [--sandbox] [--disable-slash-commands] [--json-schema …] [--conversation <uuid>] --print=`. Context % is taken from the last `agent_response` step snapshot (`input + cache_read`), not from `result.usage`, which is cumulative tool-loop turnover. See [agent-usage.md](agent-usage.md#probe-sources-built-in).
  - `--print=` (empty) is mandatory. A bare `--print` or a non-empty one kills the process.
  - Flag order matters: `--add-dir=`/`--project` must come before `--model`.
  - On resume (`--conversation`), agy ignores `--add-dir`/`--project` and reuses the original project root.
  - Tierwyn deliberately does **not** pass `--dangerously-skip-permissions`, because the token leaks into Gemini's system prompt and causes hallucinations. Set `"toolPermission": "always-proceed"` in agy's `settings.json` instead.
  - Held open between turns (`HOLD_OPEN_FOLLOWUP_ADAPTERS`) so a follow-up does not cold-respawn. Native conversations live at `~/.gemini/antigravity-cli/conversations/<uuid>.db`.
  - This is the legacy `print` transport; the default is `agy acp` (§2 A). Effort accepts `low`/`medium`/`high`/`xhigh`/`max` (agy 1.5.19; Claude Thinking rows still reject `--effort`). `SubagentTailerSet` emits Path A `helper` snapshots here (`running` on discovery, `completed`/`stopped` on `stopAll()`).

### D. Spawn per turn

| Adapter | Per-turn argv (abridged) | Resume |
|---|---|---|
| `copilot` | `copilot -p … --output-format json --stream on -C <cwd> [--model] [--effort] (--allow-all-tools \| read-only tool list) --deny-tool … --no-ask-user --no-remote-export --no-auto-update --disable-builtin-mcps --log-level none [--attachment <p>]` | turn 1 `--session-id <uuid>`, later `--resume=<uuid>` |
| `opencode` / `kilocode` | Fallback only (`transport: 'json'`): `opencode run --format json [--variant] [--thinking] [--pure] [--agent] …` (`kilo` for KiloCode) | `--session <id>` |
| `openclaw` | `openclaw agent --json --session-id <id> -m <text> [--thinking] [--timeout]` through the running Gateway; retried once with `--local` when no Gateway accepts it | same `--session-id` every turn |

- **OpenClaw thinking:** `--thinking` accepts `xhigh`, `adaptive` and `ultra` in addition to the existing levels. `adaptive`/`ultra` live in `PROMPT_OPTIONS_BY_ADAPTER.openclaw` (`options.thinking`), not in the shared `EffortLevel` union; the conversation composer effort is the fallback when no per-message option is set.
- **Copilot MCP injection:** on the JSONL path, registry servers are written to a `0600` file under `<copilotHome>/.tierwyn-mcp/` and passed as `--additional-mcp-config @<file>` (never inline JSON on argv). `--disable-builtin-mcps` and `DENY_TOOLS` stay; the file is unlinked at turn end and in `stop()`. On default ACP they are passed on `session/new` / `session/load` instead. Copilot stays out of `EFFORT_LEVELS_BY_ADAPTER` (`auto` rejects `--effort`).

- **Prompt options** bind only to the process they are passed to. For spawn-per-turn adapters that makes them naturally one-turn-only.
- **Stop** is a hard kill (`HARD_STOP_ADAPTERS`). "Interrupt & Send" means kill, then reinject the text as the end-drain follow-up.
- **Copilot deny list** (`DENY_TOOLS`, always on, and it beats `--allow-all-tools`): `shell(git push)`, `shell(gh:*)`, `github-mcp-server`, `write(.env)`.
- **Copilot authentication:** On desktop hosts, Copilot reads credentials from the local desktop keyring. Inside a sandbox (`bwrap`) or on headless remote hosts without a desktop keyring, authentication is supplied via `COPILOT_GITHUB_TOKEN` in the encrypted agent vault (Settings → Agents → Copilot → Encrypted environment). The CLI requires a GitHub CLI OAuth token (`gh auth token`, starting with `gho_`), as Copilot's model endpoints reject raw Personal Access Tokens (`github_pat_...`). Tierwyn automatically supplies the token as both `COPILOT_GITHUB_TOKEN` and `GH_TOKEN`.

### E. CDP attach (`grok-bot`)

This adapter attaches to the **Grok Bot desktop app** (Electron, `/opt/Grok Bot/grok-bot`) over loopback CDP (`TIERWYN_GROKBOT_CDP_PORT`, default `9333`). It is not a browser tab. A lifecycle supervisor may start the app (`systemctl --user start` → `systemd-run` → detached spawn). `TIERWYN_GROKBOT_AUTOSTART=0` kills launching, including manual Start. If the port is unreachable the adapter emits `error` and then `'end'`.

- **Input:** it types into the composer with `Input.insertText` + Enter.
- **Output:** it polls the `clientPersistence` replicas. A turn is settled by the replica plus the per-Bot busy mark `[data-grok-state]`.
- **Prompt text:** `BARE_PROMPT_ADAPTERS`; no spawn/schedule preamble and no Bearer. Handoff/resume priming (plus Hostname + conversation-CWD note) applies when Settings → Grok Bot → **Allow in project chats** is on, or the conversation is under Grok Bots. With that flag off, grok-bot is hidden from other projects’ pickers and rejected server-side outside Remote Agents. The picker (and spawn roster) also hide grok-bot when `grokBotUsable` is false (only `running` / `starting`; a closed app stays hidden even if autostart could launch). Nested conversations (`parent_conversation_id` set, spawn children, manual nests, schedule-home children) are never inbound-watcher targets.

Full detail is in `CLAUDE.md` and [`grok-bot-watcher.md`](grok-bot-watcher.md).

---

## 3. Interaction (permission) modes

The global setting lives in `CompactionSettings.interactionMode` and is passed to each adapter at construction.

| Mode | Meaning | Who can run it |
|---|---|---|
| `bypass` (default) | No gates. Every tool auto-runs. | All adapters |
| `questions` | Tool gates bypassed; only question prompts (`AskUserQuestion`-style) surface as `interaction_request` | All adapters; bypass-only ones simply ignore it |
| `prompt` | Every tool gate surfaces as an `interaction_request` card | **Permission-capable only** |

**Permission-capable** adapters: `claude-code` (`canUseTool`), `codex` (approval & user-input RPCs), `hermes` / `grok-build` / `kiro` / `qwen` / `kimi` / `opencode` / `kilocode` / `antigravity` / `copilot` (ACP `session/request_permission`; copilot only on the ACP transport), and `grok-bot` (Allow once / Deny / Always allow cards; never auto-approved).

For **ACP permission cards** (`apps/server/src/adapters/acp/permissions.ts`):
- `hermes` and `kimi` format options via `formatAcpPermissionChoices()`, which maps `allow_session` to **Allow for session** (preserving explicit option names/labels when provided).
- In `bypass` and `questions` modes, `pickAcpAutoAllow()` prefers `allow_once` over `allow_session` and `allow_always` so bypass sessions never permanently mutate the agent's allowlist.
- For `kiro`, `_meta.kiro.consent` payloads attached to permission options are preserved on `permissionSelected` replies.

For **`codex`** specifically:
- Command and file-change approvals offer **Allow**, **Allow for session** (`acceptForSession`), and **Deny** (network approvals render `Allow network access: <protocol>://<host>`). Permissions (`item/permissions/requestApproval`) and MCP elicitation (`mcpServer/elicitation/request`) use their own method-specific reply shapes.
- `item/tool/requestUserInput` surfaces as **question cards** (`kind: 'question'`) in every non-bypass mode including `questions` (secret answers are never echoed into emitted events). `questions` mode auto-accepts command, file-change, and permissions gates, while still surfacing user-input and MCP elicitation cards.
- **Fail-closed:** any unknown server→client RPC receives JSON-RPC error `-32601` (never silently accepted), and `stop()` drains each parked request with its own method-specific decline shape.

**Bypass-only** adapters: `openclaw`, `deepseek`, `pi`. In `prompt` mode they are greyed out in the picker, rejected in `handlePrompt` before a session is created, omitted from the delegation roster, and rejected by `dispatchSpawn` with a 400.

> [!WARNING]
> Spawned children **always** run `bypass` internally, whatever the parent's mode. Spawn approval (`spawnApprovalRequired`) authorises the whole sub-task; it is not per-tool gating. See `SECURITY.md` § Safe mode.

Some per-message options override the mode for **one** turn:
- `permissionMode` on `claude-code`, `qwen`, `kimi`, and `grok-build`
- `yoloMode` on `grok-build`, `trustAllTools` on `kiro`, `yolo` on `hermes`
- `sandbox` on `codex`

Escalating to bypass/full access through the Claude-family `permissionMode` option is deliberately not offered.

---

## 4. Steering and stop semantics

What happens when you press Enter while a turn is running (`steerClass()` in `profiles.ts`):

| Class | Adapters | Behaviour |
|---|---|---|
| **live** | `claude-code`, `codex`, `pi`, `grok-bot`, `deepseek` | Text is folded into the **running** turn. No Interrupt & Send needed. (`claude-code` also stays in `SOFT_CANCEL_ADAPTERS` for Force Steer / sourced-notify yield.) Only these messages are labelled **Steer**; for every other agent, operator and agent-sent messages alike are **Queue**. |
| **force / soft** | `hermes`, `grok-build`, `kiro`, `qwen`, `kimi`, `opencode`, `kilocode`, `antigravity`, `copilot` | Queue, or Interrupt & Send via `session/cancel`. The process survives. |
| **force / hard** | `openclaw`, `kiro`* | Queue, or Interrupt & Send via kill + reinject |
| **queue** | anything else with catalogue `steer: false` | Delivered after the turn ends |

\* `kiro` (like `opencode`, `kilocode`, `antigravity` and `copilot`) is in both the soft and hard sets. `forceMechanism()` checks soft first, so they soft-cancel.

> [!NOTE]
> Antigravity, OpenCode, KiloCode and Copilot are **not** live-inject: a concurrent second `session/prompt` errors (opencode/kilo) or cancels the first (copilot). Mid-turn they take the soft `session/cancel` path, then the follow-up runs as a new turn.

---

## 5. Per-message prompt options

The "+ options" menu is driven by `PROMPT_OPTIONS_BY_ADAPTER`. Values are sanitised by `sanitisePromptOptions()`: a string value starting with `-` **throws** (argv-injection guard), and the first choice of every select is the neutral "emit no flag" default.

| Adapter | Options (→ flag / field) | Binding |
|---|---|---|
| `claude-code` | `jsonSchema` (`--json-schema`), `disableSlashCommands`, `maxTurns` (1/3/5/10), `permissionMode` (manual/acceptEdits/plan/dontAsk/auto), `restricted` (`--restricted`), `safeMode` (`--safe-mode`) | Per SDK query; `restricted`/`safeMode` use SDK `extraArgs` (`--restricted` / `--safe-mode`) |
| `antigravity` | `mode` (`plan` / `accept-edits`), `sandbox` (`--sandbox`), `jsonSchema`, `disableSlashCommands` | ACP: `session/set_mode` for this turn, restored after. Print fallback: new agy process, context preserved. `plan` is a bias, **not a hard gate** |
| `copilot` | `mode` (`plan` / `autopilot`), `effort` (needs a pinned model, not `auto`), `toolsPolicy` (`readOnly` → view/grep/glob), `assistedApproval` (JSONL only) | This turn only |
| `opencode` / `kilocode` | `variant`, `thinking`, `pure` (no plugins), `agent` | This turn only, and only on the legacy `json` transport; ignored on default ACP |
| `openclaw` | `thinking` (`low`…`xhigh`, `adaptive`, `ultra`), `timeout` (120–1800 s) | This turn only |
| `codex` | `sandbox` (`read-only` / `danger-full-access`) | New Codex thread |
| `pi` | `thinking`, `toolsProfile` (`readOnly` / `none`) | Respawn, resumes by session path |
| `deepseek` | `reasoningEffort` (`low` / `high` / `max`; `medium` and `xhigh` are rejected by dsh) | Respawn (binds at `initialize`), resumes by native id |
| `grok-build` | `sandbox` (`workspace` / `read-only` / `strict`), `reasoningEffort`, `yoloMode`, `permissionMode` (`plan` / `acceptEdits`) | `sandbox` restarts grok (resumes via `session/load`); `reasoningEffort`/`yoloMode` go via `_meta`; `plan` calls `session/set_mode` (restores `'default'` after turn); `acceptEdits` auto-approves edit/write/create permission requests for that turn |
| `kiro` | `effort`, `trustAllTools` | In-place on V3 (`session/set_config_option` for effort; per-turn auto-approve / session mode for `trustAllTools`), no respawn |
| `hermes` | `yolo` (conversation-level effort uses `--reasoning <effort>`) | Respawn, resumes by native id |
| `qwen` | `permissionMode` (`default-strict` / `plan` / `auto-edit` / `auto` / `yolo` via `session/set_mode`), `sandbox` (`-s`) | Next prompt; the ACP session persists |
| `kimi` | `permissionMode` (`default-strict` / `plan` / `yolo` [Ask when needed] / `auto` [Never ask]) | Next prompt; the ACP session persists |
| `grok-bot` | none | - |

---

## 6. MCP, web and vision

### 6.1 MCP handling per adapter

| Adapter | What Tierwyn does | MCP in practice |
|---|---|---|
| `claude-code` | Normal turns pass **no** `settingSources`. The SDK then loads user/project/local settings like the CLI does, so `~/.claude.json`, `.mcp.json`, plugins and claude.ai-managed servers are all live. `oneShot()` and `textOnly` (priming summariser) sessions pass `settingSources: []`, `strictMcpConfig: true`, `mcpServers: {}`; the CLI fallback's text-only path passes `--strict-mcp-config`. The `safeMode` option disables MCP for one turn. | **Full** |
| `copilot` | Always passes `--disable-builtin-mcps`, and denies `github-mcp-server` by name. Selected registry servers go via `--additional-mcp-config @<0600 file>` (§2 D). | **Registry + user servers** (`~/.copilot/mcp-config.json`) |
| `codex` | Injects selected registry servers (`stdio`, `http`) via `-c mcp_servers.*` with `env_vars` / `env_http_headers` indirection; renders `mcpToolCall` items; queries live status chip via `mcpServerStatus/list` (read-only); supports native write-through into `~/.codex/config.toml` / `<root>/.codex/config.toml` via `config/batchWrite` | **Full** (native `config.toml` + registry injection + live status chip + native write-through) |
| `antigravity` | Passes nothing MCP-related | **Full** via `~/.gemini/config/mcp_config.json`. `agy mcp enable/disable` is a **global** mutation, so per-conversation toggling is rejected by design. |
| `opencode` / `kilocode` | Injects selected registry servers on ACP `session/new` / `session/load` (`http`/`sse` gated by advertised capabilities); native `opencode.json` / `kilo.json` still load | **Injected from registry** + native config |
| `grok-build`, `kiro`, `qwen`, `kimi`, `hermes` | Tierwyn **injects** selected registry MCP servers on main `session/new` / `session/load` via ACP; secrets passed as literals on stdin (hermes: stdio only until `mcpCapabilities` advertised). `kiro` V3 also feeds the read-only live status chip from `_kiro/mcp/status` (`mcpStatus()`). `kimi` 2.x supports native viewer + write-through for `~/.kimi-code/mcp.json` / `<root>/.kimi-code/mcp.json` (`stdio`, `http`, `sse`). | **Injected from registry** when selected (+ live status chip on `kiro`; native viewer/write-through on `kimi`, `qwen`, `kiro`) |
| `pi` | - | No MCP switch. Offline is a separate knob (`--offline` / `PI_OFFLINE=1`). |
| `deepseek` | Tierwyn injects selected registry MCP servers (`stdio` + `streamable-http`) via a `0600` `--patch` overlay mounting `@deepseek-ai/dsh-mcp-client` (secrets passed via `TIERWYN_MCPV_*` env vars, never on disk or argv) | **Injected from registry** when selected |
| `openclaw` | - | Not wired in Tierwyn |
| `grok-bot` | - | N/A (GUI app) |

> [!IMPORTANT]
> **ACP caveat.** In ACP the *client* hands the agent its MCP roster. Tierwyn injects selected registry MCP servers into supported ACP agents (`grok-build`, `kiro`, `qwen`, `kimi`, `hermes`, `opencode`, `kilocode`) via `session/new` / `session/load`. Whether an agent CLI **also** merges servers from its own native config file (`~/.grok/config.toml`, `~/.hermes/config.yaml`, …) is agent-specific and unverified. Grok emits `_x.ai/mcp/*` notifications, and the `grok-build` sandbox caveat says strict sandboxing "breaks MCP servers", which suggests grok may also load native servers. Injected registry servers take effect when selected in the conversation or template.

### 6.2 Web search and page reading

| Adapter | Web search / fetch |
|---|---|
| `claude-code` | Native `WebSearch` / `WebFetch`. `--restricted` removes `WebFetch`. |
| `grok-build` | Native xAI `web_search` / web fetch, on by default. The CLI has `--disable-web-search`, but Tierwyn never passes it. Sandbox `read-only` / `strict` blocks child network on Linux, which kills web search. |
| Everyone with a shell tool | `curl -sL https://r.jina.ai/<url>` returns clean markdown at near-zero cost |
| MCP-capable adapters | Browser automation via `chrome-devtools-mcp` / `@playwright/mcp` (§6.3) |

Other adapters' native search depends on the model backend and is not something Tierwyn controls.

### 6.3 Browser automation: why it is not enabled everywhere

There are two different needs:
- **Reading docs and articles** needs text. Use native fetch or `r.jina.ai`.
- **Debugging a local UI** (`localhost:5173` / `4173`) needs the DOM, console, network and screenshots. That is what `chrome-devtools-mcp` / `@playwright/mcp` are for.

Keep browser MCP scoped to the frontend-coding agents (`antigravity`, `claude-code`), because:
- **RAM:** each MCP instance spawns its own headless Chromium, typically 200–500 MB or more. Parallel spawns and scheduled jobs multiply that.
- **Context:** about 30 tool schemas are injected into every turn, whether or not a browser is needed.

### 6.4 Images

Attachments are enabled only when **both** `profile.vision` is true **and** the adapter is in `IMAGE_CAPABLE_ADAPTERS`. That covers every adapter. Delivery differs by adapter:

| Mechanism | Adapters |
|---|---|
| Inline blocks | claude-code, pi, codex (`turn/start` input), deepseek |
| Native flag | copilot `--attachment` (JSONL), opencode/kilocode `--file` (`json` transport) |
| Composer file input | grok-bot |
| `@<tempPath>` text mentions resolved by the model against the local fs | antigravity, grok-build, hermes, openclaw, kimi, kiro, qwen, copilot, opencode/kilocode (ACP) |

---

## 7. Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| `spawn <agent> ENOENT` in prod, although `which <agent>` works | systemd user units do not inherit the shell `PATH` | Add every agent-CLI dir (`~/.npm-global/bin`, `~/.opencode/bin`, …) to `PATH=` in `/etc/tierwyn/prod.env`, then restart `tierwyn-prod.service` |
| Agent greyed out / "not permission-capable" 400 | Conversation is in `prompt` mode and the agent is bypass-only | Switch to `questions` or `bypass`, or pick a permission-capable agent |
| "Grok Build requires repository trust" | `agent acp` runs with `--trust`, which loads the repo's `.cursor/` config, so it is refused while the project's **Trust repository configuration** is off. | Turn it on in the project's settings if you trust the repo's contents. |
| Turn hangs with no output (copilot) | An approval prompt nobody can answer. Usually `assistedApproval` (copilot) or a workspace-trust prompt. | Drop the option. Tierwyn's default argv (`--no-ask-user` on the JSONL path) exists to avoid exactly this. |
| Turn stalls on a card in `prompt` mode | A permission request is waiting in the UI | Answer the `interaction_request` card. Grok Bot cards are never auto-approved. |
| Antigravity `Error: timeout waiting for response` | agy print-mode timeout | Tierwyn passes `--print-timeout 30m`. Longer turns still die, so split the work. |
| Antigravity asks for permission / tool refused | `toolPermission` is not `always-proceed` in agy `settings.json` | Set it. Tierwyn will not pass `--dangerously-skip-permissions`. |
| Antigravity "plan mode" still edited files | `--mode plan` is a bias, not a gate, in print mode | Use codex `read-only` for hard read-only |
| grok-build: web search, MCP or delegation curls fail | Sandbox `read-only` / `strict` blocks child network on Linux | Use `workspace` or off |
| qwen sandbox turn "stalls" on first use | Pulling the multi-GB `ghcr.io/qwenlm/qwen-code` image | Wait it out. Inside the container the agent cannot reach Tierwyn on 127.0.0.1, so delegation, schedule and plugin calls fail. |
| Resumed ACP session answers with the wrong model | `session/load` leaves the model unset | Handled by `session/set_model` after load. If it recurs, check the adapter logs for a set_model error. |
| Kiro `session/new` deserialisation error | `mcpServers` sent as a map | It must be an array (`[]`) |
| Old transcript re-appears on resume (ACP) | `session/load` replay leaking | Replays are gated by `_accepting`. If this appears, it is an adapter bug; file it. |
| Copilot rejects `--effort` | Profile model is `auto` | Pin a concrete model |
| Grok Bot: immediate error + end | CDP port `9333` unreachable | Start the app / `tierwyn-grokbot.service`; check `TIERWYN_GROKBOT_CDP_PORT` |
| Memory spikes, many `chrome` processes | One headless Chromium per MCP-enabled agent, and orphans after hard kills | `pgrep -fa 'chrome-devtools-mcp\|playwright'` and kill orphans; scope browser MCP per §6.3 |
| Codex: session looks "ended" after a turn | Misreading `turn/completed` | `'end'` fires only on process exit. A stuck session means `codex app-server` did not exit, so `stop()` it. |
| Codex: card replies hang or thread stalls after answering / stopping | Reply shape does not match the server→client RPC method (e.g. sending `{decision:'decline'}` to `item/permissions/requestApproval`, `mcpServer/elicitation/request`, or `item/tool/requestUserInput`) | Check method-specific reply/decline shapes in `apps/server/src/adapters/codex/approvals.ts`; unknown methods must fail closed with JSON-RPC `-32601` |
| Claude Code turn shows `Claude SDK could not start and the CLI fallback is disabled…` | SDK failed to spawn in a non-bypass interaction mode | Fix the Claude Code install, or switch the conversation to bypass (the CLI fallback cannot gate tool permissions) |

---

## 8. Security notes

- **Env scrubbing:** see §1. This protects against disclosure through the product surface. It is **not** a boundary against same-UID `/proc/<pid>/environ` reads.
- **MCP egress plus a spawn token** lets a prompt-injected agent misuse the live token within its run window. Do not enable untrusted MCP egress in spawn-capable conversations (`SECURITY.md`).
- **Copilot** has a hardcoded deny list (§2 D). Other bypass-only adapters have no Tierwyn-side tool policy at all.
- **Safe mode** (`spawnApprovalRequired`) queues bearer spawns for operator approval. Combining it with `wait: true` is rejected.
- **Kimi 2.x workspace trust (`bwrap`):** Project-scoped `.kimi-code/mcp.json` requires workspace trust in Kimi 2.x. Do **not** blindly set `KIMI_CODE_TRUST_WORKSPACE=1` in sandboxed (`bwrap`) environments, as it auto-trusts untrusted project MCP configs; trust individual workspaces explicitly instead.

---

## 9. Adding an adapter

See `CLAUDE.md` § Adding a new adapter. Also add the new `agentType` to the relevant capability sets in `profiles.ts`, and to `PROMPT_OPTIONS_BY_ADAPTER` / `promptOptionsFootnote()` if it takes per-message options, then update this page.
