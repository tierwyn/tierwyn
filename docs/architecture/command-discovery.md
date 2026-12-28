# Command Discovery by Adapter

How each agent adapter populates the `agent_commands` table, what the catalogue
API can refresh on demand, and how to edit the static built-in verb lists without
touching code. For feasibility notes and per-CLI discovery paths, see
[Agent Commands & Skills: Discovery and Feasibility](./agent-commands-discovery.md).

## Discovery behaviour

| Agent | Built-in verbs | Skills / templates | Dynamic? | `source` in DB |
|---|---|---|---|---|
| **claude-code** | `apps/server/agent-commands.json`; filtered by `agentType==='claude-code'` (8 entries) | `listCommands()` scans `~/.claude/skills/` + plugin cache | Built-ins: file-driven; skills: live scan | `seed` / `discovered` |
| **opencode** | `agent-commands.json`; filtered by `agentType==='opencode'` (6 entries) | `listCommands()` scans `~/.config/opencode/skills/` + `command/` templates | Built-ins: file-driven; skills: live scan | `seed` / `discovered` |
| **pi** | `compact` in `agent-commands.json` | `listCommands()` scans `~/.pi/agent/skills/` + `~/.agents/skills/` | Yes; live filesystem scan | `seed` / `discovered` |
| **antigravity** | None; agy exposes no enumerable built-in verbs | `listCommands()` scans the `~/.gemini/` skill folders (user, config, built-in) and plugin skills | Yes; live filesystem scan | `discovered` |
| **kilocode** | None | Same adapter as opencode, plus `~/.kilo/skills/` and `~/.agents/skills/` | Yes; live filesystem scan | `discovered` |
| **codex** | None | Live `skills/list` once a session is running; otherwise a disk scan of Codex's skill folders | Yes | `discovered` |
| **grok-build** | Adapter's built-in ACP list | Live ACP list in a session; otherwise skill folders and Claude plugin skills | Yes | `discovered` |
| **hermes** | None | Live ACP list in a session; otherwise `~/.hermes/skills/` | Yes | `discovered` |
| **kiro**, **qwen**, **kimi** | From the CLI | Advertised by a live ACP session only; a cold probe returns nothing | Live session | `discovered` |
| **deepseek** | None | Skill folders (`~/.dsh/skills/`, `~/.agents/skills/`, and the project's when a working directory is set) | Yes; live filesystem scan | `discovered` |

`copilot`, `openclaw` and `grok-bot` have no `listCommands()`.

**Summary:** claude-code, opencode and pi merge a static built-in table
(`seedCommands` at boot) with entries from `listCommands()`, refreshed by the
scheduler. The others have no rows in that table. Stale `discovered` rows are
pruned by `upsertDiscoveredCommands` (an empty result changes nothing); stale
`seed` rows are pruned by `seedCommands` on boot.

The UI reads enabled commands via `GET /agents/:id/commands`. With `projectId`,
a claude-code project that trusts its repo config also gets the project's
`.claude/skills/`; a remote-host project asks the host's adapter. With
`conversationId`, a live session's own command list is merged in.
`POST /conversations/:id/commands/reload` re-reads a live session's list.

## Editing static lists (claude-code, opencode, pi)

Edit `apps/server/agent-commands.json` and **restart the server**; no code
change, no rebuild required.

| Edit | Effect on next boot |
|---|---|
| **Add a command** to the JSON `commands` array | Inserted into `agent_commands` with `source='seed'`, `enabled_flag=1` |
| **Remove a command** from the JSON array | Existing `source='seed'` row is pruned |
| **Edit `label` / `description` / `sourceDetail`** | Existing row updated in place |
| **Change `agentType`** on an entry | Old row pruned; new row inserted under the new agent |

Each entry requires `agentType`, `name`, `label`, and `description`. Optional
`sourceDetail` defaults to `'builtin'` (stored as `source_detail` in the DB).

Safety: if the JSON is missing, unparseable, or has an empty `commands` array,
`seedCommands` throws at boot and refuses to prune; a malformed file can never
wipe the catalogue.

What is NOT touched by `seedCommands`:
- `source='discovered'` rows (filesystem skills from `listCommands()`)
- `source='user'` rows (operator-created commands)

## On-demand refresh

```http
POST /agents/:id/pull-commands
```

Mirrors `POST /agents/:id/pull-models`. Calls the adapter's `listCommands()`,
upserts results as `source='discovered'`, and prunes stale discovered rows for
that agent. Returns `{ commands: CommandRecord[] }`.

Requirements:
- Agent must exist (`404` if not).
- Adapter must implement `listCommands` (`400` if absent, e.g. a stub adapter).

Use this after installing or removing skills on disk without waiting for the
12-hour scheduler tick. Built-in verbs (`source='seed'`) are **not** affected:
edit `agent-commands.json` and restart for those.

The web client exposes this as `api.pullCommands(agentId)` in `apps/web/src/api.ts`.

## The `source` discriminator

`agent_commands.source` mirrors the `agent_models` pattern from
[Model Discovery by Adapter](./model-discovery.md):

| Value | Meaning | Created by | Pruned by discovery? | Pruned by seedCommands? |
|---|---|---|---|---|
| `seed` | Built-in verbs from `agent-commands.json` | `seedCommands()` at boot | No | Yes (if not in current JSON) |
| `discovered` | Filesystem-scanned skills/templates | `upsertDiscoveredCommands()` | Yes (if not in current list) | No |
| `user` | Custom commands added by the operator | `POST /agents/:id/commands` (`PATCH` / `DELETE` on `/agents/:id/commands/:cmdId`) | No | No |

## Phase 2: command frame vs prompt passthrough

Phase 1 shipped the picker and catalogue only; slash text was sent as a normal
`prompt` frame and passed verbatim to `adapter.sendPrompt()`.

Phase 2 adds a dedicated WS `command` frame and server-side `handleCommand`:

1. **Client**: `CommandPicker` and manual Enter (when text matches `/name` or
   `/skill:name`) emit `{ type: 'command', name, args?, ... }` via `sendCommand`
   in `apps/web/src/ws.ts`. Plain prose still uses `type: 'prompt'`.
2. **Server**: `apps/server/src/index.ts` routes `command` frames to
   `sessionManager.handleCommand`, which persists a `prompt` event with
   `commandName` / `commandArgs` metadata plus the formatted slash text.
3. **Adapter**: if `runCommand(name, args)` exists, it is called after
   `adapter.start`. Otherwise falls back to `sendPrompt` with `/${name}` text.

Per-adapter invocation:

| Agent | `runCommand` behaviour |
|---|---|
| **opencode / kilocode** | `/<name> [args]` sent over ACP (default); `run --command <name> --format json` only on the legacy JSON transport |
| **claude-code / antigravity / grok-build / hermes / kiro / qwen / kimi / deepseek** | `sendPrompt('/<name> [args]')` passthrough |
| **codex** | `review` and `compact` use their app-server methods; a skill is sent as `$<name>` with its skill item when the path is known |
| **pi** | `compact` → Pi's `compact` RPC request, with any arguments as summary instructions; every other name → `sendPrompt('/skill:<name> [args]')` passthrough |

**`/compact` on Pi** summarises older messages and keeps recent ones, in the same
session. The transcript shows "Compacting context…" and then "Context compacted",
or Pi's reason when there is nothing to compact. Sent during a turn, the command
waits for the turn to end. A message sent during compaction runs right after it.
Automatic compaction shows the same captions. A Pi skill named `compact` cannot be
started from Tierwyn, because the built-in command takes the name.

**Backward compatible:** clients that only send `prompt` frames keep working.
Adapters that already interpreted leading-`/` text natively behave the same;
the command frame mainly enables structured metadata in the transcript and lets
adapters such as Codex and Pi call their own command APIs.
